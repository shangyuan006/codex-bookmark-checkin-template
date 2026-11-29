import fs from 'node:fs/promises';
import { loadRuntimeConfig } from './runtime-config.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { findBookmarkTarget } from './bookmarks.mjs';
import { configuredIdleUnlockRule, unlockRetainedPage } from './idle-unlock.mjs';
import { connectOverCdpWithRetry } from './native-cdp.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
let browser, credential;
try {
  const port = Number(process.argv[2]), origin = new URL(process.argv[3]).origin, documentStartedAt = Number(process.argv[4]);
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || !Number.isFinite(documentStartedAt)) throw new Error();
  const config = await loadRuntimeConfig(root);
  const { target } = await findBookmarkTarget(config.bookmarksPath, origin, config);
  const rule = configuredIdleUnlockRule(target, config);
  if (!rule) throw new Error();
  let input = '';
  for await (const chunk of process.stdin) { input += chunk; if (input.length > 16384) throw new Error(); }
  credential = JSON.parse(input); input = '';
  browser = await connectOverCdpWithRetry(chromium, port, { timeoutMs: 15000, attemptTimeoutMs: 2000 });
  const pages = [];
  for (const page of browser.contexts()[0].pages()) {
    const url = new URL(page.url());
    if (url.origin === origin && url.pathname === rule.lockedPath
      && await page.evaluate(() => performance.timeOrigin) === documentStartedAt) pages.push(page);
  }
  if (pages.length !== 1) throw new Error();
  process.stdout.write(JSON.stringify(await unlockRetainedPage(pages[0], target, config, credential)));
} catch { process.stdout.write(JSON.stringify({ outcome: 'helper_failed', attempted: false })); }
finally { credential = null; await browser?.close().catch(() => {}); }
