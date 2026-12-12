// Optional smoke test of a trusted artifact. Use a fresh browser, never a user's session.
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {check} from './source.mjs';

function chromium(profile) {
  const commands=process.env.CHROMIUM_PATH?[process.env.CHROMIUM_PATH]:
    ['chromium','google-chrome','chromium-browser','/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'];
  const command=commands.find(c=>path.isAbsolute(c)?fs.existsSync(c):
    process.env.PATH.split(path.delimiter).some(dir=>fs.existsSync(path.join(dir,c))));
  check(command,'Chrome or Chromium not found',{code:'NO_BROWSER',hint:'Set CHROMIUM_PATH to an installed executable or verify manually.'});
  return spawn(command,['--headless','--no-first-run','--no-default-browser-check','--disable-background-networking',
    '--user-data-dir='+profile,'--remote-debugging-pipe','about:blank'],{stdio:['ignore','ignore','ignore','pipe','pipe']});
}

// Evaluate on each side of script initialization. Report differences, not verdicts on content.
function widgetState() {
  return [...document.querySelectorAll('.widget')].map(root=>({
    id:root.id,
    enabled:root.querySelectorAll('input:enabled,select:enabled,textarea:enabled').length,
    output:[...root.querySelectorAll('output,.result,[aria-live]')].map(el=>el.textContent.replace(/\s+/g,' ').trim())
  }));
}

// One sequential client over Chromium's private pipe. No listening port or server.
async function probe(child,url) {
  let seq=0, pending, failure, buffer='';
  const errors=new Set();
  function stop(err) {
    failure=err;
    pending?.reject(err);
  }
  child.once('error',stop);
  child.once('exit',()=>stop(new Error('Chromium exited before completing smoke checks')));
  const input=child.stdio[3], output=child.stdio[4];
  input.on('error',stop);
  output.on('error',stop);
  output.setEncoding('utf8');
  output.on('data',data=>{
    const messages=(buffer+data).split('\0');
    buffer=messages.pop();
    for (const raw of messages) {
      const message=JSON.parse(raw);
      if (message.method==='Runtime.exceptionThrown') errors.add('Uncaught browser exception');
      if (message.method==='Network.requestWillBeSent' && /^https?:/.test(message.params.request.url)) errors.add('External request');
      if (pending && message.id===seq) {
        if (message.error) pending.reject(new Error(message.error.message));
        else pending.resolve(message.result);
        pending=null;
      }
    }
  });
  let sessionId;
  function call(method,params={}) {
    if (failure) throw failure;
    return new Promise((resolve,reject)=>{
      pending={resolve,reject};
      input.write(JSON.stringify({id:++seq,method,params,sessionId})+'\0');
    });
  }
  async function evaluate(expression) {
    const {result,exceptionDetails}=await call('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
    check(!exceptionDetails,'Browser probe failed: '+(exceptionDetails?.exception?.description??'unexpected markup'));
    return result.value;
  }
  const {targetId}=await call('Target.createTarget',{url:'about:blank'});
  ({sessionId}=await call('Target.attachToTarget',{targetId,flatten:true}));
  await call('Runtime.enable');
  await call('Network.enable');
  await call('Network.emulateNetworkConditions',{offline:true,latency:0,downloadThroughput:0,uploadThroughput:0});
  const sizes=[[320,568],[390,844],[1024,600],[1440,900],[1280,300],[1280,1400]];
  const resize=([width,height])=>call('Emulation.setDeviceMetricsOverride',{width,height,mobile:false,deviceScaleFactor:1});
  async function visit(dest) {
    const {errorText}=await call('Page.navigate',{url:dest});
    check(!errorText,'Cannot open local file: '+errorText);
    for(let i=0;i<100;i++) {
      await new Promise(r=>setTimeout(r,25));
      if (await evaluate('location.href==='+JSON.stringify(dest)+' && document.readyState==="complete"')) return;
    }
    throw new Error('Artifact did not finish loading');
  }
  await resize(sizes[0]);
  await call('Emulation.setScriptExecutionDisabled',{value:true});
  await visit(url+'?static');
  const staticView=await evaluate(`[...document.querySelectorAll('main > section,.term-entry,.widget')].every(e=>e.getClientRects().length>0)
    && document.documentElement.scrollWidth<=innerWidth && !!document.querySelector('main')?.innerText.trim()`);
  check(staticView,'Static reading failed at 320px');
  const widgets='('+widgetState.toString()+')()';
  const fallback=await evaluate(widgets);
  await call('Emulation.setScriptExecutionDisabled',{value:false});
  await visit(url);
  const active=await evaluate(widgets);
  const notices=[];
  for (const entry of fallback) {
    const current=active.find(item=>item.id===entry.id);
    if (JSON.stringify(entry.output)!==JSON.stringify(current?.output)) {
      notices.push(entry.id+': Compare static and initial live results; their text differs.');
    }
  }
  for (const size of sizes) {
    await resize(size);
    const ok=await evaluate(`new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>
      resolve(document.documentElement.scrollWidth<=innerWidth))))`);
    check(ok,'Page overflows at '+size.join('×'));
  }
  const kind=await evaluate(`(()=>{
    const one=s=>document.querySelector(s);
    if (!one('html.js')) throw Error('Runtime did not start');
    if (one('main.focus')) return 'model';
    one('[data-mode=slides]').click();
    if (document.querySelectorAll('main > section:not([hidden])').length!==1) throw Error('Slides failed');
    one('[data-mode=linear]').click();
    if (one('main > section[hidden]')) throw Error('Linear mode failed');
    for (const link of document.querySelectorAll('main a.term-link[id]')) {
      const entry=document.getElementById(link.hash.slice(1));
      if (!entry || ![...entry.querySelectorAll('.term-backrefs a')].some(a=>a.hash==='#'+link.id)) throw Error('Broken backlink');
    }
    return 'atlas';
  })()`);
  check(!errors.size,[...errors].join('; '));
  return {kind,sizes,staticView,widgets:active.map(({id,enabled})=>({id,enabled})),notices};
}

export async function smoke(file) {
  const real=fs.realpathSync(file);
  check(/\.html?$/i.test(real) && fs.statSync(real).isFile(),'Expected a trusted local HTML file');
  const profile=fs.mkdtempSync(path.join(tmpdir(),'atlas-browser-'));
  try {
    const child=chromium(profile);
    const closed=new Promise(resolve=>child.once('close',resolve));
    const deadline=setTimeout(()=>child.kill('SIGKILL'),20000);
    try { return await probe(child,pathToFileURL(real).href); }
    finally {
      child.kill();
      await closed;
      clearTimeout(deadline);
    }
  } finally { fs.rmSync(profile,{recursive:true,force:true,maxRetries:3}); }
}
