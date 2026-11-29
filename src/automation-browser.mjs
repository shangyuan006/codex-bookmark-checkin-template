import fs from "node:fs/promises";
import { chromium } from "playwright-core";
import { normalizeRuntimeProfilePaths } from './runtime-config.mjs';

export async function launchAutomationContext(config) {
  config = normalizeRuntimeProfilePaths(config);
  const browserExecutable = config.browserExecutable ?? config.chromeExecutable;
  if (!browserExecutable) throw new Error("Browser executable is not configured");
  await fs.access(browserExecutable);
  const disabledFeatures = [
    "Translate",
    "MediaRouter",
    ...(config.disableOptimizationGuideOnDeviceModel === false ? [] : ["OptimizationGuideOnDeviceModel"]),
  ];
  const context = await chromium.launchPersistentContext(config.automationUserDataDir, {
    executablePath: browserExecutable,
    ignoreDefaultArgs: ["--password-store=basic", "--use-mock-keychain", "--enable-automation"],
    headless: config.headless,
    locale: "zh-CN",
    timezoneId: "Asia/Shanghai",
    viewport: config.headless ? { width: 1365, height: 900 } : null,
    acceptDownloads: false,
    serviceWorkers: "allow",
    args: [
      "--profile-directory=Default",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-sync",
      "--disable-component-update",
      "--disable-features=" + disabledFeatures.join(","),
      "--disable-blink-features=AutomationControlled",
      ...(config.backgroundWindowMode === "offscreen" ? ["--window-position=-32000,-32000", "--window-size=1365,900"] : []),
      ...(config.backgroundWindowMode === "visible" ? ["--window-position=80,80", "--window-size=1365,900"] : []),
    ],
  });
  return context;
}
