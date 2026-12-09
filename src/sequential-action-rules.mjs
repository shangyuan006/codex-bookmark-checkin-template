import { normalizeText } from './detector.mjs';
import { assertBookmarkNavigation } from './security.mjs';
import { sequentialActionType, normalizeSequentialCompletedControl } from './sequential-action-evidence.mjs';
import { normalizeSequentialStatusCheck } from './sequential-status.mjs';

function normalizedSequentialTexts(values, label, maximum = 20) {
  if (values == null) return [];
  if (!Array.isArray(values)) throw new Error(`${label} 必须是数组`);
  const normalized = [...new Set(values.map((value) => normalizeText(value)).filter(Boolean))];
  if (normalized.length > maximum) throw new Error(`${label} 配置过多`);
  if (normalized.some((value) => value.length > 120)) throw new Error(`${label} 包含过长文本`);
  return normalized;
}

function normalizedSequentialTags(values, label, maximum = 8) {
  if (values == null) return [];
  if (!Array.isArray(values)) throw new Error(`${label} 必须是数组`);
  const normalized = [...new Set(values.map((value) => String(value ?? "").trim().toUpperCase()).filter(Boolean))];
  if (normalized.length > maximum || normalized.some((value) => !/^[A-Z][A-Z0-9-]{0,31}$/.test(value))) {
    throw new Error(`${label} 包含无效标签`);
  }
  return normalized;
}

function normalizeSequentialSuccessCondition(raw) {
  const pathValue = String(raw?.path || "").trim();
  if (!/^[A-Za-z0-9_.-]{1,120}$/.test(pathValue)) {
    throw new Error("顺序动作响应成功字段路径无效");
  }
  const hasEquals = Object.hasOwn(raw ?? {}, "equals");
  const includes = String(raw?.includes ?? "").trim();
  if (!hasEquals && !includes) throw new Error("顺序动作响应成功条件缺少 equals 或 includes");
  if (includes.length > 120) throw new Error("顺序动作响应成功条件过长");
  return {
    path: pathValue,
    ...(hasEquals ? { equals: raw.equals } : {}),
    ...(includes ? { includes } : {}),
  };
}

function normalizeSequentialResponseEvidence(raw) {
  const urlIncludes = String(raw?.urlIncludes || "").trim().toLowerCase();
  if (!urlIncludes || urlIncludes.length > 160 || /[\u0000-\u001f\u007f]/.test(urlIncludes)) {
    throw new Error("顺序动作响应 URL 特征无效");
  }
  const methods = normalizedSequentialTexts(raw.methods ?? ["POST"], "顺序动作响应方法", 6)
    .map((value) => value.toUpperCase());
  if (methods.some((value) => !/^[A-Z]{3,10}$/.test(value))) {
    throw new Error("顺序动作响应方法无效");
  }
  const statuses = [...new Set((raw.statuses ?? []).map((value) => Number(value)))];
  if (statuses.some((value) => !Number.isInteger(value) || value < 100 || value > 599)) {
    throw new Error("顺序动作响应状态码无效");
  }
  const successAny = (raw.successAny ?? []).map(normalizeSequentialSuccessCondition);
  if (successAny.length === 0 || successAny.length > 12) {
    throw new Error("顺序动作响应必须配置有限的成功字段条件");
  }
  return { urlIncludes, methods, statuses, successAny };
}

function normalizeSequentialRejectionEvidence(raw) {
  const path = raw?.urlPath;
  if (typeof path !== 'string' || !/^\/(?!\/)/.test(path) || /[?#\r\n]/.test(path)) throw new Error('Rejection evidence requires an exact request path');
  const rule = normalizeSequentialResponseEvidence({ ...raw, urlIncludes: path, successAny: raw.rejectedAny });
  if (!rule.statuses.length || rule.statuses.some(status => status < 400 || status >= 500 || status === 429)
    || rule.methods.some(method => ['GET', 'HEAD', 'OPTIONS'].includes(method))) throw new Error('Rejection evidence requires an explicit client rejection');
  return { ...rule, urlPath: path, verificationRequired: raw.verificationRequired === true };
}

export function getConfiguredSequentialActionRule(target, config = {}) {
  const raw = config?.sequentialActionRules?.[target?.origin];
  if (!raw) return null;
  const allowedOrigins = target?.allowedOrigins ?? [target?.origin];
  const rawSteps = raw?.steps;
  if (!Array.isArray(rawSteps) || rawSteps.length === 0 || rawSteps.length > 8) {
    throw new Error("顺序动作规则必须包含 1 到 8 个步骤");
  }
  const steps = rawSteps.map((step, index) => {
    const url = assertBookmarkNavigation(String(step?.url || ""), allowedOrigins);
    let entryNavigation;
    if (step.entryNavigation != null) {
      const { homePath, linkText, loginText } = step.entryNavigation;
      const destination = new URL(url);
      if (rawSteps.length !== 1 || destination.origin !== target.origin || destination.search || destination.hash
        || typeof homePath !== 'string' || !/^\/(?!\/)[^?#\\]*$/u.test(homePath)
        || homePath === destination.pathname || new URL(homePath, destination).pathname !== homePath
        || [linkText, loginText].some(text => typeof text !== 'string' || !normalizeText(text) || text.length > 80)
        || normalizeText(linkText) === normalizeText(loginText)) {
        throw new Error('顺序动作入口要求单步骤、同源精确页面及不同的签到与登录控件');
      }
      entryNavigation = { homePath, linkText: normalizeText(linkText), loginText: normalizeText(loginText) };
    }
    const actionTexts = normalizedSequentialTexts(step?.actionTexts, `顺序动作第 ${index + 1} 步按钮文本`, 10);
    if (actionTexts.length === 0) throw new Error(`顺序动作第 ${index + 1} 步缺少按钮文本`);
    const actionTextPattern = step?.actionTextPattern;
    if (actionTextPattern != null) {
      if (typeof actionTextPattern !== 'string' || actionTextPattern.length > 200
        || !actionTextPattern.startsWith('^') || !actionTextPattern.endsWith('$')
        || /[\r\n]/.test(actionTextPattern) || new RegExp(actionTextPattern, 'u').test('')) {
        throw new Error('顺序动作按钮表达式必须有边界且不能匹配空文本');
      }
    }
    const actionType = sequentialActionType({ ...step, url, actionTexts });
    if (!/^[a-z][a-z0-9_-]{0,63}$/.test(actionType)) throw new Error('顺序动作 actionType 必须为稳定匿名标识');
    const dailyQuotaPattern = step?.dailyQuotaPattern ?? null;
    const dailyQuotaMinimum = Number(step?.dailyQuotaMinimum ?? 10);
    if (step?.dailyQuotaZeroIsComplete === true && dailyQuotaPattern === null) {
      throw new Error("顺序动作配额完成规则需要每日配额表达式");
    }
    if (dailyQuotaPattern !== null) {
      if (typeof dailyQuotaPattern !== "string" || !dailyQuotaPattern || dailyQuotaPattern.length > 200
        || !Number.isSafeInteger(dailyQuotaMinimum) || dailyQuotaMinimum < 1) {
        throw new Error("顺序动作每日配额规则无效");
      }
      try { new RegExp(dailyQuotaPattern,"g"); } catch { throw new Error("顺序动作每日配额表达式无效"); }
    }
    return {
      url,
      ...(entryNavigation ? { entryNavigation } : {}),
      actionType,
      actionTexts,
      ...(actionTextPattern != null ? { actionTextPattern } : {}),
      actionTags: normalizedSequentialTags(step?.actionTags, `顺序动作第 ${index + 1} 步控件标签`),
      preferInteractive: step?.preferInteractive === true,
      completedTexts: normalizedSequentialTexts(step?.completedTexts, `顺序动作第 ${index + 1} 步完成文本`),
      completedControl: normalizeSequentialCompletedControl(step?.completedControl),
      dailyUnsignedControl: step?.dailyCheckin === true ? normalizeSequentialCompletedControl(step?.dailyUnsignedControl) : null,
      statusCheck: normalizeSequentialStatusCheck(step?.statusCheck, url),
      successTexts: normalizedSequentialTexts(step?.successTexts, `顺序动作第 ${index + 1} 步成功文本`),
      completedIncludes: normalizedSequentialTexts(step?.completedIncludes, `顺序动作第 ${index + 1} 步完成关键词`),
      successIncludes: normalizedSequentialTexts(step?.successIncludes, `顺序动作第 ${index + 1} 步成功关键词`),
      responseEvidence: (step?.responseEvidence ?? []).map(normalizeSequentialResponseEvidence),
      rejectionEvidence: (step?.rejectionEvidence ?? []).map(normalizeSequentialRejectionEvidence),
      waitMs: Math.max(1000, Math.min(60_000, Number(step?.waitMs) || 10_000)),
      disabledActionIsComplete: step?.disabledActionIsComplete === true,
      dailyCheckin: step?.dailyCheckin === true,
      dailyQuotaPattern,
      dailyQuotaMinimum,
      dailyQuotaZeroIsComplete: step?.dailyQuotaZeroIsComplete === true,
      acceptGenericCheckinState: step?.acceptGenericCheckinState !== false,
      reloadOnUnconfirmed: step?.reloadOnUnconfirmed === true,
    };
  });
  return { steps };
}

