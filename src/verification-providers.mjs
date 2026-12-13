// Read-only classification. These rules never grant permission to click or
// submit; interaction keeps its separately reviewed trust checks.
export const CLOUDFLARE_HOST = 'challenges.cloudflare.com';
export const ALIYUN_WIDGET_SELECTOR = '#aliyunCaptcha-window-popup,#aliyunCaptcha-window-embed,#aliyunCaptcha-mask';

export function isCloudflareFrameUrl(value, { allowSubdomains = true } = {}) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password
      && (url.hostname === CLOUDFLARE_HOST || allowSubdomains && url.hostname.endsWith('.' + CLOUDFLARE_HOST));
  } catch { return false; }
}

export function isAliyunVerificationUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password
      && (['o.alicdn.com', 'g.alicdn.com'].includes(url.hostname) && url.pathname.startsWith('/captcha-frontend/')
        || /(?:^|\.)(?:captcha-open[^.]*|static-captcha[^.]*)\.aliyuncs\.com$/.test(url.hostname));
  } catch { return false; }
}
