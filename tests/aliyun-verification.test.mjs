import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {chromium} from 'playwright-core';
import {getSamePageManualRule, readSamePageReadiness, samePageMaySubmit} from '../src/same-page-checkin.mjs';
import {continueNativeSamePage} from '../src/same-page-sequential.mjs';
import {watchVerificationDiagnostics} from '../src/verification-diagnostics.mjs';
import {sanitizeSubmissionDiagnostics} from '../src/sequential-click-diagnostics.mjs';
import {readSubmissionJournal} from '../src/submission-guard.mjs';

const origin='https://verify.example', target={origin,allowedOrigins:[origin]};
const rule={browserMode:'native',expectedPath:'/calendar',sequentialActionType:'daily_checkin',
  widgetSelector:'.site-cap, #aliyunCaptcha-window-embed',responseSelector:'input[name=cf-turnstile-response]',
  verificationProvider:'aliyun',nativeClickChallenge:true,startActionBeforeChallenge:true,siteReplaysAfterChallenge:true};
async function fixture(t){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'aliyun-verification-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true,maxRetries:8,retryDelay:100}));
  const config={submissionJournalPath:path.join(root,'journal.json'),samePageManualCheckinRules:{[origin]:rule},
    sequentialActionRules:{[origin]:{steps:[{url:origin+'/calendar',actionType:'daily_checkin',dailyCheckin:true,
      actionTexts:['Check in'],actionTags:['BUTTON'],acceptGenericCheckinState:false}]}}};
  const page=new EventEmitter();page.url=()=>origin+'/calendar';page.isClosed=()=>false;
  page.route=async()=>{};page.unroute=async()=>{};page.goto=page.reload=()=>assert.fail('retained page must not navigate');
  return {config,page};
}

test('same-page verification provider is explicit and validated',()=>{
  assert.equal(getSamePageManualRule(target,{samePageManualCheckinRules:{[origin]:rule}}).verificationProvider,'aliyun');
  assert.throws(()=>getSamePageManualRule(target,{samePageManualCheckinRules:{[origin]:{...rule,verificationProvider:'arbitrary'}}}));
});

test('Aliyun slider never reaches the Cloudflare helper even under a stale click rule',async t=>{
  const {config,page}=await fixture(t);let clock=0;
  const result=await continueNativeSamePage(page,target,config,{
    now:()=>clock,delay:async ms=>{clock+=ms},waitMs:1000,dismiss:async()=>{},
    readEvidence:async()=>({done:false,state:{status:'interactive_challenge',unresolvedChallenge:true}}),
    readReady:async()=>({buttonReady:false,widgetPresent:true,responseReady:false,pageStatus:'verification_required'}),
    advanceChallenge:()=>assert.fail('Cloudflare helper must not receive an Aliyun slider'),
    clickAction:()=>assert.fail('do not submit while verification is active'),
  });
  assert.equal(result.failureCode,'same_page_aliyun_verification_required');
  assert.equal(result.submissionDiagnostics.verification.provider,'aliyun');
  assert.equal(result.submissionDiagnostics.verification.manualRequired,true);
  assert.equal(result.submissionDiagnostics.verification.probeCount,0);
  assert.equal(result.submissionAttempted,false);
});

test('Aliyun callback completion is observed on the original page without a second submission',async t=>{
  const {config,page}=await fixture(t);let clock=0,clicks=0,completed=false;
  const result=await continueNativeSamePage(page,target,config,{
    now:()=>clock,delay:async ms=>{clock+=ms;if(clicks&&clock>=500)completed=true},waitMs:2000,dismiss:async()=>{},
    readEvidence:async()=>completed?{done:true,status:'signed'}:{done:false,state:{status:'ready'}},
    readReady:async()=>({buttonReady:!clicks,widgetPresent:clicks>0,responseReady:false}),
    advanceChallenge:()=>assert.fail('manual slider completion must not invoke Cloudflare'),
    clickAction:async(p,s,a,reserve)=>{await reserve();clicks++;return{clicked:true}},
  });
  assert.equal(clicks,1);assert.equal(result.status,'signed');
  assert.deepEqual((await readSubmissionJournal(config.submissionJournalPath)).entries.map(e=>e.state),['confirmed']);
});

test('Aliyun diagnostics count only matching failures and persist no SDK configuration',()=>{
  const page=new EventEmitter(),watcher=watchVerificationDiagnostics(page,{provider:'aliyun'});
  page.emit('requestfailed',{url:()=> 'https://captcha-open.aliyuncs.com/?token=PRIVATE'});
  page.emit('requestfailed',{url:()=> 'https://challenges.cloudflare.com/?token=PRIVATE'});
  page.emit('requestfailed',{url:()=> 'https://unrelated.example.aliyuncs.com/'});
  page.emit('console',{text:()=> '[Cloudflare Turnstile] 600010 PRIVATE'});
  watcher.observeReadiness({widgetPresent:true});
  const saved=sanitizeSubmissionDiagnostics({verification:{...watcher.diagnostics(),sceneId:'PRIVATE',token:'PRIVATE'}});
  assert.equal(saved.verification.provider,'aliyun');assert.equal(saved.verification.manualRequired,true);
  assert.equal(saved.verification.challengeRequestFailedCount,1);assert.deepEqual(saved.verification.publicErrorCodes,[]);
  assert.doesNotMatch(JSON.stringify(saved),/PRIVATE|https|sceneId|token/);
  watcher.observeReadiness({widgetPresent:false});assert.equal(watcher.diagnostics().manualRequired,false);
  watcher.stop();assert.equal(page.listenerCount('requestfailed'),0);
});

test('Aliyun SDK alone is not an active verification; the visible embedded panel is',{
  skip:process.env.CHECKIN_BROWSER_FIXTURES!=='1',timeout:30000,
},async t=>{
  const browser=await chromium.launch({channel:'msedge',headless:true});t.after(()=>browser.close());
  const page=await browser.newPage();await page.route('**/*',r=>r.fulfill({contentType:'text/html',body:
    '<button>Check in</button><script>window.initAliyunCaptcha=()=>{};</script><div id="aliyunCaptcha-window-embed" style="display:none">Slider</div>'}));
  await page.goto(origin+'/calendar');
  const activeRule={...rule,actionName:'Check in'};
  let ready=await readSamePageReadiness(page,target,activeRule);
  assert.equal(ready.widgetPresent,false);assert.equal(ready.verificationProvider,'aliyun');
  await page.locator('#aliyunCaptcha-window-embed').evaluate(e=>e.style.display='block');
  ready=await readSamePageReadiness(page,target,activeRule);
  assert.equal(ready.widgetPresent,true);assert.equal(ready.responseReady,false);
});

test('Aliyun diagnostic stages retain only known labels and relative times',()=>{
  const page=new EventEmitter();let clock=100;
  const watcher=watchVerificationDiagnostics(page,{provider:'aliyun',now:()=>clock});
  for(const stage of ['absent','awaiting_trigger','awaiting_drag','checking','rejected','passed']){
    clock+=100;watcher.observeReadiness({widgetPresent:stage!=='absent',verificationStage:stage});
  }
  watcher.observeReadiness({widgetPresent:true,verificationStage:'PRIVATE_TEXT'});
  const saved=sanitizeSubmissionDiagnostics({verification:{...watcher.diagnostics(),text:'PRIVATE_TEXT'}});
  assert.equal(saved.verification.widgetStage,'passed');
  assert.deepEqual(saved.verification.events.filter(e=>e.kind!=='widget_visible').map(e=>e.kind),
    ['widget_absent','widget_awaiting_trigger','widget_awaiting_drag','widget_checking','widget_rejected','widget_passed']);
  assert.doesNotMatch(JSON.stringify(saved),/PRIVATE_TEXT|text/);watcher.stop();
});

test('Aliyun widget text is classified without exposing text or granting submission',{
  skip:process.env.CHECKIN_BROWSER_FIXTURES!=='1',timeout:30000,
},async t=>{
  const browser=await chromium.launch({channel:'msedge',headless:true});t.after(()=>browser.close());
  const page=await browser.newPage();await page.route('**/*',r=>r.fulfill({contentType:'text/html',body:
    '<p>验证成功 PRIVATE_ACCOUNT</p><button>Check in</button><div id="aliyunCaptcha-window-embed"></div>'}));
  await page.goto(origin+'/calendar');
  const activeRule={...rule,actionName:'Check in'};
  const panel=page.locator('#aliyunCaptcha-window-embed');
  for(const [label,expected] of [['点击开始验证','awaiting_trigger'],['拖动图块到对应位置','awaiting_drag'],
    ['正在验证','checking'],['验证失败 请重试','rejected'],['验证通过','passed'],['PRIVATE_SESSION','visible_unknown']]){
    await panel.evaluate((e,value)=>{e.textContent=value},label);
    const ready=await readSamePageReadiness(page,target,activeRule);
    assert.equal(ready.verificationStage,expected);
    assert.equal(ready.responseReady,false);assert.equal(samePageMaySubmit(ready,activeRule),false);
    assert.doesNotMatch(JSON.stringify(ready),/PRIVATE_ACCOUNT|PRIVATE_SESSION|拖动图块/);
  }
  await panel.evaluate(e=>e.style.display='none');
  assert.equal((await readSamePageReadiness(page,target,activeRule)).verificationStage,'absent');
});
