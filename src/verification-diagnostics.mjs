// Persist only fixed stages, timestamps, counts and public numeric error codes. Never
// persist console text, frame URLs, response bodies or verification tokens.
export function watchVerificationDiagnostics(page, { now = Date.now, watchdogMs = 0, provider = 'cloudflare' } = {}) {
  if (!['cloudflare', 'aliyun', 'auto'].includes(provider)) throw new Error('Unsupported verification provider');
  let observedProvider = provider === 'auto' ? 'unknown' : provider;
  const startedAt = now(), known = new WeakSet(), codes = new Set(), events = [];
  const observationStartedAt = new Date().toISOString();
  let attached = 0, detached = 0, failed = 0, firstWidgetAt = null, widgetVisible = false;
  let widgetStage = null;
  const elapsed = () => Math.max(0, now() - startedAt);
  const isChallenge = value => {
    try {
      const url = new URL(value);
      const cf = url.hostname === 'challenges.cloudflare.com';
      const aliyun = ['o.alicdn.com', 'g.alicdn.com'].includes(url.hostname) && url.pathname.startsWith('/captcha-frontend/')
        || /(?:^|\.)(?:captcha-open[^.]*|static-captcha[^.]*)\.aliyuncs\.com$/.test(url.hostname);
      return provider === 'auto' ? cf || aliyun : provider === 'cloudflare' ? cf : aliyun;
    } catch { return false; }
  };
  const event = kind => { events.push({ kind, elapsedMs: elapsed(), provider: observedProvider }); if (events.length > 24) events.shift(); };
  const frame = value => {
    if (!known.has(value) && isChallenge(value.url())) {
      known.add(value); attached++; event('frame_observed');
    }
  };
  const detach = value => { if (known.has(value)) { detached++; event('frame_detached'); } };
  const requestFailed = request => { if (isChallenge(request.url())) { failed++; event('request_failed'); } };
  const consoleMessage = message => {
    if (observedProvider !== 'cloudflare') return;
    const match = /(?:turnstile|cloudflare)[\s\S]{0,80}?\b([1-9]\d{4,5})\b/i.exec(message.text());
    if (match && codes.size < 12) { codes.add(Number(match[1])); event('public_error_code'); }
  };
  page.on('frameattached', frame); page.on('framenavigated', frame); page.on('framedetached', detach);
  page.on('requestfailed', requestFailed); page.on('console', consoleMessage);
  for (const value of page.frames?.() ?? []) frame(value);
  return {
    observeReadiness(readiness) {
      if (provider === 'auto' && ['cloudflare', 'aliyun', 'unknown', 'mixed'].includes(readiness.verificationProvider)) {
        observedProvider = readiness.verificationProvider;
      }
      widgetVisible = readiness.widgetPresent === true;
      if (['absent','awaiting_trigger','awaiting_drag','checking','rejected','passed','visible_unknown'].includes(readiness.verificationStage)) {
        if (widgetStage !== readiness.verificationStage) event('widget_'+readiness.verificationStage);
        widgetStage = readiness.verificationStage;
      }
      if (readiness.widgetPresent && firstWidgetAt === null) { firstWidgetAt = elapsed(); event('widget_visible'); }
    },
    diagnostics: () => ({ provider: observedProvider, configuredProvider: provider, startedAt: observationStartedAt,
      manualRequired: observedProvider !== 'cloudflare' && widgetVisible,
      ...(widgetStage ? { widgetStage } : {}),
      challengeFrameCount: attached, challengeFrameDetachedCount: detached,
      challengeFrameReplacementCount: Math.min(detached, Math.max(0, attached - 1)), challengeRequestFailedCount: failed,
      publicErrorCodes: [...codes], firstWidgetAfterMs: firstWidgetAt,
      // A hint about the site's configured watchdog, not proof CF rejected it.
      siteWatchdogElapsed: watchdogMs > 0 && firstWidgetAt !== null && elapsed() - firstWidgetAt >= watchdogMs,
      events: events.map(value => ({ ...value })) }),
    stop() {
      page.off('frameattached', frame); page.off('framenavigated', frame); page.off('framedetached', detach);
      page.off('requestfailed', requestFailed); page.off('console', consoleMessage);
    },
  };
}
