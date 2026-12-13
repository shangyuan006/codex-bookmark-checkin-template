import path from 'node:path';
import { createHash } from 'node:crypto';
import { readCodeFile } from './code-inventory.mjs';
import { atomicWriteJson } from './security.mjs';

const metadataFile = 'config/config.generated.local.json';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
async function digestInputs(root, builtInRules, documents) {
  const files = ['config/defaults.json', 'setup/answers.json', 'config/config.local.json',
    ...(builtInRules ? ['config/site-rules.public.json'] : [])];
  const inputs = [];
  for (const file of files) {
    if (documents) {
      inputs.push([file, hash(JSON.stringify(documents[file]))]);
      continue;
    }
    const bytes = await readCodeFile(root, file).catch(error => {
      if (error.code === 'ENOENT' && file === 'config/config.local.json') return null;
      throw error;
    });
    inputs.push([file, hash(JSON.stringify(bytes === null ? {} : JSON.parse(bytes.toString('utf8'))))]);
  }
  return hash(JSON.stringify(inputs));
}

// Written only by successful generation. Never adopt whatever happens to be on
// disk during a health check, since that could conceal an existing mismatch.
export async function recordConfigGeneration(root, {
  answersPath = path.join(root, 'setup/answers.json'), builtInRules = true, documents,
} = {}) {
  const inputsTracked = path.resolve(answersPath) === path.resolve(root, 'setup/answers.json');
  const record = { schemaVersion: 1, generatedAt: new Date().toISOString(), inputsTracked, builtInRules,
    runtimeDigest: hash(await readCodeFile(root, 'config/config.json')),
    sourceDigest: inputsTracked ? await digestInputs(root, builtInRules, documents) : null };
  await atomicWriteJson(path.join(root, metadataFile), record);
}

export async function inspectConfigSourceState(root) {
  let metadataRead = false;
  try {
    const record = JSON.parse(await readCodeFile(root, metadataFile));
    metadataRead = true;
    if (record.schemaVersion !== 1 || typeof record.inputsTracked !== 'boolean'
      || typeof record.builtInRules !== 'boolean' || !Number.isFinite(Date.parse(record.generatedAt))
      || !/^[a-f0-9]{64}$/.test(record.runtimeDigest ?? '')
      || record.inputsTracked && !/^[a-f0-9]{64}$/.test(record.sourceDigest ?? '')) throw new Error('invalid_metadata');
    if (!record.inputsTracked) return { status: 'untracked', configSourceDrift: null };
    const [runtime, source] = await Promise.all([
      readCodeFile(root, 'config/config.json').then(hash), digestInputs(root, record.builtInRules),
    ]);
    const sourceChanged = source !== record.sourceDigest, runtimeChanged = runtime !== record.runtimeDigest;
    return { status: sourceChanged || runtimeChanged ? 'drift' : 'matching',
      configSourceDrift: sourceChanged || runtimeChanged, sourceChanged, runtimeChanged,
      ...(sourceChanged || runtimeChanged ? { guidance: 'review_sources_then_initialize' } : {}) };
  } catch (error) {
    return { status: error.code === 'ENOENT' && !metadataRead ? 'untracked' : 'unreadable', configSourceDrift: null };
  }
}
