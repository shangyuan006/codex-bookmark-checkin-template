import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { AsyncLocalStorage } from 'node:async_hooks';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const model = JSON.parse(await fs.readFile(new URL('../shared/ocr-model.json', import.meta.url), 'utf8'));
const cancellationScope = new AsyncLocalStorage();
const modelCache = new Map();
const fileIdentity = stat => ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs', 'birthtimeNs'].map(key => String(stat[key])).join(':');
export function withOcrCancellation(signal, operation) {
  const parent = cancellationScope.getStore();
  return cancellationScope.run(parent ? AbortSignal.any([parent, signal]) : signal, operation);
}
export class OcrRuntimeError extends Error {
  constructor(code) { super(code); this.code = code; }
}
export async function inspectOcrModel(directory = root) {
  try {
    const file = path.resolve(directory, model.file), stat = await fs.lstat(file, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== BigInt(model.bytes)) return { ok: false, code: 'ocr_model_invalid' };
    const identity = fileIdentity(stat);
    if (modelCache.get(file) === identity) return { ok: true, code: 'ocr_model_ready' };
    const handle = await fs.open(file, 'r');
    try {
      if (fileIdentity(await handle.stat({ bigint: true })) !== identity) return { ok: false, code: 'ocr_model_invalid' };
      const hash = createHash('sha256').update(await handle.readFile()).digest('hex');
      if (hash !== model.sha256 || fileIdentity(await handle.stat({ bigint: true })) !== identity
        || fileIdentity(await fs.lstat(file, { bigint: true })) !== identity) return { ok: false, code: 'ocr_model_invalid' };
      // ctime and inode also invalidate same-size replacements with restored mtime.
      if (modelCache.size >= 16) modelCache.delete(modelCache.keys().next().value);
      modelCache.set(file, identity);
      return { ok: true, code: 'ocr_model_ready' };
    } finally { await handle.close(); }
  } catch (error) { return { ok: false, code: error.code === 'ENOENT' ? 'ocr_model_missing' : 'ocr_model_unreadable' }; }
}

// One isolated process owns the WASM worker, including initialization. Killing
// that process on a deadline also releases workers whose initialization hung.
export function createOcrRuntime({ directory = root, timeoutMs = 15000, taskTimeoutMs = 120000, idleMs = 30000,
  inspect = inspectOcrModel, spawn = () => fork(new URL('./ocr-service.mjs', import.meta.url), [], {
    cwd: root, windowsHide: true, serialization: 'advanced', stdio: ['ignore','ignore','ignore','ipc'],
  }) } = {}) {
  let child = null, timer = null, sequence = 0, queue = Promise.resolve(), activeJob = null;
  const jobs = new Set();
  const pending = new Map();
  function dispose(code = 'ocr_worker_stopped') {
    clearTimeout(timer); timer = null;
    const old = child; child = null;
    for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(new OcrRuntimeError(code)); }
    pending.clear(); try { old?.kill(); } catch { /* already exited */ }
  }
  function assertActive(job) {
    if (job.error) throw job.error;
    if (activeJob !== job) throw new OcrRuntimeError('ocr_task_cancelled');
  }
  function request(job, method, args = []) {
    try { assertActive(job); } catch (error) { return Promise.reject(error); }
    const active = child, id = ++sequence;
    return new Promise((resolve, reject) => {
      const deadline = setTimeout(() => dispose('ocr_operation_timeout'), timeoutMs);
      pending.set(id, { resolve, reject, timer: deadline });
      try { active.send({ id, method, args }, error => { if (error && child === active) dispose('ocr_worker_failed'); }); }
      catch { dispose('ocr_worker_failed'); }
    });
  }
  async function start(job) {
    assertActive(job);
    if (child) { child.ref?.(); child.channel?.ref?.(); return; }
    const status = await inspect(directory);
    assertActive(job);
    if (!status.ok) throw new OcrRuntimeError(status.code);
    let active;
    try { active = spawn(); } catch { throw new OcrRuntimeError('ocr_worker_failed'); }
    child = active;
    active.on('message', message => {
      if (child !== active || !Number.isInteger(message?.id)) return;
      const entry = pending.get(message.id); if (!entry) return;
      pending.delete(message.id); clearTimeout(entry.timer);
      if (message.ok === true) entry.resolve(message.result);
      else entry.reject(new OcrRuntimeError('ocr_worker_failed'));
    });
    active.once('error', () => { if (child === active) dispose('ocr_worker_failed'); });
    active.once('exit', () => { if (child === active) dispose('ocr_worker_failed'); });
    await request(job, 'initialize', [directory]);
  }
  return {
    run(operation, { signal = cancellationScope.getStore() } = {}) {
      const job = { error: null, cancel: null };
      let rejectCancellation;
      const cancelled = new Promise((_, reject) => { rejectCancellation = reject; });
      job.cancel = code => {
        if (job.error) return;
        job.error = new OcrRuntimeError(code);
        if (activeJob === job) dispose(code);
        rejectCancellation(job.error);
      };
      jobs.add(job);
      const deadline = setTimeout(() => job.cancel('ocr_task_timeout'), taskTimeoutMs);
      const abort = () => job.cancel('ocr_task_cancelled');
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
      const task = queue.then(async () => {
        if (job.error) throw job.error;
        activeJob = job;
        clearTimeout(timer);
        try {
          // Recognition calls are serialized for the whole captcha, so changing
          // PSM or whitelist in another caller cannot corrupt an in-flight job.
          return await Promise.race([cancelled, (async () => {
            await start(job);
            assertActive(job);
            return operation({ setParameters: parameters => request(job, 'setParameters', [parameters]),
              recognize: (image, options, output) => request(job, 'recognize', [Buffer.from(image), options, output]) });
          })()]);
        } catch (error) {
          job.error ??= error;
          if (error instanceof OcrRuntimeError || pending.size) dispose();
          throw error;
        }
        finally {
          activeJob = null;
          if (child) {
            timer = setTimeout(() => dispose(), idleMs); timer.unref?.();
            child.unref?.(); child.channel?.unref?.();
          }
        }
      });
      queue = task.catch(() => {});
      return Promise.race([task, cancelled]).finally(() => {
        clearTimeout(deadline); signal?.removeEventListener('abort', abort); jobs.delete(job);
      });
    },
    close: () => { for (const job of jobs) job.cancel('ocr_worker_stopped'); dispose(); },
  };
}
const runtime = createOcrRuntime();
export const withOcrWorker = operation => runtime.run(operation);
export const closeOcrRuntime = () => runtime.close();
export function ocrFailureResult(error) {
  if (!(error instanceof OcrRuntimeError)) return null;
  return { status: 'needs_attention', failureCode: error.code, retryable: false, submissionAttempted: false,
    reason: error.code.startsWith('ocr_model_') ? '本机 OCR 语言模型缺失、损坏或不可读，尚未提交签到'
      : '本机 OCR 识别未能完成，尚未提交签到' };
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const index = process.argv.indexOf('--root');
  const result = await inspectOcrModel(index < 0 ? root : path.resolve(process.argv[index+1]));
  console.log(JSON.stringify(result)); if (!result.ok) process.exitCode = 1;
}
