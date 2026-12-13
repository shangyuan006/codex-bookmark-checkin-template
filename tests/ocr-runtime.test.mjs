import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { createOcrRuntime, inspectOcrModel, withOcrWorker, closeOcrRuntime, ocrFailureResult, OcrRuntimeError } from '../src/ocr-runtime.mjs';
import { runWithTargetTimeout, TargetTimeoutError } from '../src/browser.mjs';

function fakeRuntime(options={}) {
  const calls=[];let kills=0,spawns=0;
  const runtime=createOcrRuntime({inspect:async()=>({ok:true}),timeoutMs:1000,idleMs:1000,...options,spawn:()=>{
    spawns++;const child=new EventEmitter();child.kill=()=>{kills++;child.emit('exit',0);};
    child.send=(message,callback)=>{calls.push(message.method);callback?.();
      setTimeout(()=>child.emit('message',{id:message.id,ok:true,result:{data:{text:'ABC'}}}),10);};return child;
  }});
  return {runtime,calls,kills:()=>kills,spawns:()=>spawns};
}

test('a whole captcha deadline cancels repeated individually successful requests',async t=>{
  const f=fakeRuntime({taskTimeoutMs:80});t.after(()=>f.runtime.close());
  await assert.rejects(f.runtime.run(async w=>{for(let i=0;i<100;i++)await w.recognize(Buffer.from('a'));}),{code:'ocr_task_timeout'});
  assert.equal(f.kills(),1);
  assert.ok(f.calls.length<100);
  await f.runtime.run(w=>w.recognize(Buffer.from('b')));assert.equal(f.spawns(),2);
});

test('target timeout cancels OCR, releases its queue and rejects late worker calls',async t=>{
  const f=fakeRuntime();t.after(()=>f.runtime.close());
  let oldWorker,closed=false;
  await assert.rejects(runWithTargetTimeout(()=>f.runtime.run(async w=>{
    oldWorker=w;for(let i=0;i<100;i++)await w.recognize(Buffer.from('a'));
  }),80,()=>{closed=true;}),TargetTimeoutError);
  assert.equal(closed,true);assert.equal(f.kills(),1);
  await f.runtime.run(w=>w.recognize(Buffer.from('b')));
  const count=f.calls.length;
  await assert.rejects(oldWorker.recognize(Buffer.from('late')),{code:'ocr_task_cancelled'});
  assert.equal(f.calls.length,count);assert.equal(f.spawns(),2);
});

test('cancelling a queued job does not kill the active worker or start the cancelled operation',async t=>{
  const f=fakeRuntime();t.after(()=>f.runtime.close());
  let release;const held=new Promise(resolve=>{release=resolve;});
  const first=f.runtime.run(async w=>{await held;return w.recognize(Buffer.from('a'));});
  const controller=new AbortController();
  const second=f.runtime.run(()=>assert.fail('cancelled queued job must not execute'),{signal:controller.signal});
  const assertion=assert.rejects(second,{code:'ocr_task_cancelled'});controller.abort();await assertion;
  assert.equal(f.kills(),0);release();await first;
  await f.runtime.run(w=>w.recognize(Buffer.from('b')));assert.equal(f.spawns(),1);
});

test('a deadline during initialization cannot spawn a late orphan worker',async t=>{
  let inspected;const pending=new Promise(resolve=>{inspected=resolve;});
  let spawned=false;
  const runtime=createOcrRuntime({taskTimeoutMs:30,inspect:()=>pending,spawn:()=>{spawned=true;throw new Error('must not spawn');}});
  t.after(()=>runtime.close());
  await assert.rejects(runtime.run(()=>{}),{code:'ocr_task_timeout'});
  inspected({ok:true});await new Promise(resolve=>setImmediate(resolve));assert.equal(spawned,false);
});

test('missing or modified models fail before launching OCR',async t=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'ocr-model-'));t.after(()=>fs.rm(directory,{recursive:true,force:true}));
  assert.equal((await inspectOcrModel(directory)).code,'ocr_model_missing');
  await fs.writeFile(path.join(directory,'eng.traineddata'),'broken');
  assert.equal((await inspectOcrModel(directory)).code,'ocr_model_invalid');
  const runtime=createOcrRuntime({directory,spawn:()=>assert.fail('must not start')});
  await assert.rejects(runtime.run(()=>{}),{code:'ocr_model_invalid'});
  assert.equal(ocrFailureResult(new OcrRuntimeError('ocr_model_invalid')).submissionAttempted,false);
});
test('worker is reused serially; timeout kills it and the next job starts cleanly',async t=>{
  let spawns=0,kills=0,hang=false;const calls=[];
  const runtime=createOcrRuntime({inspect:async()=>({ok:true}),timeoutMs:80,idleMs:100,spawn:()=>{
    spawns++;const child=new EventEmitter();child.kill=()=>{kills++;child.emit('exit',0)};
    child.send=(message,callback)=>{calls.push(message.method);callback?.();if(hang&&message.method==='recognize')return;
      setImmediate(()=>child.emit('message',{id:message.id,ok:true,result:message.method==='recognize'?{data:{text:'ABC'}}:true}));};return child;
  }});t.after(()=>runtime.close());
  await Promise.all([runtime.run(w=>w.recognize(Buffer.from('a'))),runtime.run(w=>w.recognize(Buffer.from('b')))]);
  assert.equal(spawns,1);assert.deepEqual(calls,['initialize','recognize','recognize']);
  hang=true;await assert.rejects(runtime.run(w=>w.recognize(Buffer.from('c'))),{code:'ocr_operation_timeout'});
  assert.equal(kills,1);hang=false;await runtime.run(w=>w.recognize(Buffer.from('d')));assert.equal(spawns,2);
});
test('real worker reads the local model without a download',async t=>{
  if (!(await inspectOcrModel()).ok) return t.skip('optional local model is absent');
  t.after(closeOcrRuntime);
  const png=await sharp({create:{width:160,height:60,channels:3,background:'white'}}).png().toBuffer();
  const result=await withOcrWorker(w=>w.recognize(png));
  assert.equal(typeof result.data.text,'string');
});

test('worker launch and IPC failures return fixed environment diagnostics',async t=>{
  for(const mode of ['launch','ipc']){
    const runtime=createOcrRuntime({inspect:async()=>({ok:true}),spawn:()=>{
      if(mode==='launch')throw new Error('PRIVATE_SYSTEM_DETAIL');
      const child=new EventEmitter();child.kill=()=>{};child.send=()=>{throw new Error('PRIVATE_SYSTEM_DETAIL')};return child;
    }});t.after(()=>runtime.close());
    await assert.rejects(runtime.run(()=>assert.fail('operation must not start')),error=>{
      assert.equal(error.code,'ocr_worker_failed');assert.doesNotMatch(error.message,/PRIVATE/);return true;
    });
  }
});

test('business recognition failure keeps a healthy worker; idle expiry and close release it', async t => {
  const f = fakeRuntime({ idleMs: 80 }); t.after(() => f.runtime.close());
  await assert.rejects(f.runtime.run(async w => { await w.recognize(Buffer.from('a')); throw new Error('no_match'); }), /no_match/);
  await f.runtime.run(w => w.recognize(Buffer.from('b')));
  assert.equal(f.spawns(), 1); assert.equal(f.kills(), 0);
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(f.kills(), 1);
  await f.runtime.run(w => w.recognize(Buffer.from('c')));
  f.runtime.close(); assert.equal(f.kills(), 2);
});

test('model cache rejects corruption even with identical size and restored modification time', async t => {
  if (!(await inspectOcrModel()).ok) return t.skip('optional local model is absent');
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ocr-cache-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'eng.traineddata');
  await fs.copyFile(path.resolve('eng.traineddata'), file);
  assert.equal((await inspectOcrModel(directory)).ok, true);
  assert.equal((await inspectOcrModel(directory)).ok, true);
  const stat = await fs.stat(file), handle = await fs.open(file, 'r+');
  try { await handle.write(Buffer.from([0, 0, 0, 0]), 0, 4, 0); } finally { await handle.close(); }
  await fs.utimes(file, stat.atime, stat.mtime);
  assert.equal((await inspectOcrModel(directory)).code, 'ocr_model_invalid');
});
