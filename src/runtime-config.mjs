import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateRuntimeRules } from './runtime-rule-validation.mjs';
import { inspectConfigSourceState } from './config-source-state.mjs';
import { readCodeFile } from './code-inventory.mjs';

const schema = JSON.parse(await fs.readFile(new URL('../shared/config-schema.json', import.meta.url), 'utf8'));
export const resolveProjectRoot = () => path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const safeKey = key => /^[a-zA-Z_][a-zA-Z0-9_]{0,79}$/.test(key) ? key : '[field]';
export function validateRuntimeConfig(config, { strictUnknown = false, partial = false } = {}) {
  const issues = [];
  const add = (field, code, warning = false) => issues.push({ field, code, severity: warning ? 'warning' : 'error' });
  const inspect = (value, rule, field) => {
    if (rule.$ref) rule = schema.$defs[rule.$ref.replace('#/$defs/', '')];
    const kinds = [].concat(rule.type ?? []);
    const matches = type => type === 'null' ? value === null : type === 'array' ? Array.isArray(value)
      : type === 'object' ? object(value) : type === 'integer' ? Number.isSafeInteger(value) : typeof value === type;
    if (kinds.length && !kinds.some(matches)) { add(field,'invalid_type'); return; }
    if (rule.enum && !rule.enum.includes(value)) add(field,'invalid_choice');
    if (typeof value === 'number' && (value < (rule.minimum ?? -Infinity) || value > (rule.maximum ?? Infinity))) add(field,'out_of_range');
    if (typeof value === 'string' && (value.length < (rule.minLength ?? 0)
      || value.length > (rule.maxLength ?? Infinity) || /\0/.test(value))) add(field,'invalid_string');
    if (typeof value === 'string' && rule.pattern && !new RegExp(rule.pattern, 'u').test(value)) add(field,'invalid_format');
    if (rule.format === 'time' && !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) add(field,'invalid_time');
    if (rule.format === 'url' || rule.format === 'origin') {
      try { const u = new URL(value); if (!['http:','https:'].includes(u.protocol) || u.username || u.password
        || rule.format === 'origin' && u.origin !== value) throw new Error(); }
      catch { add(field,'invalid_url'); }
    }
    if (Array.isArray(value)) {
      if (value.length < (rule.minItems ?? 0)) add(field,'too_few_items');
      if (value.length > (rule.maxItems ?? Infinity)) add(field,'too_many_items');
      if (rule.items) for (const item of value) inspect(item,rule.items,field+'[]');
    }
    if (object(value)) {
      for (const [key, item] of Object.entries(value)) {
        if (rule.propertyNames) inspect(key,rule.propertyNames,field+'.[origin]');
        const child = rule.properties?.[key];
        if (child) inspect(item,child,field ? field+'.'+safeKey(key) : safeKey(key));
        else if (object(rule.additionalProperties)) inspect(item,rule.additionalProperties,field+'.[origin]');
        else if (rule.additionalProperties === false) add(field ? field+'.'+safeKey(key) : safeKey(key),
          'unknown_field', !strictUnknown && !field.includes('.[origin]'));
      }
    }
  };
  const checkKeys = value => {
    if (!value || typeof value !== 'object') return;
    for (const [key,item] of Object.entries(value)) {
      if (['__proto__','constructor','prototype'].includes(key)) add('[field]','unsafe_key');
      checkKeys(item);
    }
  };
  inspect(config,schema,''); checkKeys(config);
  if (object(config) && !partial) validateRuntimeRules(config, add);
  return { ok: !issues.some(issue => issue.severity === 'error'), issues };
}

export async function validateRuntimePaths(config, root = resolveProjectRoot()) {
  const profiles = [config.automationUserDataDir, ...(config.agentrouterAccounts ?? []).map(a=>a.automationUserDataDir),
    ...(config.nativeChallengePreflight ?? []).map(a=>a?.automationUserDataDir),
    ...(config.nativeWafPreflightUrls ?? []).map(a=>a?.automationUserDataDir)].filter(Boolean);
  const base = path.resolve(root,'data'), prefix = base + path.sep;
  for (const candidate of profiles) {
    if (typeof candidate !== 'string') throw new Error('runtime_config_invalid_profile');
    const full = path.resolve(root,candidate);
    const normalize = value => process.platform === 'win32' ? value.toLowerCase() : value;
    if (!normalize(full).startsWith(normalize(prefix))) throw new Error('runtime_config_profile_outside_data');
    let current = full;
    while (true) {
      const stat = await fs.lstat(current).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
      if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) throw new Error('runtime_config_profile_link_or_file');
      const parent = path.dirname(current); if (parent === current) break; current = parent;
    }
  }
}
export function normalizeRuntimeProfilePaths(config, root = resolveProjectRoot()) {
  const normalize = entry => entry && typeof entry === 'object' && entry.automationUserDataDir
    ? { ...entry, automationUserDataDir: path.resolve(root, entry.automationUserDataDir) } : entry;
  const result = { ...normalize(config) };
  for (const key of ['agentrouterAccounts', 'nativeChallengePreflight', 'nativeWafPreflightUrls']) {
    if (Array.isArray(config[key])) result[key] = config[key].map(normalize);
  }
  return result;
}
export function assertRuntimeConfig(config, options) {
  const result = validateRuntimeConfig(config, options);
  if (!result.ok) throw new Error('runtime_config_invalid: '+result.issues.filter(i=>i.severity==='error').map(i=>i.field+':'+i.code).join(', '));
  return result;
}
function freeze(value) {
  if (value && typeof value === 'object') { for (const item of Object.values(value)) freeze(item); Object.freeze(value); }
  return value;
}
export async function loadRuntimeConfig(root = resolveProjectRoot(), { optional = false, strictUnknown = false } = {}) {
  const config = await readCodeFile(root, 'config/config.json').then(bytes => JSON.parse(bytes.toString('utf8'))).catch(error=>{
    if (optional && error.code === 'ENOENT') return {}; throw error;
  });
  const validation = assertRuntimeConfig(config,{strictUnknown});
  await validateRuntimePaths(config,root);
  if (validation.issues.length) process.stderr.write('配置警告：'+validation.issues.map(i=>i.field+':'+i.code).join(', ')+'\n');
  return freeze({ ...normalizeRuntimeProfilePaths(config, root), submissionJournalPath:path.resolve(root,'data/submission-journal.json') });
}
export async function inspectRuntimeConfiguration(root = resolveProjectRoot(), { strictUnknown = false } = {}) {
  try {
    const config = JSON.parse(await readCodeFile(root, 'config/config.json'));
    const report = validateRuntimeConfig(config, { strictUnknown });
    try { if (report.ok) await validateRuntimePaths(config, root); }
    catch { report.ok = false; report.issues.push({ field: 'automationUserDataDir', code: 'invalid_private_path', severity: 'error' }); }
    return { ...report, configSourceState: await inspectConfigSourceState(root) };
  } catch { return { ok: false, issues: [{ field: 'configuration', code: 'config_unreadable', severity: 'error' }] }; }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const index = process.argv.indexOf('--root');
    const root = index < 0 ? resolveProjectRoot() : path.resolve(process.argv[index+1]);
    const report = await inspectRuntimeConfiguration(root, { strictUnknown: process.argv.includes('--strict') });
    console.log(JSON.stringify(report)); if (!report.ok) process.exitCode=1;
  } catch { console.log(JSON.stringify({ok:false,issues:[{field:'configuration',code:'config_unreadable',severity:'error'}]})); process.exitCode=1; }
}
