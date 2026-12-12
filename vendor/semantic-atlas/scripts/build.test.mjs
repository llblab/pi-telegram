import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { load } from './parsers.mjs';
import { build, compile } from './build.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
const sample=path.join(root,'example');
const read=file=>fs.readFileSync(file,'utf8');
const cli=(...args)=>spawnSync(process.execPath,[path.join(root,'scripts/atlas.mjs'),...args],{encoding:'utf8'});
function workspace(t) {
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'atlas-'));
  t.after(()=>fs.rmSync(temp,{recursive:true,force:true}));
  return temp;
}
function copy(t,bilingual=false) {
  const dir=path.join(workspace(t),'my project');
  fs.cpSync(sample,dir,{recursive:true,filter:f=>f!==path.join(sample,'index.html')});
  if (!bilingual) patch(dir,'index.md','- [Русский](sections/index.ru.md)','');
  return dir;
}
function patch(dir,name,from,to) {
  const file=path.join(dir,name), before=read(file);
  assert.ok(before.includes(from),'Missing fixture substring: '+from);
  fs.writeFileSync(file,before.replace(from,()=>to));
}
function append(dir,name,text) {
  fs.appendFileSync(path.join(dir,name),'\n\n'+text+'\n');
}

test('published guide is exactly the current build, independent of path and clock',t=>{
  const {html,stats}=compile(sample);
  assert.equal(html,read(path.join(sample,'index.html')),'Regenerate with node scripts/atlas.mjs build example');
  assert.equal(compile(copy(t,true)).html,html);
  assert.deepEqual(stats.warnings,[]);
  assert.equal(stats.sections,7);
  assert.equal(stats.concepts,10);
  assert.equal(stats.widgets,2);
  assert.equal(stats.relations,9);
  const $=load(html);
  assert.equal($('title').text(),'Semantic Atlas');
  assert.equal($('html').attr('lang'),'en');
  const translation=$('template[data-edition=ru]');
  assert.equal(translation.length,1);
  assert.match(translation.html(),/Как читать атлас/);
  translation.remove();
  assert.equal($('.language-tools [aria-pressed=true]').attr('data-language'),'en');
  assert.equal($('script').length,1);
  assert.equal($('style').length,1);
  assert.equal($('.tablewrap table').length,1);
  assert.equal($('script[src],link[rel=stylesheet]').length,0);
  assert.equal($('#source code').filter((_,el)=>$(el).text()==='{{body}}').length,1);
  assert.equal($('#sidebar nav a').length,stats.sections);
  assert.deepEqual($('#sidebar nav a').toArray().map(a=>$(a).attr('href')),
    $('main > section').toArray().map(s=>'#'+$(s).attr('id')));
});
test('translation validation, warnings and output protection cover the second project',t=>{
  const dir=copy(t,true);
  const target=path.join(dir,'sections/format/route.ru.html');
  assert.throws(()=>build(dir,target),/outside source/);
  patch(dir,'sections/index.ru.md','lang: ru','lang: en');
  assert.throws(()=>compile(dir),/Index language/);
  patch(dir,'sections/index.ru.md','lang: en','lang: ru');
  append(dir,'sections/format/index.ru.md','[Missing](#not-here)');
  assert.throws(()=>compile(dir),/ru: Broken fragment/);
  patch(dir,'sections/format/index.ru.md','[Missing](#not-here)','');
  patch(dir,'sections/format/index.ru.md','[глубину](depth.ru.md)','глубину');
  assert.match(compile(dir).stats.warnings.join(' '),/ru: No mentions: sections\/format\/depth/);
  assert.throws(()=>build(dir,null,{strict:true}),/ru: No mentions/);
  patch(dir,'index.md','sections/index.ru.md','../index.ru.md');
  assert.throws(()=>compile(dir),/Path escapes/);
});
for (const lang of ['en','ru']) test('every mention has exactly one backlink in '+lang,()=>{
  const {html,stats}=compile(sample), doc=load(html);
  const $=lang==='ru'?load(doc('template').html()):doc;
  $('template').remove();
  const refs=$('a.term-link').toArray();
  assert.equal(refs.length,stats.mentions);
  assert.equal($('.term-backrefs a').length,refs.length);
  for (const a of refs) {
    const target=$(a).attr('href'), id=$(a).attr('id');
    assert.equal($(target+' .term-backrefs a[href="#'+id+'"]').length,1);
  }
  assert.equal($('#term-shell a[data-rel=part-of][href="#term-atlas"]').length,1);
});
for (const lang of ['en','ru']) test('offline init, check, build, and refusal to overwrite ('+lang+')', t=>{
  const dir=path.join(workspace(t),'one two');
  const title='A < B & C "D" {{body}}';
  const init=cli('init',dir,'--lang',lang,'--title',title);
  assert.equal(init.status,0,init.stderr);
  assert.equal(cli('init',dir).status,1);
  const result=cli('check',dir,'--strict','--json');
  assert.equal(result.status,0,result.stderr+result.stdout);
  assert.equal(JSON.parse(result.stdout).concepts,1);
  assert.equal(fs.existsSync(path.join(dir,'index.html')),false);
  assert.equal(cli('build',dir).status,0);
  const $=load(read(path.join(dir,'index.html')));
  assert.equal($('h1').text(),title);
  assert.equal($('html').attr('lang'),lang);
  assert.equal($('.widget').length,0);
  assert.equal($('template,[data-language]').length,0);
  assert.equal($('#glossary h2').text(),lang==='ru'?'Глоссарий':'Glossary');
  assert.equal($('body').text().includes('Caching'),false);
});
test('one Markdown token stream supports cross-block references and literal headings',t=>{
  const dir=copy(t);
  patch(dir,'sections/reading.en.md','### Three ways to find your bearings','[Jump][dest]\n\n### Three ways to find your bearings');
  append(dir,'sections/reading.en.md','```md\n### Return to a phrase\n```\n\n[dest]: /concepts/atlas.en.md');
  const $=load(compile(dir).html);
  assert.equal($('#reading > p a[href="#term-atlas"]').text(),'Jump');
  assert.equal($('#reading > .card').length,2);
});
test('CRLF, BOM, local images, widget-relative links, downloads and CSS work offline',t=>{
  const dir=copy(t);
  const p=path.join(dir,'sections/index.en.md');
  fs.writeFileSync(p,'\uFEFF'+read(p).replaceAll('\n','\r\n'));
  fs.writeFileSync(path.join(dir,'image file.svg'),'<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  fs.writeFileSync(path.join(dir,'data.csv'),'key,value\nk,1\n');
  append(dir,'sections/format/route.en.html','<img src="../../image%20file.svg" alt="Example"><a href="depth.en.md">Depth</a>');
  append(dir,'sections/format/index.en.md','[Download](../../data.csv)\n\n![Local](/image%20file.svg)');
  fs.writeFileSync(path.join(dir,'theme.css'),'body { --my-local-token: 1 }');
  const $=load(compile(dir).html);
  assert.equal($('img[src^="data:image/svg+xml;base64,"]').length,2);
  assert.equal($('#widget-route a[data-term="depth"]').length,1);
  assert.match($('a[download]').attr('href'),/^data:text\/csv;base64,/);
  assert.match($('style').text(),/--my-local-token/);
});
test('widget code is syntax checked without executing it',t=>{
  const dir=copy(t);
  append(dir,'sections/format/route.js',"throw Error('only in browser')");
  assert.match(compile(dir).html,/only in browser/);
});
test('typed relations are generated once when a matching list item is absent',t=>{
  const dir=copy(t);
  patch(dir,'concepts/shell.en.md','- Part of: [a full atlas](atlas.en.md).','');
  const $=load(compile(dir).html);
  assert.equal($('#term-shell a[data-rel="part-of"]').length,1);
});
test('strict mode, JSON errors and a failed rebuild preserve last good output',t=>{
  const dir=copy(t), out=path.join(dir,'index.html');
  build(dir,out);
  const last=read(out);
  fs.writeFileSync(path.join(dir,'concepts/unused.en.md'),'---\ntype: Concept\ntitle: Unused\n---\nA spare definition.');
  assert.equal(build(dir).warnings.length,1);
  const result=cli('build',dir,'--json','--strict');
  assert.equal(result.status,1);
  assert.match(JSON.parse(result.stdout).error,/unused.en.md/);
  assert.equal(read(out),last);
  assert.throws(()=>build(dir,path.join(dir,'index.md')),/Output must/);
  assert.throws(()=>build(dir,path.join(dir,'sections/format/route.en.html')),/outside source/);
});
test('unambiguous old links remain stable when hyphenated key pairs collide',t=>{
  const dir=copy(t);
  fs.writeFileSync(path.join(dir,'concepts/x.en.md'),'---\ntype: Concept\ntitle: X\n---\nOne');
  fs.writeFileSync(path.join(dir,'concepts/x-y.en.md'),'---\ntype: Concept\ntitle: XY\n---\nTwo');
  fs.writeFileSync(path.join(dir,'sections/y-format.en.md'),'---\ntype: Section\ntitle: YF\n---\n[X](../concepts/x.en.md)');
  append(dir,'sections/index.en.md','- [YF](y-format.en.md)');
  append(dir,'sections/format/index.en.md','[XY](../../concepts/x-y.en.md)');
  const $=load(compile(dir).html);
  assert.notEqual($('#format [data-term=x-y]').attr('id'),$('#y-format [data-term=x]').attr('id'));
});
test('CLI recipes are executable, including the complete minimal project', t=>{
  const dir=workspace(t);
  const recipe=cli('help','author').stdout;
  const init=JSON.parse(cli('init',dir,'--json').stdout);
  assert.equal(init.files.length,3);
  for (const name of init.files) assert.ok(recipe.includes(name+'\n'+read(path.join(dir,name))),name);
  append(dir,'index.md','This caveat belongs in the section.');
  const result=build(dir,null,{strict:true});
  assert.equal(result.mentions,1);
  assert.equal(result.authoredSections,1);
  assert.equal(result.sections,2);
  assert.match(result.notices[0],/not displayed/);
  assert.match(cli('help','links').stdout,/x-atlas-relations/);
  assert.match(cli('focus','--help').stdout,/--title/);
  assert.equal(cli('help','invalid').status,1);
  assert.equal(cli('check',dir,'--suggest').status,1);
  assert.equal(cli('inspect',dir,'--find','absent').status,1);
});

test('defaults preserve custom colors, contrast and explicit Markdown links',t=>{
  const dir=copy(t);
  patch(dir,'sections/index.en.md','id: action','id: action\n      color: "#a9ceff"');
  patch(dir,'sections/index.en.md','id: test','id: test\n      color: "#000000"');
  const {html,stats}=compile(dir,{inspect:true});
  const legend=stats.editions[0].legend;
  assert.deepEqual(legend.map(l=>l.color),['#d3ef75','#a9ceff','#000000']);
  assert.equal(legend[2].soft,'#aaaaaa');
  assert.match(html,/--sem:#000000;--soft:#aaaaaa;--sem-ink:#fff;--soft-ink:#000/);
  assert.match(html,/data-sem="action" data-tone="fill"/);
  patch(dir,'sections/index.en.md','#000000','#a9ceff');
  assert.throws(()=>compile(dir),/Repeated primary/);
});

test('inspect reviews ambiguous names, not code, links, substrings or inferred edges',t=>{
  const dir=workspace(t);
  assert.equal(cli('init',dir).status,0);
  fs.writeFileSync(path.join(dir,'overview/core.en.md'),'---\ntype: Concept\ntitle: Tides\nx-atlas-aliases: [Cycle, Flood, Ebb]\n---\nOcean motion.');
  fs.writeFileSync(path.join(dir,'overview/phase.en.md'),'---\ntype: Concept\ntitle: Moon\nx-atlas-aliases: [cycle]\n---\nA satellite.');
  append(dir,'overview/index.en.md','[Moon](phase.en.md) · [Tides](core.en.md) · `Flood` · flooding · EBB.\n\n```\nFlood\n```');
  fs.writeFileSync(path.join(dir,'overview/extra.en.md'),'# Coast\n\nFlooding and `Flood`. EBB. Ebb again.');
  append(dir,'index.md','- [Coast](overview/extra.en.md)');
  const {stats,html}=compile(dir,{inspect:true,suggest:true});
  assert.equal(stats.mentions,3);
  assert.equal(stats.relations,0);
  assert.equal(compile(dir).html,html);
  assert.deepEqual(stats.warnings,[]);
  const report=stats.editions[0];
  assert.deepEqual(report.suggestions.map(h=>h.code),['AMBIGUOUS_NAME','POSSIBLE_MENTION']);
  assert.equal(report.suggestions[1].name,'ebb');
  assert.equal(report.suggestions[1].file,'overview/extra.en.md');
  assert.equal(report.concepts[0].mentions[0].path,'overview/index.en.md');
  assert.equal(cli('build',dir,'--strict').status,0);
});

test('inspect locates translated sources and flags different typed assertions without changing strict mode',t=>{
  const dir=copy(t,true);
  patch(dir,'concepts/shell.ru.md','type: part-of','type: describes');
  const r=JSON.parse(cli('inspect',dir,'--find','shell','--suggest','--json').stdout);
  const translated=r.editions[1];
  assert.equal(translated.concepts[0].path,'concepts/shell.ru.md');
  assert.deepEqual(translated.concepts[0].mentions[0],{anchor:'ref-shell-source-1',path:'sections/source.ru.md'});
  assert.deepEqual(translated.suggestions.find(s=>s.code==='RELATION_DRIFT').expected,['part-of→atlas']);
  assert.equal(build(dir,null,{strict:true}).relations,9);
});
test('actionable diagnostics, source line and preservation of foreign files',t=>{
  const dir=workspace(t);
  cli('init',dir);
  const file='overview/index.en.md';
  patch(dir,file,'Key idea: principle','Key idea: unknown');
  const broken=()=>JSON.parse(cli('check',dir,'--json').stdout).diagnostic;
  const category=broken();
  assert.deepEqual([category.file,category.line,category.code],[file,8,'BLOCK_CATEGORY']);
  assert.match(category.hint,/principle/);
  patch(dir,file,'core.en.md','missing.md');
  const batch=JSON.parse(cli('build',dir,'--json').stdout);
  assert.deepEqual(batch.diagnostics.map(d=>d.code),['BLOCK_CATEGORY','MISSING_FILE']);
  assert.match(batch.diagnostics[1].hint,/missing.md/);
  assert.equal(fs.existsSync(path.join(dir,'index.html')),false);
  patch(dir,file,'Key idea: unknown','Key idea: principle');
  const link=broken();
  assert.deepEqual([link.code,link.line],['MISSING_FILE',10]);
  patch(dir,file,'missing.md','core.en.md');
  const dest=path.join(dir,'index.html');
  fs.writeFileSync(dest,'<p>Handmade page</p>');
  assert.throws(()=>build(dir,dest),/unrelated/);
  assert.equal(read(dest),'<p>Handmade page</p>');
  patch(dir,file,'type: Section','type: [');
  assert.equal(broken().code,'YAML');
});

test('focus reuses widget checks, inlines assets, and cannot overwrite the fragment',t=>{
  const dir=workspace(t), file=path.join(dir,'index.html');
  fs.writeFileSync(file,'<img alt="Tide" src="tide.svg"><output>Low</output>');
  fs.writeFileSync(path.join(dir,'tide.svg'),'<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  const run=(...args)=>cli('focus',dir,'--title','A < B','--json',...args);
  assert.equal(run('-o',file).status,1);
  assert.equal(run().status,0);
  const $=load(read(path.join(dir,'model.html')));
  assert.equal($('title').text(),'A < B');
  assert.equal($('main h1').text(),'A < B');
  assert.equal($('img[src^="data:image/svg+xml"]').length,1);
  assert.equal($('#sidebar,#glossary').length,0);
  fs.writeFileSync(file,'<p data-sem="rule">Needs a legend</p>');
  assert.equal(JSON.parse(run().stdout).diagnostic.code,'FOCUS_LEGEND');
  fs.writeFileSync(file,'<button onclick="doSomething()">Go</button>');
  assert.match(JSON.parse(run().stdout).error,/inline event/);
});

test('root language indexes, nested paths and chapter indexes need no sections directory',t=>{
  const dir=workspace(t);
  cli('init',dir);
  const move=(a,b)=>{
    fs.mkdirSync(path.dirname(path.join(dir,b)),{recursive:true});
    fs.renameSync(path.join(dir,a),path.join(dir,b));
  };
  move('index.md','index.en.md');
  move('overview/index.en.md','topics/guide/index.en.md');
  // No sections/ directory is present.
  move('overview/core.en.md','concepts/domain/basics/core.en.md');
  patch(dir,'index.en.md','overview/index.en.md','topics/guide/index.en.md');
  patch(dir,'topics/guide/index.en.md','core.en.md','../../concepts/domain/basics/core.en.md');
  fs.writeFileSync(path.join(dir,'intro.en.md'),'# First\n\n[Guide](topics/guide/index.en.md)');
  append(dir,'index.en.md','- [Intro](intro.en.md)');
  const report=JSON.parse(cli('inspect',dir,'--json').stdout).editions[0];
  assert.deepEqual(report.sections.map(s=>s.id),['guide','intro']);
  assert.equal(report.concepts[0].path,'concepts/domain/basics/core.en.md');
  assert.deepEqual(report.concepts[0].mentions,[{anchor:'ref-core-guide-1',path:'topics/guide/index.en.md'}]);
  assert.equal(cli('build',dir,'--strict').status,0);
  assert.ok(fs.existsSync(path.join(dir,'index.html')));
  assert.ok(!fs.existsSync(path.join(dir,'atlas.html')));
  const expected=read(path.join(dir,'index.html'));
  fs.writeFileSync(path.join(dir,'index.md'),'---\nokf_version: "0.3"\ntitle: Guide\n---\n- [English](index.en.md)');
  assert.equal(compile(dir).html,expected);
});

test('both language indexes can move to the root without changing HTML or IDs',t=>{
  const dir=copy(t,true);
  const before=compile(dir).html;
  for (const lang of ['en','ru']) {
    const name='index.'+lang+'.md';
    fs.renameSync(path.join(dir,'sections',name),path.join(dir,name));
    const file=path.join(dir,name);
    fs.writeFileSync(file,read(file).replaceAll('](','](sections/'));
    patch(dir,'index.md','sections/'+name,name);
  }
  assert.equal(compile(dir).html,before);
  fs.unlinkSync(path.join(dir,'index.md'));
  assert.equal(compile(dir).html,before);
});

test('nested concepts and nested sections beside a non-root edition index',t=>{
  const dir=workspace(t),sub=path.join(dir,'manual','edition');
  cli('init',sub);
  fs.writeFileSync(path.join(dir,'index.md'),'---\nokf_version: "0.3"\ntitle: Guide\n---\n- [English](manual/edition/index.en.md)');
  fs.renameSync(path.join(sub,'index.md'),path.join(sub,'index.en.md'));
  fs.mkdirSync(path.join(sub,'sections','more'),{recursive:true});
  fs.writeFileSync(path.join(sub,'sections/more/overview.en.md'),'# Same stem\n\nText');
  append(sub,'index.en.md','- [Extra](sections/more/overview.en.md)');
  assert.throws(()=>compile(dir),{code:'DUPLICATE_ID'});
  patch(sub,'sections/more/overview.en.md','# Same stem','---\ntype: Section\ntitle: Same stem\nx-atlas-id: more\n---');
  const {stats}=compile(dir,{inspect:true});
  assert.equal(stats.editions[0].sections[1].id,'more');
  assert.equal(stats.editions[0].concepts[0].path,'manual/edition/overview/core.en.md');
});

test('language suffixes are mandatory and edition links cannot cross languages',t=>{
  for (const folder of ['sections','concepts']) {
    const dir=copy(t);
    fs.writeFileSync(path.join(dir,folder,'untagged.md'),'# Untagged\n\nText');
    assert.throws(()=>compile(dir),{code:'LANG_SUFFIX'});
  }
  const dir=copy(t,true);
  patch(dir,'sections/reading.en.md','legend.en.md','legend.ru.md');
  assert.throws(()=>compile(dir),{code:'LINK_LANGUAGE'});
  patch(dir,'sections/reading.en.md','legend.ru.md','legend.en.md');
  patch(dir,'concepts/shell.en.md','to: atlas.en.md','to: atlas.ru.md');
  assert.throws(()=>compile(dir),{code:'LINK_LANGUAGE'});
});

test('node-local concepts, companion files and assets work without type directories',t=>{
  const dir=workspace(t);
  assert.equal(cli('init',dir).status,0);
  assert.deepEqual(fs.readdirSync(dir).sort(),['index.md','overview']);
  const node=path.join(dir,'overview');
  fs.writeFileSync(path.join(node,'figure.svg'),'<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  fs.writeFileSync(path.join(node,'chart.en.html'),'<img src="figure.svg" alt="Chart"><a href="axis.en.md">Axis</a>');
  fs.writeFileSync(path.join(node,'chart.js'),"root.dataset.ok='initialized';");
  fs.writeFileSync(path.join(node,'chart.css'),'[data-widget="chart"]{--plot:1}');
  fs.writeFileSync(path.join(node,'axis.en.md'),'---\ntype: Concept\ntitle: Axis\nx-atlas-relations: [{type: labels, to: scale.en.md}]\n---\nA coordinate axis.');
  fs.writeFileSync(path.join(node,'scale.en.md'),'---\ntype: Concept\ntitle: Scale\n---\n[Axis](axis.en.md)');
  append(dir,'overview/index.en.md','[Preview](chart.en.html)');
  const {html,stats}=compile(dir,{inspect:true});
  assert.equal(stats.concepts,3);
  assert.equal(stats.relations,1);
  assert.equal(stats.widgets,1);
  assert.deepEqual(stats.editions[0].widgets,['overview/chart.en.html']);
  const axis=stats.editions[0].concepts.find(c=>c.id==='axis');
  assert.equal(axis.mentions[0].path,'overview/chart.en.html');
  assert.equal(axis.mentions[0].anchor,'ref-axis-overview-1');
  assert.match(html,/data:image\/svg\+xml;base64/);
  assert.match(html,/--plot:1/);
  assert.match(html,/root.dataset.ok/);
  assert.throws(()=>build(dir,path.join(node,'chart.en.html')),/outside source/);
  fs.renameSync(path.join(node,'chart.en.html'),path.join(node,'chart.ru.html'));
  patch(dir,'overview/index.en.md','chart.en.html','chart.ru.html');
  assert.throws(()=>compile(dir),{code:'WIDGET_LANGUAGE'});
});

test('reused images prompt a move without touching sources or changing the artifact',t=>{
  const dir=workspace(t);
  cli('init',dir);
  const local=path.join(dir,'overview','map.svg');
  fs.writeFileSync(local,'<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  const pages=['overview/index.en.md','overview/core.en.md'];
  for (const p of pages) append(dir,p,'![Map](map.svg)');
  const before=compile(dir,{inspect:true,suggest:true});
  assert.deepEqual(before.stats.editions[0].suggestions.filter(h=>h.code==='SHARED_ASSET'),
    [{code:'SHARED_ASSET',file:'overview/map.svg',consumers:pages}]);
  assert.ok(fs.existsSync(local));
  fs.mkdirSync(path.join(dir,'assets'));
  fs.renameSync(local,path.join(dir,'assets/map.svg'));
  for (const p of pages) patch(dir,p,'(map.svg)','(../assets/map.svg)');
  const after=compile(dir,{inspect:true,suggest:true});
  assert.equal(after.html,before.html);
  assert.ok(!after.stats.editions[0].suggestions.some(h=>h.code==='SHARED_ASSET'));
});

test('named focus input uses matching companions, language and safe output',t=>{
  const dir=workspace(t),file=path.join(dir,'timer.ru.html');
  fs.writeFileSync(file,'<output>0</output>');
  fs.writeFileSync(path.join(dir,'timer.js'),'root.dataset.ready="yes";');
  fs.writeFileSync(path.join(dir,'timer.css'),'[data-widget=timer]{--time:1}');
  fs.writeFileSync(path.join(dir,'widget.js'),'invalid !!!');
  const r=cli('focus',file,'--title','Часы');
  assert.equal(r.status,0,r.stderr);
  const html=read(path.join(dir,'model.html'));
  assert.match(html,/<html lang="ru">/);
  assert.match(html,/--time:1/);
  assert.match(html,/root.dataset.ready/);
  assert.equal(cli('focus',file,'--title','Часы','-o',file).status,1);
  assert.equal(read(file),'<output>0</output>');
});

test('shared assets are explicit and cannot escape through a companion symlink', {skip:process.platform==='win32'},t=>{
  const parent=workspace(t),dir=path.join(parent,'book');
  cli('init',dir);
  const outside=path.join(parent,'outside.js');
  fs.writeFileSync(outside,'throw Error("outside")');
  fs.writeFileSync(path.join(dir,'overview/chart.html'),'<output>0</output>');
  fs.symlinkSync(outside,path.join(dir,'overview/chart.js'));
  append(dir,'overview/index.en.md','[Chart](chart.html)');
  assert.throws(()=>compile(dir),/Path escapes/);
});

const badEdits=[
  ['blank title','sections/reading.en.md','title: Reading an atlas','title: ""',/reading.en.md: .*title/],
  ['missing category','sections/reading.en.md','category: action','category: absent',/Unknown semantic class/],
  ['unknown tone','sections/reading.en.md','tone: fill','tone: invisible',/Unknown tone/],
  ['stale heading','sections/reading.en.md','### Return to a phrase','### New heading',/Semantic heading not found/],
  ['bad alias shape','concepts/okf.en.md','x-atlas-aliases:','x-atlas-aliases: false\nignored:',/Expected list/],
  ['unknown endpoint','concepts/okf.en.md','to: compiler.en.md','to: missing.md',/missing.md/],
  ['self relation','concepts/okf.en.md','to: compiler.en.md','to: okf.en.md',/Invalid relation target/],
  ['wrong index order','sections/index.en.md','reading.en.md','format/index.en.md',/Duplicate index link/],
  ['unstated section','sections/index.en.md','- [Reading an atlas](reading.en.md)','',/Missing section link/],
  ['bad color','sections/index.en.md','id: principle','id: principle\n      color: blue',/six-digit hex/],
  ['repeated legend','sections/index.en.md','id: action','id: principle',/Duplicate legend/],
  ['wrong version','sections/index.en.md','"0.3"','"0.4"',/okf_version/],
  ['wrong mode','sections/index.en.md','defaultMode: linear','defaultMode: auto',/defaultMode/]
];
for (const [label,name,from,to,pattern] of badEdits) test('reject '+label,t=>{
  const dir=copy(t);
  patch(dir,name,from,to);
  assert.throws(()=>compile(dir),pattern);
});
const badAdditions=[
  ['missing target','sections/format/index.en.md','[Lost](../concepts/missing.md)',/Unresolved local/],
  ['broken anchor','sections/format/index.en.md','[Lost](#absent)',/Broken fragment/],
  ['ignored fragment','sections/format/index.en.md','[Part](reading.en.md#absent)',/canonical file/],
  ['outside path','sections/format/index.en.md','[Outside](../../../elsewhere.txt)',/Path escapes/],
  ['remote image','sections/format/index.en.md','![Photo](https://example.org/p.png)',/local images/],
  ['duplicate widget','sections/format/index.en.md','[Again](route.en.html)',/Duplicate widget/],
  ['inline widget','sections/format/index.en.md','Text [Inline](../blocks/block.en.html)',/standalone/],
  ['duplicate HTML ID','sections/format/route.en.html','<span id="route-depth"></span>',/Duplicate HTML IDs/],
  ['remote CSS','sections/format/route.css','@import "extra.css";',/inline CSS/],
  ['invalid JS','sections/format/route.js','const oops = ',/route\.js:/],
  ['duplicate heading','sections/reading.en.md','### Return to a phrase',/Duplicate semantic/]
];
for (const [label,name,text,pattern] of badAdditions) test('reject '+label,t=>{
  const dir=copy(t);
  append(dir,name,text);
  assert.throws(()=>compile(dir),pattern);
});
