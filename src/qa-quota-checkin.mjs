import { normalizeText, formatDailyReason } from './detector.mjs';
import { successEvidence } from './checkin-evidence.mjs';
import { resolveQaByWebSearch } from './qa-solver.mjs';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export function createQaQuotaCheckin({ waitForManagedChallenge }) {
  async function detectActiveQuotaBenefit(page, activeOrigin, config, status = "already_signed") {
    if (!config.quotaRequestRules?.[activeOrigin]) return null;
    const bodyText = String(await page.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ").trim();
    const claimButton = page.getByRole("button", { name: "领取 Codex 权益", exact: true });
    const claimButtonVisible = await claimButton.count() === 1 && await claimButton.isVisible().catch(() => false);
    if (!claimButtonVisible
      && /当前套餐\s*[-—:]?\s*Codex/i.test(bodyText)
      && /剩余(?:额度|額度)|下次重置|有效期/i.test(bodyText)
      && !/已过期|已過期/i.test(bodyText)) {
      return { status, reason: "Codex 权益已领取，页面显示有效套餐" };
    }
    return null;
  }

  async function tryQuotaRequestFlow(page, activeOrigin, config) {
    const rule = config.quotaRequestRules?.[activeOrigin];
    if (!rule) return null;
    const reason = formatDailyReason(String(rule.reason || "{date}正常使用服务，申请额度用于开发测试和日常体验，谢谢。"));
    const minimumLength = Math.max(10, Number(rule.minimumReasonLength) || 10);
    if ([...reason].length < minimumLength) throw new Error(`额度申请理由少于 ${minimumLength} 个字符`);
    const reasonFields = page.locator([
      'textarea:visible',
      'input[name*="reason" i]:visible',
      'input[name*="remark" i]:visible',
      'input[name*="message" i]:visible',
      'input[placeholder*="理由" i]:visible',
      'input[placeholder*="原因" i]:visible',
    ].join(", "));
    if (await reasonFields.count() !== 1) return null;
    await reasonFields.fill(reason);
    let submit = null;
    for (const label of ["领取", "領取", "提交申请", "确认申请", "确认提交", "提交", "确认"]) {
      const candidate = page.getByRole("button", { name: label, exact: true });
      if (await candidate.count() === 1 && await candidate.isVisible().catch(() => false)) { submit = candidate; break; }
      const input = page.locator(`input[type="submit"][value="${label}"], input[type="button"][value="${label}"]`);
      if (await input.count() === 1 && await input.isVisible().catch(() => false)) { submit = input; break; }
    }
    if (!submit) return { status: "needs_attention", reason: "已填写额度申请理由，但未找到提交按钮" };
    await submit.click({ timeout: 10000 });
    await page.waitForLoadState("domcontentloaded", { timeout: 10000 }).catch(() => {});
    await sleep(Math.max(1000, Number(config.actionWaitMs) || 0));
    const state = await waitForManagedChallenge(page, config);
    if (["signed", "already_signed"].includes(state.status)) return state;
    const bodyText = String(await page.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ").trim();
    if (/(额度申请已提交|申请额度成功|额度已发放|额度申请成功|申请成功.*额度|今日已申请|今天已申请|codex\s*(?:权益|權益)\s*已(?:领取|領取)|(?:领取|領取)\s*codex\s*(?:权益|權益)\s*成功)/i.test(bodyText)) return { status: "signed", reason: "额度申请已提交并获得页面确认", evidence:successEvidence('page_text','quota_claim_confirmed') };
    const activeBenefit = await detectActiveQuotaBenefit(page, activeOrigin, config, "signed");
    if (activeBenefit) return activeBenefit;
    return { status: "unconfirmed", reason: "额度申请已提交，但页面未确认结果" };
  }

  async function findMatchingQaRule(page, rules, origin) {
    const bodyText = normalizeText(await page.locator("body").innerText({ timeout: 5000 })).slice(0, 30000);
    return rules.find((rule) => {
      if (!rule || rule.origin !== origin || !rule.questionIncludes) return false;
      return bodyText.includes(String(rule.questionIncludes));
    }) ?? null;
  }

  async function applyQaRule(page, rule) {
    if (!rule?.answerText || !rule?.submitText) return false;
    const answerText = normalizeText(rule.answerText);
    const radioOptions = await page.locator('input[type="radio"]').evaluateAll((elements) => elements.map((element, index) => {
      let siblingText = "";
      let sibling = element.nextSibling;
      while (sibling && sibling.nodeName !== "BR" && !(sibling instanceof HTMLInputElement)) {
        siblingText += ` ${sibling.textContent || ""}`;
        sibling = sibling.nextSibling;
      }
      return { index, text: String(siblingText).replace(/\s+/g, " ").trim() };
    }));
    const matchingRadios = radioOptions.filter((option) => option.text === answerText);
    if (matchingRadios.length === 1) {
      await page.locator('input[type="radio"]').nth(matchingRadios[0].index).check();
    } else {
      const answer = page.getByText(answerText, { exact: true });
      if (await answer.count() !== 1) return false;
      await answer.click();
    }

    const submitText = normalizeText(rule.submitText);
    const submitInputs = await page.locator('input[type="submit"], button[type="submit"]').evaluateAll((elements) => elements.map((element, index) => ({
      index,
      text: String(element.value || element.innerText || "").replace(/\s+/g, " ").trim(),
    })));
    const matchingSubmits = submitInputs.filter((option) => option.text === submitText);
    if (matchingSubmits.length === 1) {
      await page.locator('input[type="submit"], button[type="submit"]').nth(matchingSubmits[0].index).click();
    } else {
      const submit = page.getByText(submitText, { exact: true });
      if (await submit.count() !== 1) return false;
      await submit.click();
    }
    return true;
  }

  function extractSingleChoiceQuestion(containerText, optionTexts) {
    const options = optionTexts.map((value) => normalizeText(value)).filter(Boolean);
    if (options.length < 2) return null;
    let question = normalizeText(containerText);
    const firstOptionIndex = question.indexOf(options[0]);
    if (firstOptionIndex <= 0) return null;
    question = question.slice(0, firstOptionIndex);
    const markers = [question.lastIndexOf("请问"), question.lastIndexOf("請問"), question.lastIndexOf("[单选]"), question.lastIndexOf("[單選]")];
    const marker = Math.max(...markers);
    if (marker >= 0) question = question.slice(marker);
    const normalized = normalizeText(question);
    return normalized ? normalized.slice(-320) : null;
  }

  async function readSingleChoiceChallenge(page) {
    const radios = page.locator('input[type="radio"]');
    if (await radios.count() < 2) return null;
    const challenge = await radios.evaluateAll((elements) => {
      const normalize = (value) => String(value || "").replace(/\s+/g, " ").trim();
      const options = elements.map((element, index) => {
        let text = "";
        let sibling = element.nextSibling;
        while (sibling && sibling.nodeName !== "BR" && !(sibling instanceof HTMLInputElement)) {
          text += ` ${sibling.textContent || ""}`;
          sibling = sibling.nextSibling;
        }
        return { index, text: normalize(text) };
      }).filter((option) => option.text);
      if (options.length < 2) return null;
      const container = elements[0].closest("form") || elements[0].closest("table") || elements[0].parentElement;
      return { containerText: normalize(container?.innerText || ""), options: options.map((option) => option.text) };
    });
    if (!challenge) return null;
    const question = extractSingleChoiceQuestion(challenge.containerText, challenge.options);
    return question ? { question, options: challenge.options } : null;
  }

  async function clickQaChange(page, config) {
    const labels = config.qaChangeButtonTexts ?? ["仅可换一题", "僅可換一題", "换一题", "換一題"];
    const controls = page.locator('input[type="submit"], button');
    const values = await controls.evaluateAll((elements) => elements.map((element, index) => ({
      index,
      text: String(element.value || element.innerText || "").replace(/\s+/g, " ").trim(),
    })));
    const matches = values.filter((item) => labels.includes(item.text));
    if (matches.length !== 1) return false;
    await controls.nth(matches[0].index).click();
    await page.waitForLoadState("domcontentloaded", { timeout: 15000 }).catch(() => {});
    await sleep(1000);
    return true;
  }

  async function tryQaFlow(page, rules, origin, config) {
    const configuredChanges = Number(config.qaMaxQuestionChanges);
    const maxChanges = Math.max(0, Math.min(2, Number.isFinite(configuredChanges) ? configuredChanges : 1));
    for (let changeIndex = 0; changeIndex <= maxChanges; changeIndex += 1) {
      const challenge = await readSingleChoiceChallenge(page);
      if (!challenge) return null;

      let rule = await findMatchingQaRule(page, rules, origin);
      let source = rule ? (rule.source || "configured") : null;
      if (!rule) {
        const searched = await resolveQaByWebSearch(page, challenge.question, challenge.options, config);
        if (searched?.answer) {
          rule = { answerText: searched.answer, submitText: "提交" };
          source = searched.source;
        }
      }

      if (rule) {
        const applied = await applyQaRule(page, rule);
        if (!applied) {
          return { status: "interactive_challenge", reason: "已找到问答答案，但页面选项结构无法安全提交" };
        }
        await sleep(config.actionWaitMs);
        const state = await waitForManagedChallenge(page, config);
        const verified = ["signed", "already_signed"].includes(state.status);
        return {
          ...(verified ? state : { status: "interactive_challenge", reason: "问答答案已提交，但页面未确认签到成功" }),
          qa: {
            question: challenge.question,
            answer: String(rule.answerText),
            submitText: String(rule.submitText || "提交"),
            source,
            verified,
          },
        };
      }

      if (changeIndex < maxChanges && await clickQaChange(page, config)) continue;
      return {
        status: "interactive_challenge",
        reason: `遇到未知站内问答：${challenge.question.slice(0, 120)}`,
      };
    }
    return null;
  }



  return { detectActiveQuotaBenefit, tryQuotaRequestFlow, tryQaFlow, extractSingleChoiceQuestion };
}
