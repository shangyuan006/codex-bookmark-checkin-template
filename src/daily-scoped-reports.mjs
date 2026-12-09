import fs from 'node:fs/promises';
import path from 'node:path';

// Read only final, fully processed scoped reports. These can add completion
// evidence, but cannot replace the full daily report's final/scope flags.
export async function readDailyScopedReports(root, day, now, expectedOrigins, planFingerprint) {
  const logs = path.join(root, 'logs'), reports = [], errors = [];
  const entries = await fs.readdir(logs, { withFileTypes: true }).catch(error => {
    if (error.code !== 'ENOENT') errors.push('scoped_reports');
    return [];
  });
  const logsStat = await fs.lstat(logs).catch(() => null);
  if (logsStat?.isSymbolicLink()) return { reports, errors: ['scoped_reports'] };
  const expected = new Set(expectedOrigins);
  for (const entry of entries) {
    if (!entry.name.startsWith(`${day}-`) || !/^\d{8}-[a-zA-Z0-9_-]{1,100}$/.test(entry.name)) continue;
    try {
      const directory = path.join(logs, entry.name), file = path.join(directory, 'result.json');
      const dirStat = await fs.lstat(directory), stat = await fs.lstat(file);
      if (!entry.isDirectory() || dirStat.isSymbolicLink() || !stat.isFile() || stat.isSymbolicLink()
        || stat.size > 8 * 1024 * 1024) throw new Error('Invalid report file');
      const report = JSON.parse(await fs.readFile(file, 'utf8'));
      if (report.scopeComplete !== false) continue;
      const finished = Date.parse(report.finishedAt ?? ''), started = Date.parse(report.startedAt ?? '');
      const results = report.results, origins = results?.map?.(result => result?.origin);
      const selected = report.selectedOrigins;
      const evidenceBeforeFinish = value => !value || typeof value !== 'object' ||
        (!value.evidence || Number.isFinite(Date.parse(value.evidence.confirmedAt)) && Date.parse(value.evidence.confirmedAt) <= finished)
        && ['actionResults', 'accountResults'].every(key => value[key] == null
          || Array.isArray(value[key]) && value[key].every(evidenceBeforeFinish));
      if (report.runId !== entry.name || report.runState !== 'final' || report.isComplete !== true
        || !Number.isFinite(started) || !Number.isFinite(finished) || started > finished || finished > now.getTime()
        || new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date(finished)).replaceAll('-', '') !== day
        || !Array.isArray(results) || !results.length || results.length > expected.size
        || !Array.isArray(selected) || selected.length !== results.length || new Set(selected).size !== selected.length
        || origins.some(origin => !expected.has(origin) || !selected.includes(origin))
        || new Set(origins).size !== origins.length
        || !results.every(evidenceBeforeFinish)
        || ['plannedTotal', 'processedTotal', 'selectedTotal', 'selectedProcessedTotal'].some(key => report[key] !== results.length)
        || report.planFingerprint && planFingerprint && report.planFingerprint !== planFingerprint) {
        throw new Error('Invalid scoped report');
      }
      reports.push(report);
    } catch (error) { if (error.code !== 'ENOENT') errors.push('scoped_report'); }
  }
  reports.sort((a, b) => Date.parse(a.finishedAt) - Date.parse(b.finishedAt) || a.runId.localeCompare(b.runId));
  return { reports, errors: [...new Set(errors)] };
}
