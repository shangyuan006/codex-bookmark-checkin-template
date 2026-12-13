import { sanitizeManualSessionDiagnostics } from './manual-session-diagnostics.mjs';

// Fixed diagnostic labels only. Never echo response bodies or OAuth URLs.
const causes = {
  github_autofill_missing: 'GitHub 登录会话失效，且未找到可用的自动填充',
  provider_login: '仍停在上游账号登录阶段',
  provider_authorize: '上游授权尚未完成',
  cloudflare_verification_unresolved: 'Cloudflare 验证尚未通过',
  daily_form_readiness_unconfirmed: '当日表单尚未就绪',
  daily_form_completion_unconfirmed: '表单提交后未取得完成证据',
  calendar_loading_timeout: '日历页在等待预算内未加载出当天日期',
  calendar_today_not_found: '日历页尚未找到属于今天的唯一日期控件',
  calendar_completion_unconfirmed: '日历提交后尚未取得当天完成证据',
  sequential_status_unconfirmed: '只读状态接口未给出明确结论',
  same_page_aliyun_verification_required: '阿里云验证尚未通过，等待原页面验证及站点回调',
  same_page_completion_unconfirmed: '尚未取得签到完成证据，继续只读核验',
  verification_load_failed: '真人验证组件加载失败或超时，尚未通过验证',
  same_page_login_required: '原签到页面需要恢复登录',
  piggo_login_required: 'PigGo 当前登录会话需要恢复',
  piggo_idle_locked: 'PigGo 当前页面已锁定，需要解锁',
  piggo_calendar_unconfirmed: '当前账号当日日历状态尚未确认',
  same_page_submission_verification_required: '签到接口要求验证，等待原页面验证及站点回调',
  same_page_submission_rejected: '签到接口明确拒绝了提交',
  same_page_submission_network_failed: '签到请求网络失败，尚未确认签到完成',
  same_page_verification_unresolved: '页面验证尚未完成，等待原页面处理',
  same_page_verification_budget_exhausted: '本周期自动验证额度已用完，未再次提交签到，等待人工处理',
  not_signed: '服务端确认今日尚未签到',
  ready: '页面可继续处理，但尚无本周期可安全提交的证据',
  login_required: '登录状态尚未恢复',
  interactive_challenge: '仍需完成页面验证',
};

export function submissionProtectionCause(result) {
  if (result?.failureCode !== 'submission_quarantined') return '';
  const observed = result.submissionObservation;
  const readiness = observed?.readiness;
  if (observed?.status === 'login_required' || readiness?.pageStatus === 'login_required') {
    return ['same_page_login_required', 'piggo_login_required', 'piggo_idle_locked'].includes(observed?.failureCode)
      ? causes[observed.failureCode] : causes.login_required;
  }
  if (readiness?.pageStatus === 'unexpected_page') return '原标签尚未返回配置的签到页面';
  if (observed?.failureCode === 'same_page_verification_budget_exhausted') return causes.same_page_verification_budget_exhausted;
  const rejectedStatus = /^same_page_http_(4\d\d)_rejected$/.exec(observed?.failureCode ?? '');
  if (rejectedStatus) return `签到接口返回 HTTP ${rejectedStatus[1]}，尚未确认签到完成`;
  const verification = observed?.submissionDiagnostics?.verification;
  if (readiness?.widgetPresent === false && verification?.recoveryStage === 'awaiting_verification') {
    return '签到接口要求验证，正在等待可能延迟出现的验证组件，尚未重试签到';
  }
  if (readiness?.widgetPresent === false && verification?.recoveryStage === 'settling') {
    return '验证组件已收起，正在确认页面稳定及签到结果，尚未重试签到';
  }
  if (readiness?.widgetPresent === false && observed?.submissionDiagnostics?.submissionVerificationRequiredCount > 0) {
    return '签到接口要求验证，但当前页面未显示验证组件，尚未确认签到完成';
  }
  if (readiness?.widgetPresent === false && observed?.failureCode === 'same_page_aliyun_verification_required') {
    return '当前页面未显示验证组件，尚未确认签到完成';
  }
  const stage = readiness?.verificationStage ?? verification?.widgetStage;
  const provider = readiness?.verificationProvider ?? verification?.provider;
  if (provider === 'aliyun') {
    if (stage === 'rejected') return '阿里云验证显示失败，继续核对服务端签到状态';
    if (stage === 'checking') return '阿里云验证正在检查，等待站点回调';
    if (stage === 'passed') return '阿里云验证已通过，等待服务端确认签到';
    if (readiness?.widgetPresent !== false && ['awaiting_trigger', 'awaiting_drag', 'visible_unknown'].includes(stage)) {
      return causes.same_page_aliyun_verification_required;
    }
  }
  if (readiness?.widgetPresent && provider === 'cloudflare') {
    if (stage === 'passed') return 'Cloudflare 验证显示通过，等待站点提交及服务端确认签到';
    if (stage === 'rejected') return 'Cloudflare 验证显示失败，尚未确认签到完成';
    if (stage === 'expired') return 'Cloudflare 验证已过期，尚未确认签到完成';
    if (stage === 'checking') return 'Cloudflare 正在验证，等待原页面回调';
    return 'Cloudflare 验证尚未通过，等待原页面验证及站点回调';
  }
  if (readiness?.widgetPresent && ['unknown', 'mixed'].includes(provider)) return '当前验证类型尚未确定，保留原页面等待处理';
  const events = sanitizeManualSessionDiagnostics(result.sessionDiagnostics)?.events ?? [];
  const rejection = events.findLast(event => ['submission', 'verification_recovery'].includes(event.kind)
    && event.submissionResponseStatus >= 400);
  const publicError = events.findLast(event => event.provider === 'cloudflare' && event.publicErrorCodes?.length);
  const inspection = events.findLast(event => /^same_page_(?:inspection_failed|readiness_failed)$/.test(event.failureCode ?? ''));
  const history = [rejection ? `此前签到接口返回 HTTP ${rejection.submissionResponseStatus}` : '',
    publicError ? `此前控制台记录 Cloudflare 错误码 ${publicError.publicErrorCodes.join('、')}` : '',
    inspection ? '后续页面状态读取失败' : ''].filter(Boolean);
  if (history.length) return `${history.join('；')}；${readiness?.widgetPresent === false ? '当前未显示验证组件，' : ''}尚未确认签到完成，继续只读核验`;
  return causes[observed?.failureCode] ?? causes[observed?.oauthStage] ?? causes[observed?.status] ?? '';
}

export function resultDisplayReason(result) {
  const cause = submissionProtectionCause(result);
  const reason = String(result?.reason ?? '');
  return cause ? `${reason.split('；当前阻塞：')[0]}；当前阻塞：${cause}` : reason;
}
