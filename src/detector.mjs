import { siteMigrationResult } from './site-migration.mjs';
import { isActiveSiteMaintenance } from './site-availability.mjs';

const CHECKIN_EXACT = new Set([
  "签到", "簽到", "立即签到", "立即簽到", "每日签到", "每日簽到", "提交签到", "提交簽到",
  "今日签到", "今日簽到", "去签到", "去簽到", "签到得魔力", "簽到得魔力", "打卡", "立即打卡",
  "福利站", "check in", "check-in", "daily check in", "daily check-in", "attendance",
  "开始转动", "開始轉動", "转动转盘", "轉動轉盤",
  "申请额度", "申請額度",
  "领取 codex 权益", "領取 codex 權益", "领取codex权益", "領取codex權益",
]);

const EXCLUDED_ACTIONS = /(签到记录|簽到記錄|签到排行|签到规则|补签|補簽|历史|history|rules?)/i;

export function normalizeText(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

export function formatDailyReason(template, now = new Date()) {
  const parts = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "numeric",
    day: "numeric",
  }).formatToParts(now).reduce((result, part) => {
    if (part.type !== "literal") result[part.type] = part.value;
    return result;
  }, {});
  const date = `${parts.year}年${parts.month}月${parts.day}日`;
  return String(template ?? "").replaceAll("{date}", date);
}

export function classifyPageText({
  url = "",
  title = "",
  bodyText = "",
  rateLimitText = "",
  hasPassword = false,
  challengeSelectors = false,
  resolvedChallengeSelectors = false,
  confirmedCheckinControl = false,
  confirmedDailyText = false,
  unsignedTextObserved = false,
  hasTwoFactorControl = false,
  loginRequiredTextObserved = false,
  exactCheckinUrl,
}) {
  const normalizedBodyText = normalizeText(bodyText).slice(0, 30000);
  const text = normalizeText(`${title}\n${normalizedBodyText}`).slice(0, 30000);
  const unsignedPattern = /(?:尚未|还未|還未|未|没有|沒有|not|hasn['’]?t|haven['’]?t)\s*(?:完成)?\s*(?:签到|簽到|打卡|checked[ -]?in|signed[ -]?in)/i;
  const explicitlyUnsigned = unsignedTextObserved || unsignedPattern.test(text);
  const lowerUrl = String(url).toLowerCase();

  const migration = siteMigrationResult({url, title, bodyText});
  if (migration) return migration;

  if (/雷池|safeline/i.test(text) && /客户端异常.*确认.*合法用户/.test(text)) {
    return { status: 'interactive_challenge', reason: '雷池 WAF 要求合法用户确认', failureCode: 'safeline_client_challenge', retryable: false };
  }

  const twoFactorPrompt = /异地登录安全验证|異地登錄安全驗證|(?:请输入|請輸入|需要|要求).{0,12}(?:二级|二級|两步|兩步|双重|雙重)验证(?:代码|碼)?|(?:2fa|two[- ]factor|two[- ]step) verification required|enter.{0,20}(?:2fa|two[- ]factor|authentication) (?:code|token)/i.test(text);
  const twoFactorForm = hasTwoFactorControl && /二级验证|二級驗證|两步验证|兩步驗證|双重验证|雙重驗證|\b2fa\b|two[- ]factor|two[- ]step/i.test(text);
  const explicitTwoFactorPage = /^(?:异地登录安全验证|異地登錄安全驗證|请输入二级验证代码|請輸入二級驗證碼|2fa verification required)[。！!]?$/i;
  if (twoFactorForm || (twoFactorPrompt && (hasTwoFactorControl
    || explicitTwoFactorPage.test(normalizedBodyText) || explicitTwoFactorPage.test(normalizeText(title))))) {
    return { status: 'needs_attention', reason: '站点要求人工完成二次验证',
      failureCode: 'two_factor_required', retryableLoginRecovery: false };
  }
  if (!hasPassword && !challengeSelectors && !confirmedCheckinControl && !confirmedDailyText
    && isActiveSiteMaintenance({ title, bodyText })) {
    return { status: 'deferred', retryCause: 'upstream_unavailable', failureCode: 'site_maintenance',
      siteCondition: 'site_maintenance', retryableLoginRecovery: false,
      reason: '站点明确维护中，今日暂停自动操作，次日再核验' };
  }

  // A login form can legitimately contain an image CAPTCHA.  Treating every
  // CAPTCHA marker as a standalone browser challenge hides the real action
  // required (refreshing the site's login session).
  if (hasPassword || (url !== exactCheckinUrl && /\/(log[-_]?in|sign[-_]?in|auth)(?:[/?#]|$)/i.test(lowerUrl))) {
    const suffix = challengeSelectors ? "，登录页包含验证码" : "";
    return { status: "login_required", reason: `登录状态失效${suffix}` };
  }
  if (confirmedCheckinControl && explicitlyUnsigned) {
    return { status: "needs_attention", reason: "页面同时显示未签到和已签到控件" };
  }
  if (confirmedCheckinControl) {
    return { status: "already_signed", reason: "签到控件确认今日已签到" };
  }
  if (loginRequiredTextObserved || /(未登录|尚未登录|请先登录|請先登入|not logged in|sign in to continue)/i.test(text)) {
    return { status: "login_required", reason: "页面要求先登录" };
  }
  if (/(?:使用|用)\s*linux\s*do\s*(?:账号|帳號)?\s*(?:登录|登入)|use\s+linux\s*do\s+to\s+(?:log|sign)\s*in/i.test(text)) {
    return { status: "login_required", reason: "页面要求通过 Linux DO 登录" };
  }
  if (/(操作过于频繁|操作過於頻繁|请求过于频繁|請求過於頻繁|too many requests|rate limit(?:ed| exceeded| reached)|try again later|请稍后再试|請稍後再試)/i.test(text)
    || /\brate limit\b/i.test(rateLimitText)) {
    return { status: "deferred", retryCause: "rate_limit", reason: "站点触发频率限制，请稍后重试" };
  }

  // A failed loader can remove the iframe altogether. Its exact current UI
  // message is a blocker, not evidence that verification passed.
  if (/Human verification failed to load\s*[—–-]\s*ad-blockers or privacy extensions can block it\./i.test(text)
    || /Human verification couldn't start\s*[—–-]\s*check your connection and try again\./i.test(text)
    || /Human verification timed out\./i.test(text)) {
    return { status: 'interactive_challenge', failureCode: 'verification_load_failed',
      reason: '真人验证组件加载失败或超时，尚未通过验证' };
  }

  // Visible Turnstile/recaptcha widgets and an explicit checkbox prompt need
  // interaction.  Mere explanatory copy such as “完成人机验证即可签到” does
  // not prove that a challenge is currently active.
  if (challengeSelectors || (!resolvedChallengeSelectors
    && /(请验证您是真人|請驗證您是真人|拖动滑块验证|拖動滑塊驗證|drag (?:the )?slider|verify you are human)/i.test(text))) {
    return { status: "interactive_challenge", reason: "检测到交互式安全验证" };
  }
  if (/(just a moment|performing security verification|请稍候.*安全|正在验证您是否是真人)/i.test(text)) {
    return { status: "managed_challenge", reason: "等待托管安全验证" };
  }
  if ((/(^|\s)(登录|登入)(\s|$)/.test(text) && /注册/.test(text)) || (/(^|\s)log[ -]?in(\s|$)/i.test(text) && /sign[ -]?up/i.test(text))) {
    return { status: "login_required", reason: "页面仅显示登录/注册入口" };
  }
  if (/(?:正在|仍在|请稍候)?\s*(?:加载|加載)\s*(?:每日)?\s*(?:签到|簽到)(?:状态|狀態)?|(?:签到|簽到)(?:状态|狀態)?\s*(?:正在)?\s*(?:加载|加載)(?:中)?/i.test(text)) {
    return { status: "unconfirmed", reason: "签到状态仍在加载" };
  }
  const unavailableCheckinPattern = /(?:签到|簽到)(?:功能|服务|服務)?\s*(?:当前|當前|暂时|暫時|临时|臨時)?\s*(?:已)?\s*(?:关闭|關閉|暂停|暫停|停用|下线|下線|未开放|未開放|未开启|未開啟)|(?:已|当前|當前|暂时|暫時|临时|臨時)?\s*(?:关闭|關閉|暂停|暫停|停用)\s*(?:每日)?\s*(?:签到|簽到)(?:功能|服务|服務)?(?!弹窗|彈窗|窗口|页面|頁面|公告|提示)|(?:daily\s+)?check[ -]?in\s+(?:is\s+)?(?:temporarily\s+)?(?:disabled|unavailable|closed)/i;
  if (unavailableCheckinPattern.test(text)) {
    return { status: "not_available", reason: "页面明确显示当前未开放签到" };
  }
  if (explicitlyUnsigned) {
    return { status: "ready", reason: "页面明确显示尚未签到" };
  }
  if (confirmedDailyText) {
    return { status: 'already_signed', reason: '页面当日状态确认已签到' };
  }
  if (/^(?:已签到|已簽到)$/i.test(normalizedBodyText)
    || /(?:今日\s*已\s*(?:签到|簽到)|今天\s*已\s*(?:签到|簽到)|今天\s*已经\s*(?:签到|簽到)过|\[\s*已(?:签到|簽到)\s*\]|签到已得\s*\d*|簽到已得\s*\d*|查看(?:签到|簽到)(?:记录|記錄).{0,20}\d{1,2}(?:点|點)|無需重複簽到|无需重复签到|codex\s*(?:权益|權益)\s*已(?:领取|領取)|already checked[ -]?in|checked in today)/i.test(text)) {
    return { status: "already_signed", reason: "今天已经签到" };
  }
  if (/(签到成功|簽到成功|成功签到|成功簽到|打卡成功|回答正确|回答正確|本次签到获得|本次簽到獲得|申请额度成功|申請額度成功|额度已发放|額度已發放|额度申请成功|額度申請成功|额度申请已提交|額度申請已提交|申请已提交|申請已提交|申请成功.*额度|申請成功.*額度|(?:领取|領取)\s*codex\s*(?:权益|權益)\s*成功|codex\s*(?:权益|權益)\s*(?:领取|領取)成功|successfully checked[ -]?in)/i.test(text)) {
    return { status: "signed", reason: "页面显示签到成功" };
  }
  return { status: "ready", reason: "页面可继续处理" };
}

export function scoreActionText(rawText) {
  const text = normalizeText(rawText).toLowerCase()
    .replace(/^[\[【(（]+\s*/, "")
    .replace(/\s*[\]】)）]+$/, "");
  if (!text || EXCLUDED_ACTIONS.test(text)) return -1;
  if (CHECKIN_EXACT.has(text)) return 100;
  if (/^(?:领取|領取)\s*codex\s*(?:权益|權益)$/i.test(text)) return 100;
  if (/^(立即|每日|今日|去)?[签到簽到打卡]{2,6}$/.test(text)) return 95;
  if (/(领取|領取).*(每日|今日).*(奖励|獎勵)/.test(text)) return 85;
  if (/^(daily )?(check[ -]?in|attendance)$/.test(text)) return 90;
  return -1;
}

export function solveArithmeticQuestion(text) {
  const normalized = String(text ?? "").replace(/[×xX]/g, "*").replace(/[÷]/g, "/");
  const match = normalized.match(/(-?\d+)\s*([+\-*/])\s*(-?\d+)/);
  if (!match) return null;
  const left = Number(match[1]);
  const right = Number(match[3]);
  if (!Number.isSafeInteger(left) || !Number.isSafeInteger(right)) return null;
  switch (match[2]) {
    case "+": return String(left + right);
    case "-": return String(left - right);
    case "*": return String(left * right);
    case "/": return right !== 0 && Number.isInteger(left / right) ? String(left / right) : null;
    default: return null;
  }
}
