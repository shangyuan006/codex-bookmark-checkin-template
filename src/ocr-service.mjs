import { createWorker } from 'tesseract.js';
import { inspectOcrModel } from './ocr-runtime.mjs';

let worker = null;
process.on('disconnect', () => process.exit(0));
process.on('message', async message => {
  const { id, method, args } = message ?? {};
  if (!Number.isInteger(id) || !Array.isArray(args)) return;
  try {
    let result;
    if (method === 'initialize' && !worker) {
      if (!(await inspectOcrModel(args[0])).ok) throw new Error('model');
      worker = await createWorker('eng', 1, { langPath: args[0], cachePath: args[0],
        cacheMethod: 'none', gzip: false, logger: () => {}, errorHandler: () => {} });
      result = true;
    } else if (method === 'setParameters' && worker) { await worker.setParameters(args[0]); result = true; }
    else if (method === 'recognize' && worker) {
      const response = await worker.recognize(...args);
      result = { data: { text: response.data.text, confidence: response.data.confidence, box: response.data.box } };
    } else throw new Error('method');
    process.send?.({ id, ok: true, result });
  } catch { process.send?.({ id, ok: false }); }
});
