import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCurrentPlan } from './current-plan.mjs';
import { checkRuntimeIntegrity } from './runtime-integrity.mjs';
import { inspectRuntimeConfiguration } from './runtime-config.mjs';
import { inspectOcrModel } from './ocr-runtime.mjs';

// Independent failures retain their own result; no raw exception reaches the
// PowerShell health report and one failed probe cannot hide the other checks.
export async function collectHealthProbes(root, {
  currentPlan = loadCurrentPlan, runtimeIntegrity = checkRuntimeIntegrity,
  configValidation = inspectRuntimeConfiguration, ocrModel = inspectOcrModel,
} = {}) {
  const probes = { currentPlan, runtimeIntegrity, configValidation, ocrModel };
  const results = await Promise.allSettled(Object.values(probes).map(probe => Promise.resolve().then(() => probe(root))));
  const fallback = { currentPlan: null,
    runtimeIntegrity: { schemaVersion: 1, ok: false, issues: [{ reason: 'runtime_integrity_unreadable' }] },
    configValidation: { ok: false, issues: [{ field: 'configuration', code: 'config_unreadable', severity: 'error' }] },
    ocrModel: { ok: false, code: 'ocr_model_unreadable' } };
  return { schemaVersion: 1, ...Object.fromEntries(Object.keys(probes).map((key, i) =>
    [key, results[i].status === 'fulfilled' ? results[i].value : fallback[key]])) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const index = process.argv.indexOf('--root');
  const root = index < 0 ? path.dirname(path.dirname(fileURLToPath(import.meta.url))) : path.resolve(process.argv[index + 1]);
  console.log(JSON.stringify(await collectHealthProbes(root)));
}
