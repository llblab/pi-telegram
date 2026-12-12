// Optional. Use a local Playwright installation and, if needed, CHROMIUM_PATH.
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build, compile } from './build.mjs';
import { smoke } from './smoke.mjs';

const require=createRequire(import.meta.url);
const {chromium}=require('playwright');
const url=new URL('../example/index.html',import.meta.url).href;
const source=fileURLToPath(new URL('../example/',import.meta.url));
let browser;
before(async()=>{browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH || undefined});});
after(async()=>{await browser?.close();});
const wait=p=>p.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r()))));
async function open(t,width=1440,height=900,hash='',js=true,artifact=url) {
  const page=await browser.newPage({viewport:{width,height},javaScriptEnabled:js,reducedMotion:'reduce',offline:true});
  page.setDefaultTimeout(3000);
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.on('request',r=>{if(/^https?:/.test(r.url()))errors.push(r.url());});
  t.after(async()=>{await page.close();assert.deepEqual(errors,[]);});
  await page.goto(artifact+hash);
  if (js) await wait(page);
  return page;
}
const current=p=>p.locator('#sidebar a[aria-current]').getAttribute('href');
const scrollWidth=p=>p.evaluate(()=>document.documentElement.scrollWidth);
for (const [w,h] of [[1440,900],[1024,600],[390,844],[320,568],[1280,300],[1280,1400]]) {
  for (const lang of ['en','ru']) test(`${lang}: layout, navigation and legend at ${w}×${h}`,async t=>{
    const p=await open(t,w,h);
    assert.equal(await scrollWidth(p),w);
    if (lang==='ru') await p.locator('[data-language=ru]').click();
    assert.equal(await p.locator('html').getAttribute('lang'),lang);
    assert.equal(await p.locator('#format h2').innerText(),lang==='ru'?'Выбор формата':'Choosing a format');
    assert.equal(await scrollWidth(p),w);
    if(w<=850) {
      await p.locator('.menu-toggle').click();
      assert.equal(await p.locator('main').evaluate(el=>el.inert),true);
      assert.equal(await p.locator('.language-tools').evaluate(el=>el.inert),true);
      assert.equal(await p.locator('.menu-toggle').getAttribute('aria-expanded'),'true');
      await p.keyboard.press('Escape');
      assert.ok(await p.locator('.menu-toggle').evaluate(el=>el===document.activeElement));
      await p.locator('.menu-toggle').click();
    } else {
      const [x,y]=await p.evaluate(()=>[document.querySelector('.header').getBoundingClientRect().bottom,document.querySelector('#sidebar nav').getBoundingClientRect().top]);
      assert.ok(Math.abs(x-y)<1.1);
    }
    const last=p.locator('.legend-item').last();
    await last.scrollIntoViewIfNeeded();
    assert.ok(await last.evaluate(el=>el.getBoundingClientRect().bottom<=innerHeight+1));
    assert.equal(await p.evaluate(()=>scrollY),0);
    await last.click();
    assert.equal(await p.locator('#verify .is-emphasized').count(),2);
    if (w<=850) await p.locator('.menu-toggle').click();
    await p.locator('#sidebar [href="#blocks"]').click();
    await wait(p);
    assert.equal(await current(p),'#blocks');
    assert.equal(await p.locator('main').evaluate(el=>el.inert),false);
    assert.ok(await p.locator('#blocks').evaluate(el=>el.getBoundingClientRect().top>=document.querySelector('.header').getBoundingClientRect().bottom));
    assert.equal(await scrollWidth(p),w);
    await p.locator('[data-mode=slides]').click();
    await p.keyboard.press('ArrowRight');
    await wait(p);
    assert.equal(await current(p),'#build');
    assert.equal(await p.locator('main > section:visible').count(),1);
    await p.keyboard.press('ArrowLeft');
    await wait(p);
    assert.equal(await current(p),'#blocks');
  });
}
test('route choices, depth and widget state survive changes of mode',async t=>{
  const p=await open(t);
  const titles=new Set();
  for (const kind of ['explain','model','atlas','markdown']) {
    await p.locator(`#widget-route [value="${kind}"]`).check();
    for (const depth of [true,false]) {
      await p.locator('#route-depth').setChecked(depth);
      titles.add(await p.locator('#widget-route h3').innerText());
    }
  }
  assert.equal(titles.size,8);
  await p.locator('#sidebar a[href="#format"]').click();
  await p.locator('[data-mode=slides]').click();
  await p.locator('[data-next]').click();
  await wait(p);
  assert.equal(await current(p),'#reading');
  await p.locator('[data-prev]').click();
  await wait(p);
  assert.equal(await p.locator('#widget-route input[value=markdown]').isChecked(),true);
  assert.equal(await p.locator('#widget-route h3').innerText(),'Structured Markdown');
  await p.locator('[data-language=ru]').click();
  assert.equal(await p.locator('#widget-route h3').innerText(),'Структурированный Markdown');
  assert.equal(await p.locator('#route-markdown').isChecked(),true);
  await p.locator('#route-depth').check();
  await p.locator('[data-language=en]').click();
  assert.equal(await p.locator('#widget-route h3').innerText(),'Detailed Markdown');
});
test('all nine snippet variants round-trip through the real compiler',async t=>{
  const p=await open(t,390,844,'#blocks');
  const work=fs.mkdtempSync(path.join(os.tmpdir(),'atlas-copy-'));
  t.after(()=>fs.rmSync(work,{force:true,recursive:true}));
  fs.cpSync(source,work,{recursive:true});
  const index=path.join(work,'index.md');
  fs.writeFileSync(index,fs.readFileSync(index,'utf8').replace('- [Русский](sections/index.ru.md)',''));
  fs.appendFileSync(path.join(work,'sections/index.en.md'),'\n- [Cache](cache.en.md)\n');
  await p.locator('#example-heading').fill('Тип: "пример" #1 [ключ] & <результат>');
  for (const role of ['principle','action','test']) for (const tone of ['fill','soft','rail']) {
    await p.locator('#example-role').selectOption(role);
    await p.locator('#example-tone').selectOption(tone);
    const snippet=await p.locator('#widget-block pre code').textContent();
    fs.writeFileSync(path.join(work,'sections/cache.en.md'),snippet);
    const rendered=compile(work).html.split('id="cache"')[1].split('</section>')[0];
    assert.match(rendered,new RegExp(`data-sem="${role}" data-tone="${tone}"`));
    assert.match(rendered,/Тип: "пример" #1 \[ключ\] &amp; &lt;результат&gt;/);
    assert.equal(await scrollWidth(p),390);
  }
  const [download]=await Promise.all([p.waitForEvent('download'),p.locator('[data-save]').click()]);
  assert.equal(download.suggestedFilename(),'cache.en.md');
  assert.equal(fs.readFileSync(await download.path(),'utf8').trimEnd(),await p.locator('#widget-block pre code').textContent());
  await p.locator('[data-copy]').click();
  await p.waitForFunction(()=>document.querySelector('[data-copy]').textContent!=='Copy');
});
test('exact backlinks, history, alias search and hidden terms',async t=>{
  const p=await open(t,1440,900,'#reading');
  await p.locator('[data-mode=slides]').click();
  await p.locator('#ref-backlink-reading-1').click();
  await wait(p);
  assert.equal(await current(p),'#glossary');
  await p.locator('#term-backlink a[href="#ref-backlink-reading-1"]').click();
  await wait(p);
  assert.equal(await current(p),'#reading');
  assert.equal(await p.evaluate(()=>document.activeElement.id),'ref-backlink-reading-1');
  await p.goBack();
  await wait(p);
  assert.equal(await current(p),'#glossary');
  await p.locator('#atlas--search').fill('HARNESS');
  assert.equal(await p.locator('.term-entry:visible').count(),1);
  assert.ok(await p.locator('#term-shell').isVisible());
  await p.locator('#term-shell [data-rel]').click();
  await wait(p);
  assert.ok(await p.locator('#term-atlas').isVisible());
  assert.equal(await p.locator('#atlas--search').inputValue(),'');
  await p.locator('#atlas--search').fill('not-in-index');
  assert.equal(await p.locator('#atlas--count').textContent(),'0 / 10');
  await p.emulateMedia({media:'print'});
  assert.equal(await p.locator('.term-entry:visible').count(),10);
  assert.equal(await p.locator('main > section:visible').count(),7);
});
test('no JavaScript retains all sections and a working glossary on mobile',async t=>{
  const p=await open(t,320,568,'',false);
  assert.equal(await p.locator('main > section:visible').count(),7);
  assert.equal(await p.locator('.term-entry:visible').count(),10);
  assert.equal(await p.locator('.reading-tools:visible').count(),0);
  assert.equal(await p.locator('html').getAttribute('lang'),'en');
  assert.equal(await p.locator('#glossary h2').innerText(),'Glossary');
  assert.equal(await scrollWidth(p),320);
  await p.locator('#ref-backlink-reading-1').click();
  assert.ok(p.url().endsWith('#term-backlink'));
});
test('switching languages keeps the exact reference, slide, legend, focus and typed inputs',async t=>{
  const p=await open(t,1440,900,'#ref-backlink-reading-1');
  assert.equal(await p.locator('html').getAttribute('lang'),'en');
  await p.locator('[data-mode=slides]').click();
  await p.locator('button[data-sem=action]').click();
  await p.getByRole('button',{name:'Русский'}).click();
  assert.ok(p.url().endsWith('#ref-backlink-reading-1'));
  assert.equal(await current(p),'#reading');
  assert.equal(await p.locator('main > section:visible').count(),1);
  assert.equal(await p.locator('#reading .is-emphasized .tag').textContent(),'Действие');
  assert.equal(await p.locator(':focus').getAttribute('data-language'),'ru');
  await p.locator('#ref-backlink-reading-1').click();
  await wait(p);
  assert.equal(await p.locator('#term-backlink h3').innerText(),'Обратная ссылка');
  await p.locator('#atlas--search').fill('каркас');
  assert.equal(await p.locator('.term-entry:visible').count(),1);
  await p.locator('[data-language=en]').click();
  assert.equal(await p.locator('#atlas--count').textContent(),'10 / 10');
  assert.equal(await p.locator('#glossary h2').innerText(),'Glossary');
  await p.locator('#sidebar a[href="#blocks"]').click();
  await wait(p);
  await p.locator('#example-heading').fill('My heading');
  await p.locator('#example-role').selectOption('test');
  await p.locator('#example-tone').selectOption('rail');
  await p.locator('[data-language=ru]').click();
  assert.equal(await p.locator('#widget-block .preview h3').innerText(),'My heading');
  assert.equal(await p.locator('#widget-block .preview .tag').textContent(),'Проверка');
  assert.match(await p.locator('#widget-block pre code').textContent(),/title: Кеширование[\s\S]*category: test\s+tone: rail/);
  await p.keyboard.press('ArrowRight');
  await wait(p);
  assert.equal(await current(p),'#build');
  await p.goBack();await wait(p);
  assert.equal(await current(p),'#blocks');
});
test('a standalone model and a mounted widget use identical controls, reset and static defaults',async t=>{
  const work=fs.mkdtempSync(path.join(os.tmpdir(),'atlas-focus-'));
  t.after(()=>fs.rmSync(work,{force:true,recursive:true}));
  fs.cpSync(source,work,{recursive:true});
  const index=path.join(work,'index.md');
  fs.writeFileSync(index,fs.readFileSync(index,'utf8').replace('- [Русский](sections/index.ru.md)',''));
  const dir=path.join(work,'widgets','energy');
  fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,'index.html'),`<fieldset disabled><legend>Lamp</legend>
    <label>Power <input type="range" min="2" max="10" value="5" name="w"></label>
    <label>Half charge <input type="checkbox" name="half"></label>
    <output>12 h</output><button type="button" data-reset>Reset</button></fieldset>`);
  fs.writeFileSync(path.join(dir,'widget.js'),`atlas.bind(({w,half})=>{
    if(typeof w!=='number') throw Error('Expected number');
    root.querySelector('output').textContent=(half?30:60)/w+' h';
  });`);
  fs.appendFileSync(path.join(work,'sections/format/index.en.md'),'\n[Try](../../widgets/energy/index.html)\n');
  const single=path.join(work,'model.html'), full=path.join(work,'index.html');
  build(dir,single,{focus:true,title:'Hours of light'});
  build(work,full,{strict:true});
  for (const [file,id] of [[single,'focus'],[full,'energy']]) {
    const p=await open(t,320,568,'',true,pathToFileURL(file).href);
    const widget=p.locator('#widget-'+id);
    const value=()=>widget.locator('output').textContent();
    assert.equal(await value(),'12 h');
    await widget.locator('input[type=range]').press('End');
    await widget.locator('input[type=checkbox]').check();
    assert.equal(await value(),'3 h');
    await widget.locator('[data-reset]').click();
    assert.equal(await value(),'12 h');
    assert.equal(await scrollWidth(p),320);
  }
  const p=await open(t,390,844,'',false,pathToFileURL(single).href);
  assert.equal(await p.locator('output').textContent(),'12 h');
  assert.ok(await p.locator('[name=w]').isDisabled());
});
test('one shared model has separate instances and one copy of its JS and CSS',async t=>{
  const work=fs.mkdtempSync(path.join(os.tmpdir(),'atlas-shared-'));
  t.after(()=>fs.rmSync(work,{force:true,recursive:true}));
  fs.cpSync(source,work,{recursive:true});
  const shared=path.join(work,'sections','assets');
  fs.mkdirSync(shared);
  fs.writeFileSync(path.join(shared,'counter.html'),'<button type="button">0</button>');
  fs.writeFileSync(path.join(shared,'counter.css'),'[data-widget=counter]{--counter-test:1}');
  fs.writeFileSync(path.join(shared,'counter.js'),"let exampleCount=0;root.querySelector('button').onclick=e=>e.target.textContent=++exampleCount;");
  for (const lang of ['en','ru']) {
    fs.appendFileSync(path.join(work,'sections/reading.'+lang+'.md'),'\n[Count](assets/counter.html)\n');
    fs.appendFileSync(path.join(work,'sections/format/index.'+lang+'.md'),'\n[Count](../assets/counter.html)\n');
  }
  const file=path.join(work,'index.html');
  build(work,file,{strict:true});
  const html=fs.readFileSync(file,'utf8');
  assert.equal(html.split('--counter-test').length,2);
  assert.equal(html.split('let exampleCount=0;').length,2);
  const p=await open(t,390,844,'',true,pathToFileURL(file).href);
  const buttons=p.locator('[data-widget=counter] button');
  for (const lang of ['en','ru']) {
    if(lang==='ru') {
      await p.evaluate(()=>scrollTo(0,0)); await wait(p);
      await p.locator('[data-language=ru]').click();
    }
    await buttons.first().click();
    assert.deepEqual(await buttons.allTextContents(),['1','0']);
    await buttons.last().click();
    assert.deepEqual(await buttons.allTextContents(),['1','1']);
  }
});
test('standalone Chromium smoke checks the actual file and reports a runtime failure',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'smoke example '));
  t.after(()=>fs.rmSync(dir,{force:true,recursive:true}));
  const target=path.join(dir,'probe.html');
  if (!process.env.CHROMIUM_PATH) process.env.CHROMIUM_PATH=chromium.executablePath();
  const report=await smoke(fileURLToPath(url));
  assert.equal(report.kind,'atlas');
  assert.equal(report.sizes.length,6);
  assert.equal(report.widgets.length,2);
  assert.ok(report.widgets.every(w=>w.enabled>0));
  assert.deepEqual(report.notices,[]);
  fs.writeFileSync(path.join(dir,'index.html'),'<output>Static result</output>');
  fs.writeFileSync(path.join(dir,'widget.js'),"root.querySelector('output').textContent='Different';");
  build(dir,target,{focus:true,title:'Drift probe'});
  assert.match((await smoke(target)).notices[0],/static and initial/);
  fs.writeFileSync(path.join(dir,'index.html'),'<p>Static value</p>');
  fs.writeFileSync(path.join(dir,'widget.js'),'throw Error("bad calculation");');
  build(dir,target,{focus:true,title:'Failure probe'});
  await assert.rejects(smoke(target),/Uncaught browser exception/);
});
test('scroll direction, mobile menu lock and breakpoint change',async t=>{
  const p=await open(t,390,844);
  await p.evaluate(()=>scrollTo(0,1200));await wait(p);
  assert.ok(await p.locator('.header').evaluate(el=>el.getBoundingClientRect().bottom<=0));
  await p.locator('.menu-toggle').click();
  assert.equal(await p.evaluate(()=>getComputedStyle(document.documentElement).overflow),'hidden');
  await p.setViewportSize({width:1024,height:600});await wait(p);
  assert.equal(await p.locator('main').evaluate(el=>el.inert),false);
  await p.evaluate(()=>scrollTo(0,1600));await wait(p);
  await p.evaluate(()=>scrollTo(0,1300));await wait(p);
  assert.equal(await p.locator('.header').evaluate(el=>el.getBoundingClientRect().top),0);
});
