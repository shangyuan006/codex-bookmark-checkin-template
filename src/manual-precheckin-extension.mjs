import { loadRuntimeConfig } from './runtime-config.mjs';
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readBookmarkPlan } from "./bookmarks.mjs";
import { getConfiguredPreCheckinNavigationRule } from "./pre-checkin-navigation.mjs";
import { manualPresenceWorker, manualTargetScopeFingerprint } from './manual-target-presence.mjs';

function isWithin(parent, candidate) {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate));
  return relative && !relative.startsWith("..") && !path.isAbsolute(relative);
}

async function removeOwnedDirectory(rootDirectory, outputDirectory) {
  const tmpDirectory = path.join(rootDirectory, "tmp");
  if (!isWithin(tmpDirectory, outputDirectory)) {
    throw new Error("manual pre-check-in extension path escaped tmp");
  }
  const stat = await fs.lstat(outputDirectory).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!stat) return;
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error("refusing unsafe manual pre-check-in extension path");
  }
  await fs.rm(outputDirectory, { recursive: true, force: true });
}

function normalizeHandoffItems(document) {
  if (!document || !Array.isArray(document.targets)) {
    throw new Error("manual pre-check-in input is invalid");
  }
  return document.targets.map((item) => {
    const origin = new URL(String(item?.origin ?? "")).origin;
    const url = new URL(String(item?.url ?? ""));
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) {
      throw new Error("manual pre-check-in target is invalid");
    }
    return { origin, url: url.href };
  });
}

export function manualPrecheckinContentScript(rules) {
  const rule = rules[location.origin];
  if (!rule) return;
  const report = state => { document.documentElement.dataset.manualPrecheckinState = state; };
  if (location.pathname === rule.expectedPath) { report('complete'); return; }

  const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
  const normalize = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
  const visible = (element) => {
    const style = getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    return style.display !== "none" && style.visibility !== "hidden"
      && rect.width > 0 && rect.height > 0;
  };
  const roleCandidates = (role) => {
    if (role === "button") {
      return [...document.querySelectorAll('button, input[type="button"], input[type="submit"], input[type="reset"], [role="button"]')];
    }
    if (role === "link") return [...document.querySelectorAll('a[href], [role="link"]')];
    return [...document.querySelectorAll('[role="menuitem"]')];
  };
  const accessibleName = (element) => normalize(
    element.getAttribute("aria-label") || element.innerText || element.value || element.textContent,
  );
  // Split CSS lists without splitting commas in quoted text or attribute values.
  // Only the reviewed, exact Playwright :text-is() suffix is translated.
  const select = selector => {
    let start = 0, depth = 0, quote = null, escaped = false;
    const parts = [];
    for (let i = 0; i < selector.length; i++) {
      const c = selector[i];
      if (escaped) { escaped = false; continue; }
      if (c === '\\') { escaped = true; continue; }
      if (quote) { if (c === quote) quote = null; continue; }
      if (c === '"' || c === "'") { quote = c; continue; }
      if (c === '(' || c === '[') depth++;
      if (c === ')' || c === ']') depth--;
      if (c === ',' && depth === 0) { parts.push(selector.slice(start, i)); start = i + 1; }
      if (depth < 0) throw new Error('unsupported_selector');
    }
    parts.push(selector.slice(start));
    if (quote || depth || escaped) throw new Error('unsupported_selector');
    const matches = parts.flatMap(part => {
      const text = part.trim().match(/^(.*):text-is\(\s*(['"])((?:\\.|[^\\])*?)\2\s*\)$/);
      const css = text ? text[1].trim() || '*' : part.trim();
      if (!css || /:text-is\(|:has-text\(|:text\(|>>/.test(css)) throw new Error('unsupported_selector');
      let elements;
      try { elements = [...document.querySelectorAll(css)]; }
      catch { throw new Error('unsupported_selector'); }
      const exact = text && normalize(text[3].replace(/\\(['"\\])/g, '$1'));
      return text ? elements.filter(element => normalize(element.innerText || element.textContent) === exact) : elements;
    });
    return [...new Set(matches)];
  };
  const locate = (step) => {
    const candidates = step.selector
      ? select(step.selector)
      : roleCandidates(step.role).filter((element) => accessibleName(element) === step.name);
    if (candidates.length > 20) throw new Error("candidate set too large");
    const matches = candidates.filter((element) => visible(element)
      && !element.disabled && element.getAttribute("aria-disabled") !== "true");
    if (matches.length > 1) throw new Error("candidate is not unique");
    return matches[0] ?? null;
  };
  const waitForCandidate = async (step) => {
    const deadline = Date.now() + rule.waitMs;
    do {
      const candidate = locate(step);
      if (candidate) return candidate;
      if (Date.now() >= deadline) break;
      await delay(100);
    } while (true);
    throw new Error("candidate was not found");
  };

  report('navigating');
  return (async () => {
    const initialOrigin = location.origin;
    for (const step of rule.steps) {
      const candidate = await waitForCandidate(step);
      candidate.click();
      await delay(rule.afterClickWaitMs);
      if (location.origin !== initialOrigin) throw new Error("navigation left the allowed origin");
    }
    const deadline = Date.now() + rule.waitMs;
    while (location.pathname !== rule.expectedPath) {
      if (location.origin !== initialOrigin || Date.now() >= deadline) {
        throw new Error("expected path was not reached");
      }
      await delay(100);
    }
    report('complete');
  })().catch(error => { report(error.message === 'unsupported_selector' ? 'unsupported_selector' : 'navigation_failed'); });
}

function extensionSource(rules) {
  return `const RULES = ${JSON.stringify(rules)};\n(${manualPrecheckinContentScript.toString()})(RULES);\n`;
}

export async function buildManualPrecheckinExtension({
  rootDirectory,
  inputPath,
  outputDirectory = path.join(rootDirectory, "tmp", "manual-precheckin-extension"),
}) {
  const tmpDirectory = path.join(rootDirectory, "tmp");
  if (!isWithin(tmpDirectory, inputPath) || !isWithin(tmpDirectory, outputDirectory)) {
    throw new Error("manual pre-check-in files must stay inside tmp");
  }
  const inputStat = await fs.lstat(inputPath);
  if (inputStat.isSymbolicLink() || !inputStat.isFile()) {
    throw new Error("refusing unsafe manual pre-check-in input");
  }
  const [config, input] = await Promise.all([
    loadRuntimeConfig(rootDirectory),
    fs.readFile(inputPath, "utf8").then(JSON.parse),
  ]);
  const plan = await readBookmarkPlan(config.bookmarksPath, config);
  const targetByOrigin = new Map(plan.targets.map((target) => [target.origin, target]));
  const rules = {};
  const items = normalizeHandoffItems(input);
  for (const item of items) {
    const target = targetByOrigin.get(item.origin);
    if (!target) throw new Error("manual pre-check-in target is not in the bookmark plan");
    if (!target.candidates.some((candidate) => new URL(candidate).href === item.url)) {
      throw new Error("manual pre-check-in URL is not a current bookmark candidate");
    }
    const activeOrigin = new URL(item.url).origin;
    const rule = getConfiguredPreCheckinNavigationRule(target, activeOrigin, config);
    if (rule) rules[activeOrigin] = rule;
  }

  await removeOwnedDirectory(rootDirectory, outputDirectory);
  const origins = Object.keys(rules).sort();
  const presence = input.presence;
  if (presence && (!/^[a-f0-9]{32}$/.test(presence.identity ?? '') || !Number.isInteger(presence.port)
    || presence.port < 1024 || presence.port > 65535)) throw new Error('Invalid presence scope');
  if (origins.length === 0 && !presence) return { enabled: false, ruleCount: 0 };

  await fs.mkdir(outputDirectory, { recursive: true });
  const manifest = {
    manifest_version: 3,
    name: "Check-in manual pre-navigation",
    version: "1.0.0",
    ...(origins.length ? { content_scripts: [{
      matches: origins.map((origin) => `${origin}/*`),
      js: ["navigate.js"],
      run_at: "document_idle",
    }] } : {}),
    ...(presence ? { permissions: ['tabs'], host_permissions: [`http://127.0.0.1:${presence.port}/*`],
      background: { service_worker: 'presence.js' } } : {}),
  };
  try {
    await Promise.all([
      fs.writeFile(path.join(outputDirectory, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      }),
      fs.writeFile(path.join(outputDirectory, "navigate.js"), extensionSource(rules), {
        encoding: "utf8",
        mode: 0o600,
      }),
      ...(presence ? [fs.writeFile(path.join(outputDirectory, 'presence.js'),
        `(${manualPresenceWorker.toString()})(${JSON.stringify(items.map(item => new URL(item.url).origin))},${JSON.stringify(`http://127.0.0.1:${presence.port}/presence`)},${JSON.stringify(presence.identity)},${JSON.stringify(manualTargetScopeFingerprint(items))});\n`, { mode: 0o600 })] : []),
    ]);
  } catch (error) {
    await removeOwnedDirectory(rootDirectory, outputDirectory).catch(() => {});
    throw error;
  }
  return { enabled: true, ruleCount: origins.length };
}

const sourcePath = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === sourcePath) {
  const rootDirectory = path.dirname(path.dirname(sourcePath));
  const inputPath = path.resolve(String(process.argv[2] ?? ""));
  process.stdout.write(JSON.stringify(await buildManualPrecheckinExtension({ rootDirectory, inputPath })));
}
