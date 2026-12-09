import { registerPassiveTarget } from './passive-target-registry.mjs';

export function configuredSessionChallengeRecovery(origin, raw) {
  if (raw === undefined) return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)
    || Object.keys(raw).some(key => !['provider', 'path', 'timeoutMs'].includes(key))
    || raw.provider !== 'aliyun_esa' || typeof raw.path !== 'string'
    || !raw.path.startsWith('/') || raw.path.startsWith('//')) {
    throw new Error('Invalid session challenge recovery rule');
  }
  const url = new URL(raw.path, origin);
  const timeoutMs = raw.timeoutMs ?? 12000;
  if (url.origin !== origin || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
    || !Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 15000) {
    throw new Error('Session challenge recovery requires an exact same-origin HTTPS path and a bounded timeout');
  }
  return { provider: raw.provider, url: url.href, timeoutMs };
}

async function createBackgroundPage(page) {
  const context = page.context(), session = await context.newCDPSession(page);
  let targetId, resolveTarget;
  const targetReady = new Promise(resolve => { resolveTarget = resolve; });
  try {
    const { targetInfo } = await session.send('Target.getTargetInfo');
    const pending = context.waitForEvent('page', { timeout: 5000, predicate: async candidate => {
      const expected = await targetReady;
      if (!expected) return false;
      const probe = await context.newCDPSession(candidate);
      try { return (await probe.send('Target.getTargetInfo')).targetInfo.targetId === expected; }
      finally { await probe.detach().catch(() => {}); }
    } });
    void pending.catch(() => {});
    targetId = (await session.send('Target.createTarget', { url: 'about:blank', background: true,
      ...(targetInfo.browserContextId ? { browserContextId: targetInfo.browserContextId } : {}) })).targetId;
    resolveTarget(targetId);
    return await pending;
  } catch (error) {
    if (targetId) await session.send('Target.closeTarget', { targetId }).catch(() => {});
    throw error;
  } finally { resolveTarget(null); await session.detach().catch(() => {}); }
}

// Let the browser execute the site's normal protection document. No challenge
// values, cookies or authentication headers are read or recreated here.
export async function recoverSessionChallenge(page, rule) {
  if (!rule || rule.provider !== 'aliyun_esa') return false;
  const retainedUrl = page.url();
  if (new URL(retainedUrl).origin !== new URL(rule.url).origin) return false;
  const reserved = await page.evaluate(url => {
    const key = Symbol.for('codex.bookmark-checkin.session-challenge');
    const previous = globalThis[key], now = Date.now();
    if (previous?.url === url && now - previous.at < 60000) return false;
    globalThis[key] = { url, at: now };
    return true;
  }, rule.url).catch(() => false);
  if (!reserved) return false;
  let probe, unregisterPassive;
  try {
    probe = await createBackgroundPage(page);
    unregisterPassive = await registerPassiveTarget(page.context(), page, probe, new URL(rule.url).origin);
    // Only this reviewed GET is allowed, including its normal reload. A
    // redirect or a script cannot turn the probe into a check-in submission.
    await probe.route('**/*', route => {
      const request = route.request();
      return request.url() === rule.url && ['GET', 'HEAD'].includes(request.method())
        ? route.fallback() : route.abort('blockedbyclient');
    });
    const deadline = Date.now() + rule.timeoutMs;
    const remaining = () => Math.max(1, deadline - Date.now());
    await probe.goto(rule.url, { waitUntil: 'domcontentloaded', timeout: remaining() });
    await probe.waitForFunction(expected => {
      if (location.href !== expected || !/application\/json/i.test(document.contentType)) return false;
      try { return JSON.parse(document.body.innerText)?.success === true; } catch { return false; }
    }, rule.url, { timeout: remaining() });
    return page.url() === retainedUrl && probe.url() === rule.url;
  } catch { return false; }
  finally { if (probe) await probe.close().catch(() => {}); await unregisterPassive?.(); }
}
