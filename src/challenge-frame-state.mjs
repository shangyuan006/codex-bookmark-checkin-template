import { nativeChallengeFrameIsAllowed } from './native-checkin-action.mjs';
import { readChallengeWidgetReadiness } from './challenge-widget-readiness.mjs';

// The browser can render a closed-root iframe before Playwright attaches its
// Frame. Inspect that DOM independently; geometry alone never authorizes a click.
export async function hasCloudflareDomFrame(page, { visibleOnly = true } = {}) {
  let client;
  try {
    if (typeof page.context?.()?.newCDPSession !== 'function') return null;
    client = await page.context().newCDPSession(page);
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
  for (const frame of page.frames()) {
    if (!nativeChallengeFrameIsAllowed(frame.url(),expectedOrigin)) continue;
    const element=await frame.frameElement().catch(()=>null);
    if (!element || !await element.isVisible().catch(()=>false)) continue;
    const box=await element.boundingBox().catch(()=>null);
    if (!box || box.width<=0 || box.height<=0) continue;
    const readiness = await readChallengeWidgetReadiness(frame);
    visibleFrames.push({visible:true,challengeLike:true,...readiness,responsePresent:false});
  }
  if (visibleFrames.length===1) {
    visibleFrames[0].responsePresent=await page.evaluate(()=>[...document.querySelectorAll(
      'input[name="cf-turnstile-response"], textarea[name="cf-turnstile-response"]',
    )].some(element=>String(element.value||'').trim().length>0)).catch(()=>false);
  }
  return visibleFrames;
}
