import fs from 'node:fs';
import path from 'node:path';
import {parseArgs} from 'node:util';
import {check} from './source.mjs';

const {version}=JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url),'utf8'));

function starter({lang='en',title}={}) {
  check(['en','ru'].includes(lang),'Choose --lang ru or en');
  const ru=lang==='ru';
  title??=ru?'Новый атлас':'New atlas';
  check(title.trim(),'Expected a non-empty title');
  const copy=ru?{
    desc:'Какой вопрос решает этот атлас?', intro:'Обзор', term:'Основное понятие', heading:'Главное',
    label:'Принцип', def:'Как устроен предмет объяснения.', body:'Дайте определение в контексте вашей темы.',
    link:'Объясните, как работает [основное понятие](core.ru.md).'
  }:{
    desc:'What question does this atlas answer?', intro:'Overview', term:'Core concept', heading:'Key idea',
    label:'Principle', def:'How the subject works.', body:'Define this concept in context.',
    link:'Explain how the [core concept](core.en.md) works.'
  };
  return {
    'index.md':`---
okf_version: "0.3"
title: ${JSON.stringify(title)}
description: ${copy.desc}
x-atlas:
  lang: ${lang}
  legend:
    - { id: principle, label: ${copy.label}, definition: ${copy.def} }
---

- [${copy.intro}](overview/index.${lang}.md)
`,
    [`overview/index.${lang}.md`]:`---
type: Section
title: ${copy.intro}
x-atlas-blocks:
  ${copy.heading}: principle
---

### ${copy.heading}

${copy.link}
`,
    [`overview/core.${lang}.md`]:`---
type: Concept
title: ${copy.term}
---

${copy.body}
`
  };
}

function init(dir,opts) {
  const output=path.resolve(dir);
  check(!fs.existsSync(output) || fs.readdirSync(output).length===0,'Refusing to overwrite a non-empty directory: '+output);
  const files=starter(opts);
  for (const [file,body] of Object.entries(files)) {
    const target=path.join(output,file);
    fs.mkdirSync(path.dirname(target),{recursive:true});
    fs.writeFileSync(target,body,{encoding:'utf8',flag:'wx'});
  }
  return {output,files:Object.keys(files)};
}

const commands={
  init:'init DIR [--lang en|ru] [--title "Title"]   Create three editable files in a new or empty DIR.',
  smoke:'smoke FILE.html   Test trusted HTML offline in a fresh local Chrome/Chromium. No Playwright needed.',
  pages:'pages DIR -o NEW_DIR [--mount PATH]   Strictly rebuild and stage index.html + .nojekyll only.',
  workflow:'workflow DIR [--mount PATH] [--write]   Preview or create a branch-based GitHub Pages workflow.',
  check:'check DIR [--strict]   Compile without writing HTML.',
  build:'build DIR [-o FILE.html] [--strict]   Validate and write DIR/index.html or replace a generated file.',
  inspect:'inspect DIR [--find ID] [--suggest]   Show the graph; optionally flag ambiguous names and possible missed mentions.',
  focus:'focus FILE.html|DIR --title "Title" [-o FILE.html] [--lang en]   Build one widget beside its source as model.html or use -o.'
};
const topics={
  author:()=>`Write these files directly. If using init instead, replace or rename its starter files. Use <id>.<lang>.md for every section and concept. IDs are stable kebab-case.

${Object.entries(starter()).map(([name,s])=>name+'\n'+s).join('\n')}
The index body is navigation only: put prose in sections. List each section once, in reading order. Paths are relative to the index; sections/ is optional. Nested folders work. Declare local concepts with type: Concept. Plain sections and entries under concepts/ may start with # Title. For metadata, use type: Section or Concept and title. Quote YAML strings containing ": " or commas in flow maps.
Choose your own legend IDs, labels and definitions. Colors are automatic. A block key matches the exact ### heading; use an ID or { category: principle, tone: rail } (fill, soft, rail). Unmapped text is neutral.
Link concept files explicitly; see help links for relations. Build once with --strict.`,
  layout:()=>`Use a full index.md for one language. For EN/RU use this root index.md:

---
okf_version: "0.3"
title: Guide
---

- [English](index.en.md)
- [Русский](index.ru.md)

Each link points to a full index (see help author). You may put both in a subfolder instead. The first is the default. Link sections relative to the edition index, e.g. read.en.md or topics/cache/read.en.md. Keep each node's files beside its Markdown. Use assets/ only for reused resources. Linked type: Concept files can live alongside a node; concepts/ is also discovered recursively. Each filename ends in the matching .<lang>.md; use the same IDs in both editions. Set x-atlas-id to distinguish duplicate stems. Build the root once for index.html.`,
  links:()=>`Use [visible form](key.en.md) for a nearby concept, or a relative path to a shared definition. Link a section by file or use #glossary. No fragments on file paths. Repeated links get separate backlinks. Concept example:

---
type: Concept
title: Waiting list
x-atlas-aliases: [Queue]
x-atlas-relations:
  - { type: part-of, to: service.en.md, label: Part of }
---

Define the term here.

The target must exist. Relation links are generated; ordinary mentions never assert a relation. inspect DIR --suggest scans plain Markdown for terms not linked anywhere in that file. Review suggestions; nothing is rewritten.`,
  widget:()=>`Keep a trusted model beside the Markdown that uses it. Mount in its own paragraph: [Try it](time.en.html). No widgets/ folder needed. Use focus time.en.html --title "Wait time" to build it alone.

time.en.html
<fieldset disabled><legend>Wait time</legend>
<label>Jobs <input name="jobs" type="range" min="1" max="9" value="2"></label>
<output>6 min</output><button type="button" data-reset>Reset</button></fieldset>
<p>Assumes three minutes per job, one worker.</p>

time.js
atlas.bind(({jobs})=>{ root.querySelector('output').textContent=jobs*3+' min'; });

bind runs once, enables fieldsets on success, updates on input and restores HTML defaults on reset. Use name or id; range/number → number, checkbox → boolean, selected radio and single select → string. Use IDs for bilingual state. Keep an initial result and explanation without JS.
Optional time.css: scope to [data-widget="time"]. Reuse across sections via ../assets/time.en.html. Project legend keys (data-sem) and concept links need a full atlas, not focus. No inline handlers or remote resources. Custom JS can use root directly. Full atlases also expose atlas.termLink(id,label) and atlas.emphasize().`
};
function help(name) {
  if (Object.hasOwn(topics,name)) return topics[name]();
  if (name!==undefined) {
    check(Object.hasOwn(commands,name),'Unknown help topic. Try --help.');
    return commands[name]+'\n'+({
      smoke:'Executes trusted page scripts. Set CHROMIUM_PATH if needed. Checks static reading at 320px, six layouts, uncaught errors, network attempts, and Atlas modes/backlinks. Verify domain behavior separately.',
      init:'Edit the files before delivery. See help author.',
      pages:'DIR is the Markdown wiki, e.g. packages/app/wiki. A committed index.html must match. --mount app/docs publishes at app/docs/ on the site. See help workflow.',
      workflow:'Requires the skill and Wiki inside one Git repository. Preview first. --write creates a new file under .github/workflows, never commits or deploys. Configure ATLAS_PAGES_TOKEN and branch gh-pages / (root); see references/github-pages.md.',
      check:'Use --json for diagnostics. Strict mode rejects unused roles and unreferenced terms.',
      build:'Includes check. --strict rejects unused roles and unreferenced terms. Verify the actual HTML offline.',
      inspect:'Use --json for paths, aliases, directed relations and exact mention anchors. --find matches an ID. Suggestions are advisory.',
      focus:'See help widget for the source contract. No index or glossary needed.'
    })[name];
  }
  return `Semantic Atlas ${version} · Node.js 22+ · offline
node scripts/atlas.mjs COMMAND [--json]
${Object.values(commands).join('\n')}
help author | layout | links | widget | COMMAND   Show one recipe. -v prints the version.`;
}

function summary(r) {
  if (r.files) return 'Created '+r.output+': '+r.files.join(', ');
  if (!r.editions) return r.sections ?
    `${r.output??'OK'} · ${r.sections} sections incl. glossary · ${r.concepts} concepts · ${r.mentions} mentions · ${r.relations} relations · ${r.widgets} widgets` : r.output;
  const lines=[];
  for (const ed of r.editions) {
    lines.push(ed.lang+' · '+ed.index+':');
    if (ed.source) lines.push('Markdown: '+ed.source.repo+'@'+ed.source.ref+'/'+ed.source.folder);
    for (const s of ed.sections) lines.push(s.path+' · '+s.title);
    for (const c of ed.concepts) lines.push(c.path+' · '+c.title+' ('+c.mentions.length+')'+
      c.relations.map(r=>' '+r.type+'→'+r.target).join(''));
    for (const c of ed.legend) lines.push(c.id+' · '+c.label+' '+c.color);
    for (const w of ed.widgets) lines.push(w);
    for (const h of ed.suggestions??[]) {
      if (h.code==='SHARED_ASSET') {
        lines.push('? SHARED_ASSET '+h.file+' → consider assets/ (used by '+h.consumers.join(', ')+')');
        continue;
      }
      const where=h.file ? h.file+(h.line?':'+h.line:'')+' ' : '';
      const what=h.code==='RELATION_DRIFT' ? h.actual.join(', ')+' vs '+h.expected.join(', ') : h.ids?.join(', ')??h.id;
      lines.push('? '+h.code+' '+where+h.name+' → '+what);
    }
  }
  return lines.join('\n');
}

export async function run(args,build) {
  try {
    const {values:v,positionals:[cmd,dir,...rest]}=parseArgs({
      args,allowPositionals:true,options:{
        help:{type:'boolean',short:'h'},version:{type:'boolean',short:'v'},
        output:{type:'string',short:'o'},title:{type:'string'},lang:{type:'string'},
        mount:{type:'string'},write:{type:'boolean'},
        json:{type:'boolean'},strict:{type:'boolean'},find:{type:'string'},suggest:{type:'boolean'}
      }
    });
    if (v.version) return console.log(v.json?JSON.stringify({ok:true,version}):version);
    if (v.help || cmd==='help' || cmd===undefined) {
      const message=help(cmd==='help'?dir:cmd);
      return console.log(v.json?JSON.stringify({ok:true,help:message}):message);
    }
    check(Object.hasOwn(commands,cmd) && dir && !rest.length,'Expected COMMAND DIR. See --help.',{code:'USAGE'});
    const focus=cmd==='focus', inspect=cmd==='inspect';
    check(v.output===undefined || ((cmd==='build'||focus||cmd==='pages') && v.output.trim()),'Supply -o with build, focus or pages only');
    check(v.mount===undefined || cmd==='pages' || cmd==='workflow','--mount applies to pages and workflow only');
    check(!v.write || cmd==='workflow','--write applies to workflow only');
    check(cmd==='init' || focus || (v.lang===undefined && v.title===undefined),'--lang and --title apply to init and focus only');
    check(cmd==='check' || cmd==='build' || !v.strict,'--strict applies to check and build only');
    check(inspect || (!v.suggest && v.find===undefined),'--suggest and --find apply to inspect only');
    check(v.find===undefined || v.find.trim(),'Expected an ID for --find');
    if (cmd==='workflow' || cmd==='pages') {
      const {workflow,stage}=await import('./pages.mjs');
      const result=cmd==='workflow'?workflow(dir,v):stage(dir,v,build);
      if (v.json) return console.log(JSON.stringify({ok:true,...result}));
      if (result.yaml) return process.stdout.write(result.yaml);
      for (const note of result.notices??[]) console.error('Note: '+note);
      return console.log(summary(result));
    }
    if (cmd==='smoke') {
      const {smoke}=await import('./smoke.mjs');
      const report=await smoke(dir);
      if (v.json) return console.log(JSON.stringify({ok:true,...report}));
      for (const notice of report.notices) console.error('Note: '+notice);
      const enabled=report.widgets.reduce((n,w)=>n+w.enabled,0);
      return console.log('OK · '+report.kind+' · offline · static + '+report.sizes.length+' viewports · '+enabled+' enabled widget inputs');
    }
    const base=focus && fs.statSync(dir).isFile()?path.dirname(dir):dir;
    const out=cmd==='build'||focus ? v.output??path.join(base,focus?'model.html':'index.html') : null;
    const result=cmd==='init' ? init(dir,v) : build(dir,out,{...v,focus,inspect});
    if (v.json) return console.log(JSON.stringify({ok:true,...result}));
    for (const notice of result.notices??[]) console.error('Note: '+notice);
    for (const warning of result.warnings??[]) console.error('Warning: '+warning);
    console.log(summary(result));
  } catch (error) {
    const diagnostics=[error,...(error.related??[])].map(issue=>{
      const {code='INVALID_SOURCE',file,line,message,hint='See help author or --help.'}=issue;
      return {code,file,line,message,hint};
    });
    if (args.includes('--json')) console.log(JSON.stringify({ok:false,error:error.message,
      diagnostic:diagnostics[0],...(diagnostics.length>1?{diagnostics}:{})}));
    else for (const {code,line,message,hint} of diagnostics) {
      console.error(`[${code}] ${message}${line?' (line '+line+')':''}\n${hint}`);
    }
    process.exitCode=1;
  }
}
