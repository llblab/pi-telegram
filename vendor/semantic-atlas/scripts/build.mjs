#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Script } from 'node:vm';
import { load } from './parsers.mjs';
import { at, check, escape as e, readSource, openProject } from './source.mjs';
import { renderContent, renderFocus, indexLinks } from './content.mjs';
import { inspect } from './inspect.mjs';
import { origin, sourceLink } from './origin.mjs';

const asset = name => fs.readFileSync(new URL('../assets/'+name,import.meta.url),'utf8').trimEnd();
const strings = {
  ru: {
    source:'Исходник', language:'Язык', menu:'Разделы', close:'Закрыть', linear:'Лента', slides:'Слайды', previous:'Назад', next:'Далее',
    legendTitle:'Легенда', reading:'Режим чтения', pages:'Навигация по слайдам', skip:'К содержанию',
    highlight:'Выберите категорию, чтобы выделить её в тексте.', top:'Наверх', glossary:'Глоссарий',
    search:'Найти термин или синоним', mentions:'Упоминания'
  },
  en: {
    source:'Source', language:'Language', menu:'Sections', close:'Close', linear:'Linear', slides:'Slides', previous:'Previous', next:'Next',
    legendTitle:'Legend', reading:'Reading mode', pages:'Slide navigation', skip:'Skip to content',
    highlight:'Select a category to highlight it in the text.', top:'Back to top', glossary:'Glossary',
    search:'Find a term or alias', mentions:'Mentions'
  }
};
const number = i => String(i+1).padStart(2,'0');

function theme(category) {
  // Select an ink color for each semantic surface independently.
  const ink = hex => {
    const [r,g,b] = hex.slice(1).match(/../g).map(s=>parseInt(s,16)/255)
      .map(c=>c<=.04045?c/12.92:((c+.055)/1.055)**2.4);
    return .2126*r+.7152*g+.0722*b > .179 ? '#000' : '#fff';
  };
  const {id,color,soft}=category;
  return `[data-sem="${id}"]{--sem:${color};--soft:${soft};--sem-ink:${ink(color)};--soft-ink:${ink(soft)}}`;
}

// Replace slots in one pass so even a literal "{{body}}" in a source document
// never becomes a second template. Only the compiler may supply markup.
function fillShell(text,markup) {
  const seen=new Set();
  const result=asset('shell.html').replace(/\{\{([a-zA-Z]+)\}\}/g,(_,name)=>{
    if (Object.hasOwn(markup,name)) {
      check(!seen.has(name),'Duplicated shell slot '+name);
      seen.add(name);
      return markup[name];
    }
    check(Object.hasOwn(text,name),'Unknown shell slot '+name);
    return e(text[name]);
  });
  for (const slot of Object.keys(markup)) check(seen.has(slot),'Missing shell slot '+slot);
  return result;
}

function validate($,config,refs,byId) {
  for (const table of $('main table').toArray()) {
    if (!$(table).parents('.tablewrap').length) $(table).wrap('<div class="tablewrap" tabindex="0"></div>');
  }
  const ids=new Set(), used=new Set(), warnings=[];
  for (const el of $('[id]').toArray()) {
    const id=$(el).attr('id');
    check(id && !/\s/.test(id), 'Invalid HTML ID: '+id);
    check(!ids.has(id),'Duplicate HTML IDs: '+id);
    ids.add(id);
  }
  for (const el of $('a[href^="#"]').toArray()) {
    const href=$(el).attr('href');
    const id=decodeURIComponent(href.slice(1));
    check(ids.has(id),'Broken fragment '+href);
    if (id.startsWith('term-') && byId.has(id.slice(5))) {
      check($(el).hasClass('term-link'),'Link the concept file directly for backlinks: '+href);
    }
  }
  for (const el of $('[data-sem]').toArray()) {
    const id=$(el).attr('data-sem');
    check(config.categories.has(id),'Unknown semantic category '+id);
    if ($(el).closest('main').length) {
      used.add(id);
      const tone=$(el).attr('data-tone');
      if (tone) check(['fill','rail','soft'].includes(tone),'Unknown tone '+tone);
    }
  }
  for (const id of config.categories.keys()) if (!used.has(id)) warnings.push('Unused legend category: '+id);
  for (const [id,links] of refs) if (!links.length) warnings.push('No mentions: '+byId.get(id).path);
  return warnings;
}

function languageTools(lang,ui) {
  const buttons=[['en','English'],['ru','Русский']].map(([id,name])=>
    `<button type="button" lang="${id}" data-language="${id}" aria-label="${name}" title="${name}" aria-pressed="${lang===id}">${id.toUpperCase()}</button>`);
  return `<div class="reading-tools language-tools js-only" role="group" aria-label="${ui.language}">${buttons.join('')}</div>`;
}

function edition(model,bilingual) {
  const {config}=model;
  const ui=/^ru(?:-|$)/i.test(config.lang)?strings.ru:strings.en;
  const {pages,byId,widgets,css,scripts,inputs,imports}=renderContent(model,ui);
  const cats=[...config.categories.values()];
  const styles=[asset('theme.css'),...cats.map(theme),...css].join('\n');
  const js=`(()=>{\n${scripts.length?asset('widget.js'):''}\n${asset('runtime.js')}\nmountAtlas(()=>{\n${scripts.join('\n')}\n});\n})();`;
  check(!/<\/style/i.test(styles) && !/<\/script/i.test(js),'Invalid embedded resource');
  new Script(js,{filename:'atlas-runtime.js'});
  const {lang,mode,title,summary,brand,eyebrow}=config;
  const html=fillShell({...ui,lang,mode,title,summary,brand,eyebrow},{
    styles, scripts:js, languages:bilingual ? languageTools(lang,ui) : '',
    navigation:pages.map(({id,title},i)=>`<a href="#${id}"><span>${number(i)}</span>${e(title)}</a>`).join('\n'),
    legend:cats.map(c=>`<button type="button" class="legend-item" data-sem="${c.id}" aria-pressed="false" disabled><b>${e(c.label)}</b><small>${e(c.definition)}</small></button>`).join('\n'),
    body:pages.map(({id,title,html},i)=>`<section class="section" id="${id}" tabindex="-1">
      <div class="secthead"><span class="num">${number(i)}</span><h2>${e(title)}</h2></div>
      ${html}
    </section>`).join('\n')
  });
  const $=load(html);
  const source=at(model.sourceIndex.path,()=>origin(model.sourceIndex.meta));
  if (source) {
    $('.hero').append(sourceLink(source,model.index.path,ui.source));
    for (const page of pages) if (page.path) {
      $('#'+page.id+' > .secthead').append(sourceLink(source,page.path,ui.source));
    }
    for (const term of byId.values()) {
      $('#term-'+term.id+' > .term-backrefs').before(sourceLink(source,term.path,ui.source));
    }
  }
  const refs=indexLinks($,pages,byId,ui,widgets);
  const warnings=validate($,config,refs,byId);
  const stats={
    sections:pages.length, authoredSections:model.order.length, concepts:byId.size,
    mentions:[...refs.values()].reduce((s,a)=>s+a.length,0),
    relations:$('[data-rel]').length, widgets:widgets.size, warnings, notices:model.notices
  };
  return {$,stats,inputs,widgets,css,scripts,byId,pages,refs,source,imports};
}

export function compile(project,options={}) {
  const [model,other]=readSource(project);
  const translation=other?.config.lang;
  const primary=edition(model,!!translation);
  const {$,stats,inputs}=primary;
  if (options.inspect) stats.editions=[inspect(model,primary,options)];
  if (translation) at(translation,()=>{
    const alt=edition(other,true);
    const same=(a,b)=>a.length===b.length && a.every((v,i)=>v===b[i]);
    check(same(primary.pages.map(p=>p.id),alt.pages.map(p=>p.id)),'Translation must match section IDs and order');
    check(same([...primary.byId.keys()].sort(),[...alt.byId.keys()].sort()),'Translation must match concept IDs');
    check(same([...model.config.categories.keys()],[...other.config.categories.keys()]),'Translation must match legend IDs');
    check(same([...primary.widgets.keys()],[...alt.widgets.keys()]),'Translation must match widget IDs and order');
    check(same(primary.css,alt.css) && same(primary.scripts,alt.scripts),'Use shared styles and widget scripts for both languages');
    if (options.inspect) {
      const report=inspect(other,alt,options);
      if (options.suggest) for (const concept of report.concepts) {
        const edges=term=>term.relations.map(r=>r.type+'→'+r.target).sort();
        const expected=edges(primary.byId.get(concept.id)), actual=edges(concept);
        if (!same(expected,actual)) report.suggestions.push({code:'RELATION_DRIFT',file:concept.path,
          name:concept.id,actual,expected});
      }
      stats.editions.push(report);
    }
    for (const file of alt.inputs) inputs.add(file);
    stats.warnings.push(...alt.stats.warnings.map(w=>translation+': '+w));
    stats.notices.push(...alt.stats.notices);
    // Keep translated IDs inert until the reader switches editions.
    $('body > script').before(`<template data-edition="${translation}">${alt.$('.layout').first().prop('outerHTML')}</template>\n`);
  });
  if (options.inspect && options.find) {
    check(stats.editions.some(ed=>ed.sections.length || ed.concepts.length || ed.legend.length || ed.widgets.length),
      'Unknown ID: '+options.find,{code:'UNKNOWN_ID',hint:'Inspect without --find to list the available IDs.'});
  }
  return {html:serialize($),stats,inputs};
}

function serialize($) {
  return $.html().replace(/^<!DOCTYPE html>/i,'<!DOCTYPE html><!-- Semantic Atlas: generated -->')+'\n';
}

function focus(input,{title,lang}) {
  check(title?.trim(),'Supply --title for the model');
  const named=fs.statSync(input).isFile();
  const file=named?path.basename(input):'index.html';
  check(file.endsWith('.html'),'Expected a widget .html fragment');
  const directory=named?path.dirname(input):input;
  lang??=file.split('.').length===3?file.split('.')[1]:'en';
  check(/^[a-z]{2,3}(-[a-z\d]{2,8})*$/i.test(lang),'Invalid language tag');
  const {html:content,css,scripts,inputs}=renderFocus({...openProject(directory),lang},file);
  const styles=[asset('theme.css'),...css].join('\n');
  const js=`(()=>{\n${asset('widget.js')}\ndocument.documentElement.classList.add("js");\n${scripts.join('\n')}\n})();`;
  check(!/<\/style/i.test(styles) && !/<\/script/i.test(js),'Invalid embedded resource');
  new Script(js,{filename:'focus.js'});
  const $=load(`<!doctype html><html lang="${lang}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${e(title)}</title>
<style>${styles}</style></head><body><main class="focus"><h1>${e(title)}</h1>${content}</main>
<script>${js}</script></body></html>`);
  check(!$('[data-sem]').length,'A standalone model has no project legend',
    {code:'FOCUS_LEGEND',file,hint:'Build the full atlas or remove data-sem from the standalone model.'});
  validate($,{categories:new Map()},new Map(),new Map());
  return {html:serialize($),stats:{widgets:1,warnings:[]},inputs};
}

export function build(project,out,options={}) {
  const {html,stats,inputs}=options.focus?focus(project,options):compile(project,options);
  if (options.strict) check(!stats.warnings.length,stats.warnings.join('\n'),
    {code:'STRICT',hint:'Resolve each warning above. Use check without --strict to review the project.'});
  if (!out) return stats;
  const output=path.resolve(out);
  check(/\.html?$/i.test(output),'Output must be an .html file');
  const parent=path.dirname(output);
  fs.mkdirSync(parent,{recursive:true});
  const real=path.join(fs.realpathSync(parent),path.basename(output));
  const sourceRoot=fs.statSync(project).isFile()?path.dirname(project):project;
  const rel=path.relative(fs.realpathSync(sourceRoot),real).split(path.sep)[0];
  check(!['widgets','sections','concepts','assets'].includes(rel) && !inputs.has(real),
    'Choose an output path outside source files');
  check(real!==fileURLToPath(new URL('../assets/shell.html',import.meta.url)),'Cannot overwrite the shell');
  if (fs.existsSync(output)) {
    const old=fs.readFileSync(output,'utf8');
    check(old.startsWith('<!DOCTYPE html><!-- Semantic Atlas: generated -->') ||
      (old.includes('id="top" data-default-mode=') && old.includes('id="atlas--list"') && old.includes('window.Atlas=')),
      'Refusing to overwrite an unrelated file: '+output,{code:'OUTPUT_EXISTS',hint:'Choose a new -o FILE.html.'});
  }
  const tmp=path.join(parent,'.atlas-'+randomUUID()+'.tmp');
  try {
    fs.writeFileSync(tmp,html,{encoding:'utf8',flag:'wx'});
    fs.renameSync(tmp,output);
  } finally { fs.rmSync(tmp,{force:true}); }
  return {output,...stats};
}

// Preserve the original invocation and named build() API.
if (process.argv[1] && fs.realpathSync(process.argv[1])===fileURLToPath(import.meta.url)) {
  const { run }=await import('./cli.mjs');
  await run(['build',...process.argv.slice(2)],build);
}
