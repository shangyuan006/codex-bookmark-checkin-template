import { normalizeText } from './detector.mjs';
import { recognizeAlphanumericCaptcha } from './captcha-ocr.mjs';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export function getConfiguredCheckinCaptchaDialogRule(target, activeOrigin, config) {
  if (!(target?.allowedOrigins ?? [target?.origin]).includes(activeOrigin)) return null;
  const raw = config?.checkinCaptchaDialogRules?.[activeOrigin];
  if (!raw) return null;
  const dialogSelector = String(raw.dialogSelector || "").trim();
  const imageSelector = String(raw.imageSelector || "").trim();
  const inputSelector = String(raw.inputSelector || "").trim();
  const confirmTexts = [...new Set((raw.confirmTexts ?? []).map((value) => normalizeText(value)).filter(Boolean))];
  const refreshTexts = [...new Set((raw.refreshTexts ?? []).map((value) => normalizeText(value)).filter(Boolean))];
  if (!dialogSelector || !imageSelector || !inputSelector || confirmTexts.length === 0) {
    throw new Error("签到图片验证码规则缺少选择器或确认按钮文本");
  }
  const minLength = Math.max(1, Math.min(12, Number(raw.minLength) || 4));
  const maxLength = Math.max(minLength, Math.min(12, Number(raw.maxLength) || 8));
  return {
    dialogSelector,
    imageSelector,
    inputSelector,
    confirmTexts,
    refreshTexts,
    minLength,
    maxLength,
    minImageWidth: Math.max(8, Math.min(500, Number(raw.minImageWidth) || 40)),
    minImageHeight: Math.max(8, Math.min(300, Number(raw.minImageHeight) || 20)),
    minConfidence: Math.max(0, Math.min(100, Number(raw.minConfidence) || 30)),
    waitMs: Math.max(1000, Math.min(10_000, Number(raw.waitMs) || 5000)),
    maxAttempts: Math.max(1, Math.min(3, Number(raw.maxAttempts) || 1)),
  };
}


export function configuredCaptchaImageIsReady(metrics, rule) {
  if (!metrics || !rule) return false;
  if (Number(metrics.width) < rule.minImageWidth || Number(metrics.height) < rule.minImageHeight) return false;
  if (!metrics.isImage) return true;
  return metrics.complete === true
    && Number(metrics.naturalWidth) >= rule.minImageWidth
    && Number(metrics.naturalHeight) >= rule.minImageHeight;
}


export function createDialogCaptchaCheckin({ waitForConfirmedCheckinState }) {
  async function visibleLocatorIndexes(locator) {
    const indexes = [];
    for (let index = 0; index < await locator.count(); index += 1) {
      if (await locator.nth(index).isVisible().catch(() => false)) indexes.push(index);
    }
    return indexes;
  }

  async function waitForConfiguredCaptchaImage(dialog, rule) {
    const deadline = Date.now() + rule.waitMs;
    do {
      const images = dialog.locator(rule.imageSelector);
      const ready = [];
      for (let index = 0; index < Math.min(20, await images.count()); index += 1) {
        const candidate = images.nth(index);
        if (!await candidate.isVisible().catch(() => false)) continue;
        const metrics = await candidate.evaluate((element) => {
          const rect = element.getBoundingClientRect();
          const isImage = element.tagName === "IMG";
          return {
            width: rect.width,
            height: rect.height,
            isImage,
            complete: isImage ? Boolean(element.complete) : true,
            naturalWidth: isImage ? Number(element.naturalWidth) : rect.width,
            naturalHeight: isImage ? Number(element.naturalHeight) : rect.height,
          };
        }).catch(() => null);
        if (configuredCaptchaImageIsReady(metrics, rule)) ready.push(candidate);
      }
      if (ready.length > 1) {
        return { error: "签到验证码出现多个达到稳定尺寸的可见图像，已拒绝操作" };
      }
      if (ready.length === 1) return { image: ready[0] };
      await sleep(150);
    } while (Date.now() < deadline);
    return { error: "签到验证码图像未在有限等待内达到稳定尺寸" };
  }

  async function readConfiguredCaptchaImage(image) {
    const bytes = await image.evaluate(async (element) => {
      const source = String(element.currentSrc || element.src || "");
      if (!source) return null;
      let url;
      try { url = new URL(source, location.href); } catch { return null; }
      if (!["data:", "blob:"].includes(url.protocol) && url.origin !== location.origin) return null;
      try {
        if (!element.complete || element.naturalWidth <= 0 || element.naturalHeight <= 0) return null;
        const canvas = document.createElement("canvas");
        canvas.width = element.naturalWidth;
        canvas.height = element.naturalHeight;
        const context = canvas.getContext("2d", { willReadFrequently: true });
        if (!context) return null;
        context.drawImage(element, 0, 0);
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
        if (!blob) return null;
        const value = new Uint8Array(await blob.arrayBuffer());
        if (value.length < 8 || value.length > 1_000_000) return null;
        return Array.from(value);
      } catch {
        return null;
      }
    }).catch(() => null);
    if (Array.isArray(bytes) && bytes.length > 0) return Buffer.from(bytes);
    return image.screenshot();
  }

  async function tryConfiguredCheckinCaptchaDialog(page, target, activeOrigin, config) {
    const rule = getConfiguredCheckinCaptchaDialogRule(target, activeOrigin, config);
    if (!rule) return null;
    const deadline = Date.now() + rule.waitMs;
    let dialog = null;
    do {
      const dialogs = page.locator(rule.dialogSelector);
      const visibleDialogs = await visibleLocatorIndexes(dialogs);
      if (visibleDialogs.length > 1) {
        return { status: "needs_attention", reason: "签到验证码出现多个可见弹窗，已拒绝操作" };
      }
      if (visibleDialogs.length === 1) {
        dialog = dialogs.nth(visibleDialogs[0]);
        break;
      }
      await sleep(250);
    } while (Date.now() < deadline);
    if (!dialog) return null;

    const inputs = dialog.locator(rule.inputSelector);
    const visibleInputs = await visibleLocatorIndexes(inputs);
    const buttons = dialog.locator('button, [role="button"], input[type="button"], input[type="submit"]');
    const buttonCandidates = await buttons.evaluateAll((elements, texts) => elements.map((element, index) => ({
      index,
      text: String(element.innerText || element.value || element.getAttribute("aria-label") || "")
        .replace(/\s+/g, " ").trim(),
      visible: (() => {
        const style = getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
      })(),
    })).filter((candidate) => candidate.visible && texts.includes(candidate.text)), rule.confirmTexts);
    const refreshCandidates = await buttons.evaluateAll((elements, texts) => elements.map((element, index) => ({
      index,
      text: String(element.innerText || element.value || element.getAttribute("aria-label") || "")
        .replace(/\s+/g, " ").trim(),
      visible: (() => {
        const style = getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
      })(),
    })).filter((candidate) => candidate.visible && texts.includes(candidate.text)), rule.refreshTexts);
    if (visibleInputs.length !== 1 || buttonCandidates.length !== 1) {
      return { status: "needs_attention", reason: "签到验证码弹窗结构不唯一，已拒绝操作" };
    }
    if (rule.maxAttempts > 1 && refreshCandidates.length !== 1) {
      return { status: "needs_attention", reason: "签到验证码缺少唯一刷新控件，已拒绝重复识别" };
    }

    for (let attempt = 1; attempt <= rule.maxAttempts; attempt += 1) {
      const captchaImage = await waitForConfiguredCaptchaImage(dialog, rule);
      if (!captchaImage.image) {
        return { status: "needs_attention", reason: captchaImage.error };
      }
      const recognition = await recognizeAlphanumericCaptcha(
        await readConfiguredCaptchaImage(captchaImage.image),
        { minLength: rule.minLength, maxLength: rule.maxLength },
      );
      const codePattern = new RegExp(`^[A-Z0-9]{${rule.minLength},${rule.maxLength}}$`);
      const reliable = codePattern.test(recognition.code) && Number(recognition.confidence) >= rule.minConfidence;
      if (reliable) {
        await inputs.nth(visibleInputs[0]).fill(recognition.code);
        await buttons.nth(buttonCandidates[0].index).click({ timeout: 10000 });
        await sleep(Math.max(1000, Number(config.actionWaitMs) || 0));
        const state = await waitForConfirmedCheckinState(page, config, rule.waitMs);
        if (["signed", "already_signed"].includes(state.status)) {
          return { ...state, reason: `本地图片验证码提交后页面确认签到成功（置信度 ${Math.round(recognition.confidence)}）` };
        }
        if (!await dialog.isVisible().catch(() => false)) {
          return { status: "needs_attention", reason: "签到图片验证码提交后页面未确认成功" };
        }
      }
      if (attempt < rule.maxAttempts) {
        await buttons.nth(refreshCandidates[0].index).click({ timeout: 10000 });
        await sleep(750);
        continue;
      }
      if (!reliable) {
        return {
          status: "interactive_challenge",
          reason: `签到图片验证码本地识别结果不可靠（字符数 ${recognition.code.length}，置信度 ${Math.round(Number(recognition.confidence) || 0)}）`,
        };
      }
    }
    return { status: "interactive_challenge", reason: "签到图片验证码在有限次数内未通过" };
  }


  return { tryConfiguredCheckinCaptchaDialog, readConfiguredCaptchaImage };
}
