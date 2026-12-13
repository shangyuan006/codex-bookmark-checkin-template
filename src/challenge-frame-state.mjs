import { nativeChallengeFrameIsAllowed } from './native-checkin-action.mjs';
import { readChallengeWidgetReadiness } from './challenge-widget-readiness.mjs';

// An attached Frame can outlive its owner or wait on a renderer that is being
// replaced. Such a read must not consume the site's entire verification window.
async function inspectFrame(frame, { readiness = false, timeoutMs = 500 } = {}) {
  if (frame.isDetached?.()) return { visible: false };
  let timer;
  const observation = (async () => {
    const element = await frame.frameElement();
    try {
      if (!element || !await element.isVisible()) return { visible: false };
      const box = await element.boundingBox();
      if (!box || box.width <= 0 || box.height <= 0) return { visible: false };
      return { visible: true, ...(readiness ? await readChallengeWidgetReadiness(frame) : {}) };
    } finally { await element?.dispose?.().catch(() => {}); }
  })().catch(() => ({ visible: frame.isDetached?.() ? false : null }));
  try {
    return await Promise.race([observation, new Promise(resolve => {
      timer = setTimeout(() => resolve({ visible: null }), timeoutMs);
    })]);
  } finally { clearTimeout(timer); }
}

export async function hasVisibleCloudflareFrame(page, expectedOrigin) {
  const frames = (page.frames?.() ?? []).filter(frame => {
    try { const url = new URL(frame.url());
      return url.protocol === 'https:' && url.hostname === 'challenges.cloudflare.com' && url.origin !== expectedOrigin
        && !url.username && !url.password;
    } catch { return false; }
  });
  const observations = await Promise.all(frames.map(frame => inspectFrame(frame)));
  return observations.some(value => value.visible === true);
}

// The browser can render a closed-root iframe before Playwright attaches its
// Frame. Inspect that DOM independently; geometry alone never authorizes a click.
export async function hasCloudflareDomFrame(page, { visibleOnly = true } = {}) {
  let timer, client, expired = false;
  try {
    return await Promise.race([inspectCloudflareDomFrame(page, { visibleOnly, onClient: value => {
      client = value;
      if (expired) { void client.detach().catch(() => {}); return false; }
      return true;
    } }), new Promise(resolve => {
      timer = setTimeout(() => { expired = true; void client?.detach().catch(() => {}); resolve(null); }, 750);
    })]);
  } finally { clearTimeout(timer); }
}

async function inspectCloudflareDomFrame(page, { visibleOnly, onClient }) {
  let client;
  try {
    if (typeof page.context?.()?.newCDPSession !== 'function') return null;
    client = await page.context().newCDPSession(page);
    if (!onClient(client)) return null;
    const { root } = await client.send('DOM.getDocument', { depth: -1, pierce: true });
    const candidates = [];
    const walk = node => {
      const attrs = node.attributes ?? [], index = attrs.indexOf('src');
      if (node.nodeName === 'IFRAME' && index >= 0) {
        try {
          const url = new URL(attrs[index + 1]);
          if (url.protocol === 'https:' && url.hostname === 'challenges.cloudflare.com'
            && !url.username && !url.password) candidates.push(node.backendNodeId);
        } catch { /* An unattached or unrelated iframe is not a provider. */ }
      }
      for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? [])]) walk(child);
      if (node.contentDocument) walk(node.contentDocument);
    };
    walk(root);
    // During an iframe replacement its live source can be present in the frame
    // tree before the DOM src attribute or Playwright Frame owner is available.
    if (!candidates.length) {
      const { frameTree } = await client.send('Page.getFrameTree');
      const visit = async tree => {
        if (!tree) return;
        try {
          const url = new URL(tree.frame?.url);
          if (url.protocol === 'https:' && url.hostname === 'challenges.cloudflare.com'
            && !url.username && !url.password) {
            const owner = await client.send('DOM.getFrameOwner', { frameId: tree.frame.id });
            if (owner.backendNodeId) candidates.push(owner.backendNodeId);
          }
        } catch { /* Detached frames cannot establish a provider. */ }
        for (const child of tree.childFrames ?? []) await visit(child);
      };
      await visit(frameTree);
    }
    if (!visibleOnly) return candidates.length > 0;
    for (const backendNodeId of candidates) {
      const { object } = await client.send('DOM.resolveNode', { backendNodeId, objectGroup: 'checkin-provider' });
      if (!object?.objectId) continue;
      const { result } = await client.send('Runtime.callFunctionOn', {
        objectId: object.objectId, returnByValue: true,
        functionDeclaration: `function() {
          const rect = this.getBoundingClientRect(), style = getComputedStyle(this);
          return this.isConnected && rect.width > 0 && rect.height > 0
            && style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) !== 0
            && (!this.checkVisibility || this.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}));
        }`,
      });
      if (result?.value === true) return true;
    }
    return false;
  } catch { return null; }
  finally {
    await client?.send('Runtime.releaseObjectGroup', { objectGroup: 'checkin-provider' }).catch(() => {});
    await client?.detach().catch(() => {});
  }
}

// Read the browser frame tree as well as the light DOM. A closed-shadow
// Turnstile frame can be absent from document.querySelectorAll('iframe').
// Return booleans only: the response value must never leave the browser.
export async function readCloudflareFrameEvidence(page, expectedOrigin) {
  if (typeof page.frames !== 'function') return [];
  const visibleFrames=[];
  const frames = page.frames().filter(frame => nativeChallengeFrameIsAllowed(frame.url(), expectedOrigin));
  for (const observation of await Promise.all(frames.map(frame => inspectFrame(frame, { readiness: true })))) {
    if (observation.visible === false) continue;
    // An unreadable known challenge remains unresolved. Timeout is never proof
    // of absence or verification success.
    visibleFrames.push({ ...observation, visible: true, challengeLike: true, responsePresent: false,
      ...(observation.visible === null ? { loading: true, resolvedState: false, inspectionState: 'unreadable' } : {}) });
  }
  if (visibleFrames.length===1) {
    visibleFrames[0].responsePresent=await page.evaluate(()=>[...document.querySelectorAll(
      'input[name="cf-turnstile-response"], textarea[name="cf-turnstile-response"]',
    )].some(element=>String(element.value||'').trim().length>0)).catch(()=>false);
  }
  return visibleFrames;
}
