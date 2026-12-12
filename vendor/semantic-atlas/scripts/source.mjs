import fs from 'node:fs';
import path from 'node:path';
import { MarkdownIt, yamlDocument, load } from './parsers.mjs';

export const md = new MarkdownIt('commonmark', { html: false }).enable('table');
export const fragment = html => load(html, {}, false);
export const escape = value => String(value).replace(/[&<>"']/g, ch =>
  ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'})[ch]);
export function check(ok, message, detail={}) {
  if (!ok) throw Object.assign(new Error(message),detail);
}
export function key(value, what = 'key') {
  check(typeof value === 'string' && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(value), `Invalid ${what}: ${value}. Use ASCII kebab-case.`);
  return value;
}
function text(value, field) {
  check(typeof value === 'string' && value.trim(), `Expected non-empty text in ${field}`);
  return value.trim();
}
function mapping(obj, field) {
  check(obj && Object.getPrototypeOf(obj) === Object.prototype, `Expected mapping in ${field}`);
  return obj;
}
function list(value, field) {
  check(Array.isArray(value), `Expected list in ${field}`);
  return value;
}
export function locate(file,error) {
  for (const issue of [error,...(error.related??[])]) {
    if (!issue.file) issue.file=file;
    issue.message=file+': '+issue.message;
  }
  return error;
}
export function at(file, run) {
  try { return run(); }
  catch (error) { throw locate(file,error); }
}

// Resolve both Markdown and widget paths against the same bundle root.
export function openProject(directory) {
  const root = fs.realpathSync(directory);
  const local = file => path.relative(root,file).split(path.sep).join('/');
  function inside(p) {
    const rel = path.relative(root,p);
    check(rel !== '..' && !rel.startsWith('..'+path.sep) && !path.isAbsolute(rel), `Path escapes bundle: ${p}`);
  }
  function verify(file, folder = false) {
    inside(file);
    check(fs.existsSync(file), `Unresolved local link or file: ${local(file)}`,
      {code:'MISSING_FILE',hint:'Check the relative path and case, or create the missing source.'});
    inside(fs.realpathSync(file));
    const stat = fs.statSync(file);
    check(folder ? stat.isDirectory() : stat.isFile(), `Expected ${folder?'folder':'file'}: ${local(file)}`);
    return file;
  }
  function resolve(source, href) {
    check(typeof href==='string' && href.trim() && href === href.trim(), 'Expected a link destination');
    if (/^([a-z][a-z\d+.-]*:|\/\/)/i.test(href)) {
      check(/^(https?:\/\/|mailto:|tel:)/i.test(href), `Unsupported destination: ${href}`);
      new URL(href);
      return null;
    }
    check(!/[?#]/.test(href), `Use a canonical file path without query or fragment: ${href}`);
    const raw = decodeURIComponent(href);
    check(!/[\\\0]/.test(raw), `Invalid local link: ${href}`);
    const p = raw.startsWith('/') ? path.resolve(root, '.'+raw) : path.resolve(path.dirname(source),raw);
    return verify(p);
  }
  const read = p => fs.readFileSync(verify(p),'utf8');
  function files(folder) {
    if (!fs.existsSync(folder)) return [];
    verify(folder,true);
    const entries=fs.readdirSync(folder,{withFileTypes:true});
    const result=[];
    for (const entry of entries) {
      const file=path.join(folder,entry.name);
      if (entry.isDirectory()) result.push(...files(file));
      else if (entry.name.endsWith('.md')) result.push(verify(file));
    }
    return result.sort();
  }
  function page(file,type) {
    return at(local(file), () => {
      const stem=path.basename(file).split('.')[0];
      const id=type && stem==='index' && path.dirname(file)!==root ? path.basename(path.dirname(file)) : stem;
      const base={file,path:local(file),id:key(id,'file name')};
      const source=read(file).replace(/^\uFEFF/,'').replace(/\r\n?/g,'\n');
      const heading=type && source.match(/^# +([^\n]+)\n([\s\S]*)$/);
      if (heading) {
        const title=text(heading[1],'heading');
        text(heading[2],'Markdown body');
        return {...base,title,meta:{type,title},body:heading[2],line:2};
      }
      const match=source.match(/^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)([\s\S]*)$/);
      check(match, 'Missing YAML frontmatter between --- lines',{code:'FRONTMATTER',line:1,
        hint:type?'Start with # Title or YAML type: '+type+' and title.':'Use the index from help author.'});
      const doc = yamlDocument(match[1], {stringKeys:true});
      const issue = doc.errors[0] ?? doc.warnings[0];
      if (issue) throw Object.assign(issue,{code:'YAML',line:(issue.linePos?.[0]?.line??1)+1,hint:'Check indentation and quote titles containing colon-space.'});
      const meta = mapping(doc.toJS({maxAliasCount:50}), 'frontmatter');
      const title = text(meta.title,'title');
      text(match[2], 'Markdown body');
      if (type) check(meta.type===type || (type==='Section' && meta.type==='Concept'), `Expected type: ${type}`);
      if (type && meta['x-atlas-id']!==undefined) base.id=key(meta['x-atlas-id'],'x-atlas-id');
      return {...base,title,meta,body:match[2].trimEnd()+'\n',line:match[1].split('\n').length+3};
    });
  }
  return {root,local,read,verify,resolve,files,page};
}

// Reserve author colors first, then assign distinct pairs in legend order.
const palette=[
  ['#a9ceff','#e1edff'],['#d3ef75','#eef8ce'],['#ffb59b','#ffebe3'],
  ['#dabaff','#f2e7ff'],['#75e0ce','#d7f8f2'],['#ffd361','#fff1c8'],
  ['#f7a7cd','#fde3f0'],['#bec8cd','#e8eef0']
];
function tint(hex) {
  return '#'+hex.slice(1).match(/../g).map(s=>Math.round((parseInt(s,16)+510)/3).toString(16)).join('');
}

function configure(meta,title,language) {
  check(String(meta.okf_version)==='0.3','Expected okf_version: "0.3"');
  const config = mapping(meta['x-atlas'],'x-atlas');
  const lang = text(config.lang ?? language ?? 'en','lang');
  check(!language || lang===language,'Index language must match .'+language+'.md',{code:'INDEX_LANGUAGE'});
  check(/^[a-z]{2,3}(-[a-z\d]{2,8})*$/i.test(lang),'Invalid language tag');
  const translation=config.translation;
  if (translation!==undefined) {
    check((lang==='en' && translation==='ru') || (lang==='ru' && translation==='en'),
      'Expected translation: ru for English or translation: en for Russian');
  }
  const mode = config.defaultMode ?? 'linear';
  check(['linear','slides'].includes(mode),'Expected defaultMode linear or slides');
  const categories = new Map(), colors = new Set(), labels = new Set();
  for (const entry of list(config.legend,'x-atlas.legend')) {
    const c = mapping(entry,'legend item');
    const id = key(c.id,'legend id');
    check(!categories.has(id), 'Duplicate legend id '+id);
    const label = text(c.label,id+'.label'), definition = text(c.definition,id+'.definition');
    check(!labels.has(label), 'Duplicate legend label '+label);
    for (const color of [c.color,c.soft]) if (color!==undefined) {
      check(typeof color==='string' && /^#[\da-f]{6}$/i.test(color), `${id}: use quoted six-digit hex colors`,
        {code:'COLOR',hint:'Use "#a9ceff" or omit color and soft for automatic colors.'});
    }
    if (c.color) {
      check(!colors.has(c.color.toLowerCase()), 'Repeated primary legend color '+c.color);
      colors.add(c.color.toLowerCase());
    }
    labels.add(label);
    categories.set(id, {id,label,definition,color:c.color,soft:c.soft});
  }
  check(categories.size,'Define a legend');
  const free=palette.filter(([color])=>!colors.has(color));
  for (const c of categories.values()) {
    if (!c.color) {
      check(free.length,'No automatic color left for '+c.id,{code:'PALETTE',hint:'Supply a distinct color for this category.'});
      const [color,soft]=free.shift();
      c.color=color;
      c.soft??=soft;
    }
    c.soft??=tint(c.color);
  }
  return {
    title, summary:text(meta.description,'description'), lang, translation, mode, categories,
    brand:text(config.brand ?? 'Atlas','brand'), eyebrow:text(config.eyebrow ?? 'Semantic Atlas','eyebrow')
  };
}

function languageOf(file) {
  return /\.([a-z]{2,3}(?:-[a-z\d]{2,8})*)\.md$/i.exec(path.basename(file))?.[1];
}

function editionIndex(file) {
  const lang=languageOf(file);
  return !!lang && path.basename(file)==='index.'+lang+'.md';
}

function indexLinks(project,index) {
  const $=fragment(md.render(index.body));
  const links=$('a[href]').toArray().map(a=>project.resolve(index.file,$(a).attr('href'))).filter(Boolean);
  $('h1,h2,h3,h4,h5,h6,a').remove();
  return {links,prose:!!($.root().text().trim() || $('img').length)};
}

// The entry is either the edition itself or an ordered list of language indexes.
// All links stay relative to their own file; the outer project owns confinement.
export function readSource(directory) {
  const project=openProject(directory);
  const {root,page}=project;
  const entry=path.join(root,'index.md');
  let indexes,common;
  if (fs.existsSync(entry)) {
    const index=page(entry);
    common=index;
    if (index.meta['x-atlas']) {
      const primary=readEdition(project,index);
      const lang=primary.config.translation;
      if (!lang) return [primary];
      const alternate=readEdition(project,page(path.join(root,'index.'+lang+'.md')),common);
      check(!alternate.config.translation,'Do not declare translation inside the second edition');
      return [primary,alternate];
    }
    indexes=at('index.md',()=>{
      check(String(index.meta.okf_version)==='0.3','Expected okf_version: "0.3"');
      const {links,prose}=indexLinks(project,index);
      check(!prose && links.length>0 && links.every(editionIndex),
        'Use x-atlas for a single edition or link only index.<lang>.md files.');
      return links;
    });
  } else {
    indexes=fs.readdirSync(root).sort().filter(editionIndex).map(f=>path.join(root,f));
    check(indexes.length,'Missing index.md or index.<lang>.md',{code:'MISSING_INDEX'});
  }
  check(indexes.length<=2,'Expected one edition or an English/Russian pair');
  const models=indexes.map(file=>readEdition(project,page(file),common));
  const langs=models.map(m=>m.config.lang);
  check(langs.length===1 || langs.slice().sort().join(',')==='en,ru','Expected one English and one Russian edition');
  check(models.every(m=>!m.config.translation),'Do not declare translation inside a localized index');
  return models;
}

function readEdition(project,index,common) {
  const {root,local,page,files}=project;
  const config=at(index.path,()=>configure(index.meta,index.title,languageOf(index.file)));
  const {lang}=config;
  const checkFile=file=>{
    const tag=languageOf(file);
    check(tag && path.basename(file).split('.').length===3,
      'Expected <id>.'+lang+'.md: '+local(file),{code:'LANG_SUFFIX',file:local(file),
        hint:'Include the language before .md and update links and relation targets.'});
    return tag;
  };
  function resolve(source,href) {
    const file=project.resolve(source,href);
    if (file?.endsWith('.md')) check(checkFile(file)===lang,'Wrong language in '+href,
      {code:'LINK_LANGUAGE',hint:'Link the .'+lang+'.md edition.'});
    return file;
  }
  const {links,prose}=at(index.path,()=>indexLinks({...project,resolve},index));
  const roots=new Set([root,path.dirname(index.file)]);
  const discover=name=>[...new Set([...roots].flatMap(dir=>files(path.join(dir,name))))].filter(f=>checkFile(f)===lang);
  const terms=new Map(), sections=new Map(), order=[];
  const ids=new Map();
  function unique(item,type) {
    const name=type+':'+item.id;
    check(!ids.has(name),'Duplicate '+type+' ID '+item.id+': '+ids.get(name)+' and '+item.path,
      {code:'DUPLICATE_ID',file:item.path,hint:'Use distinct filenames, or set x-atlas-id in the frontmatter.'});
    ids.set(name,item.path);
  }
  const conventional=new Set(discover('concepts'));
  const termFiles=new Set(conventional);
  const nodes=new Set([...links,...discover('sections').filter(file=>file!==index.file)]);
  const pages=new Map();
  for (const file of nodes) {
    if (termFiles.has(file)) continue;
    check(file!==index.file && file.endsWith('.md'),'Expected a section or concept link: '+local(file));
    const item=page(file,'Section');
    pages.set(file,item);
    if (item.meta.type==='Concept') termFiles.add(file);
  }

  // Follow explicit imports only. Missing files are reported together during rendering.
  function imported(source,href) {
    if (!href || /[?#]/.test(href) || !/\.(md|html)$/.test(href)) return;
    try { return resolve(source,href); }
    catch (error) {
      if (error.code!=='MISSING_FILE') throw locate(local(source),error);
    }
  }
  function findTerms(item) {
    for (const token of markdown(item).tokens) for (const child of token.children??[]) {
      if (child.type!=='link_open') continue;
      const file=imported(item.file,child.attrGet('href'));
      if (!file || nodes.has(file)) continue;
      if (file.endsWith('.md')) termFiles.add(file);
      else if (item.meta.type==='Section' && file!==path.join(root,'index.html')) {
        const $=fragment(project.read(file));
        for (const a of $('a[href]').toArray()) {
          const term=imported(file,$(a).attr('href'));
          if (term?.endsWith('.md') && !nodes.has(term)) termFiles.add(term);
        }
      }
    }
  }
  for (const item of pages.values()) if (item.meta.type==='Section') findTerms(item);
  for (const file of termFiles) {
    const item=pages.get(file)??page(file,conventional.has(file)?'Concept':'Section');
    check(item.meta.type==='Concept','Not an indexed section or declared concept: '+item.path,
      {code:'UNKNOWN_NODE',file:item.path,hint:'List the section in the edition index or declare type: Concept.'});
    unique(item,'concept');
    at(item.path,()=>{
      const aliases = list(item.meta['x-atlas-aliases'] ?? [], 'x-atlas-aliases').map(s=>text(s,'alias'));
      const normalized = [item.title,...aliases].map(s=>s.normalize('NFC').toLowerCase());
      check(new Set(normalized).size===normalized.length,'Duplicate alias or title');
      item.aliases=aliases;
      item.relations=list(item.meta['x-atlas-relations'] ?? [],'x-atlas-relations');
      terms.set(file,item);
      findTerms(item);
      for (const relation of item.relations) {
        const to=mapping(relation,'relation').to;
        const target=resolve(item.file,text(to,'relation.to'));
        if (target && !nodes.has(target) && target.endsWith('.md')) termFiles.add(target);
      }
    });
  }
  for (const item of terms.values()) at(item.path,()=>{
    const seen = new Set();
    item.relations=item.relations.map(entry=>{
      const r=mapping(entry,'relation'), type=key(r.type,'relation type');
      const other=terms.get(resolve(item.file,text(r.to,'relation.to')));
      check(other && other!==item, `Invalid relation target: ${r.to}`);
      const pair=type+' '+other.id;
      check(!seen.has(pair), 'Duplicate relation '+pair);
      seen.add(pair);
      return {type,target:other.id,label:text(r.label ?? type,'relation label')};
    });
  });
  for (const item of pages.values()) {
    if (item.meta.type==='Concept') continue;
    const {file}=item;
    unique(item,'section');
    check(!['top','main','glossary','sidebar'].includes(item.id) &&
      !/^(term|ref|widget)-/.test(item.id), `${item.path}: reserved section ID ${item.id}`);
    item.blocks=at(item.path,()=>mapping(item.meta['x-atlas-blocks'] ?? {},'x-atlas-blocks'));
    sections.set(file,item);
  }
  const indexed = new Set(), notices=[];
  at(index.path,()=>{
    for (const file of links) {
      check(!indexed.has(file),'Duplicate index link: '+local(file));
      indexed.add(file);
      if (sections.has(file)) order.push(sections.get(file));
    }
    if (prose) notices.push(index.path+': Body prose is not displayed. Move it to a section; keep only the reading order here.');
    check(order.length>0, 'Add at least one section link');
    for (const file of sections.keys()) check(indexed.has(file),'Missing section link: '+local(file),
      {code:'SECTION_NOT_INDEXED',hint:'Add - ['+sections.get(file).title+'](/'+local(file)+') to '+index.path+' in reading order.'});
    // A concept list is optional. If supplied, treat it as a complete index.
    if ([...terms.keys()].some(p=>indexed.has(p))) {
      for (const p of terms.keys()) check(indexed.has(p),'Missing concept link: '+local(p));
    }
  });
  const sourceIndex=Object.hasOwn(index.meta,'x-atlas-source') ? index : common??index;
  // Keep the glossary and occurrence order stable when a concept moves beside its owner.
  const sorted=new Map([...terms].sort(([,a],[,b])=>a.id<b.id?-1:a.id>b.id?1:0));
  return {project:{...project,resolve,lang},index,sourceIndex,config,order,terms:sorted,sections,notices};
}

export function markdown(item) {
  if (!item.parsed) {
    const env={};
    item.parsed={tokens:md.parse(item.body,env),env};
  }
  return item.parsed;
}

// Split parsed tokens, not raw strings. One parse preserves link definitions
// across semantic boundaries and ignores headings inside code or block quotes.
export function renderBlocks(item, categories, report=error=>{throw error;}) {
  function problem(message,detail) {
    report(locate(item.path,Object.assign(new Error(message),detail)));
  }
  const {tokens,env}=markdown(item);
  const heads=[];
  tokens.forEach((t,i)=>{
    if (t.type==='heading_open' && t.level===0 && t.tag==='h3') heads.push([i,tokens[i+1].content]);
  });
  const render=(from,to)=>md.renderer.render(tokens.slice(from,to),md.options,env);
  const used=new Set(), parts=[];
  let cursor=0;
  heads.forEach(([start,heading],i)=>{
    if (!Object.hasOwn(item.blocks,heading)) return;
    check(!used.has(heading),'Duplicate semantic heading: '+heading);
    used.add(heading);
    const spec=item.blocks[heading];
    const block=typeof spec==='string'?{category:spec}:mapping(spec,heading);
    const {category,tone='fill'}=block;
    const line=item.line+tokens[start].map[0];
    if (!categories.has(category)) return problem(`Unknown semantic class '${category}' for ${heading}`,
      {code:'BLOCK_CATEGORY',line,hint:'Use a legend ID: '+[...categories.keys()].join(', ')});
    if (!['fill','soft','rail'].includes(tone)) return problem('Unknown tone for '+heading,
      {code:'BLOCK_TONE',line,hint:'Choose fill, soft or rail.'});
    const end=heads[i+1]?.[0] ?? tokens.length;
    parts.push(render(cursor,start),`<div class="card semantic" data-sem="${category}" data-tone="${tone}"><span class="tag">${escape(categories.get(category).label)}</span>${render(start,end)}</div>`);
    cursor=end;
  });
  for (const name of Object.keys(item.blocks)) if (!used.has(name)) problem('Semantic heading not found: '+name,
    {code:'BLOCK_HEADING',hint:'Match a top-level ### heading exactly: '+heads.map(h=>h[1]).join(', ')});
  return parts.join('')+render(cursor);
}
