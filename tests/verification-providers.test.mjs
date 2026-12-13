import test from 'node:test';
import assert from 'node:assert/strict';
import { isCloudflareFrameUrl, isAliyunVerificationUrl } from '../src/verification-providers.mjs';

const withCredentials = value => { const url = new URL(value); url.username = 'fixture'; return url.href; };

test('read-only CF classification accepts exact and real subdomains, without changing the exact-only option', () => {
  assert.equal(isCloudflareFrameUrl('https://challenges.cloudflare.com/frame'), true);
  assert.equal(isCloudflareFrameUrl('https://child.challenges.cloudflare.com/frame'), true);
  assert.equal(isCloudflareFrameUrl('https://child.challenges.cloudflare.com/frame', { allowSubdomains: false }), false);
  for (const url of ['http://challenges.cloudflare.com/frame', 'https://challenges.cloudflare.com.example/frame',
    'https://fakechallenges.cloudflare.com/frame', withCredentials('https://challenges.cloudflare.com/frame'), 'not a URL']) {
    assert.equal(isCloudflareFrameUrl(url), false, url);
  }
});

test('read-only Aliyun classification binds HTTPS, domain and CDN path', () => {
  for (const url of ['https://o.alicdn.com/captcha-frontend/widget.js', 'https://g.alicdn.com/captcha-frontend/widget.js',
    'https://static-captcha.aliyuncs.com/widget']) {
    assert.equal(isAliyunVerificationUrl(url), true, url);
  }
  for (const url of ['http://o.alicdn.com/captcha-frontend/widget.js', 'https://g.alicdn.com/other/widget.js',
    'https://captcha-open.aliyuncs.com.example/widget', 'https://captcha-open.example.aliyuncs.com/widget',
    withCredentials('https://static-captcha.aliyuncs.com/widget'), 'broken']) {
    assert.equal(isAliyunVerificationUrl(url), false, url);
  }
  assert.equal(isAliyunVerificationUrl('https://captcha-open-1.aliyuncs.com/widget'), true);
});
