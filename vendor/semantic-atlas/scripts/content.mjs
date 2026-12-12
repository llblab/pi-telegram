import fs from 'node:fs';
import path from 'node:path';
import { Script } from 'node:vm';
import { md, markdown, key, check, at, locate, fragment, escape as e, renderBlocks } from './source.mjs';

const types = {
  '.png':'image/png', '.jpg':'image/jpeg', '.jpeg':'image/jpeg', '.gif':'image/gif',
  '.webp':'image/webp', '.svg':'image/svg+xml', '.avif':'image/avif', '.ico':'image/x-icon',
  '.bmp':'image/bmp', '.pdf':'application/pdf', '.txt':'text/plain', '.csv':'text/csv',
  '.json':'application/json', '.zip':'application/zip', '.mp3':'audio/mpeg',
  '.mp4':'video/mp4', '.wav':'audio/wav', '.webm':'video/webm'
};
function embed(file,image=false) {
  const ext = path.extname(file).toLowerCase();
  check(!['.md','.html','.htm','.js','.mjs','.css'].includes(ext), 'Unsupported local target: '+file);
  const type = types[ext] ?? 'application/octet-stream';
  check(!image || type.startsWith('image/'),'Expected an image: '+file);
  return `data:${type};base64,${fs.readFileSync(file).toString('base64')}`;
}
function stylesheet(css) {
  const plain=css.replace(/\/\*[\s\S]*?\*\//g,'');
  const message='Use inline CSS with data URLs or fragment references only';
  check(!/<\/style|@import\b/i.test(plain),message);
  for (const match of plain.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/gi)) {
    check(/^(?:data:|#)/i.test(match[1].trim()),message);
  }
  return css;
}
function relationList($,item,byId) {
  const additions=[];
  for (const {target,type,label} of item.relations) {
    const link=$('li a.term-link').filter((_,el)=>{
      const a=$(el);
      return a.attr('data-term')===target && !a.attr('data-rel') &&
        a.closest('li').text().trim().startsWith(label+':');
    }).first();
    if (link.length) link.attr('data-rel',type);
    else additions.push(`<li>${e(label)}: <a class="term-link" data-term="${target}" data-rel="${type}" href="#term-${target}">${e(byId.get(target).title)}</a></li>`);
  }
  return additions.length?`<ul class="term-relations">${additions.join('')}</ul>`:'';
}

function resources(project,sections=new Map(),terms=new Map(),report) {
  const {root,resolve,local,read}=project;
  const widgets=new Map(), css=[], scripts=[], inputs=new Set(), initializers=new Map();
  const imports=new Map();
  function asset(file,consumer,image=false) {
    inputs.add(file);
    const name=local(file);
    if (!imports.has(name)) imports.set(name,new Set());
    imports.get(name).add(local(consumer));
    return embed(file,image);
  }
  function widget(file,owner) {
    const folder=path.dirname(file), name=path.basename(file,'.html');
    const parts=name.split('.');
    check(parts.length===1 || (parts.length===2 && parts[1]===project.lang),
      'Widget language must match the section: '+local(file),{code:'WIDGET_LANGUAGE'});
    const legacy=parts[0]==='index';
    const base=key(legacy?(owner?path.basename(folder):'focus'):parts[0],'widget id');
    const shared=local(file).split('/').includes('assets');
    const id=shared && owner ? base+'--'+owner : base;
    check(!widgets.has(id),'Duplicate widget '+id);
    widgets.set(id,local(file));
    const source=read(file);
    check(!/<(?:!doctype|html|head|body)\b/i.test(source),'Expected an HTML fragment: '+local(file));
    const $=fragment(source);
    inputs.add(fs.realpathSync(file));
    check(!$('script,style,link,iframe,object,embed,base,meta,form,[srcset],[poster],[src]:not(img),[style]').length,
      'Use a fragment, img[src] and separate CSS and JS files');
    for (const el of $('*').toArray()) {
      check(!Object.keys(el.attribs??{}).some(attr=>/^on/i.test(attr)),'No inline event handlers');
    }
    const style=path.join(folder,legacy?'style.css':base+'.css');
    const script=path.join(folder,legacy?'widget.js':base+'.js');
    if (fs.existsSync(style) && !inputs.has(style)) {
      css.push(at(local(style),()=>stylesheet(read(style))));
      inputs.add(style);
    }
    if (fs.existsSync(script)) {
      if (!initializers.has(script)) {
        const name='mountWidget'+initializers.size;
        const code=`function ${name}(root){const atlas=widgetAPI(root,window.Atlas);\n${read(script)}\n}`;
        check(!/<\/script/i.test(code),'Invalid embedded script in '+local(script));
        // Syntax check only. No project script runs during a build.
        at(local(script),()=>new Script(code,{filename:local(script)}));
        scripts.push(code);
        initializers.set(script,name);
      }
      scripts.push(`${initializers.get(script)}(document.getElementById("widget-${id}"));`);
    }
    return `<div class="widget panel" id="widget-${id}" data-widget="${base}">${rewrite($,file,false)}</div>`;
  }

  function rewrite($,file,allowWidgets) {
    // Resolve images before replacing widget mounts. Their relative roots differ.
    for (const el of $('img').toArray()) {
      const img=$(el), src=img.attr('src');
      check(img.attr('alt')!==undefined,'Image needs alt text (empty for decoration)');
      if (/^data:image\/[\w.+-]+;base64,/i.test(src)) continue;
      const image=resolve(file,src);
      check(image,'Use local images for offline output: '+src);
      img.attr('src',asset(image,file,true));
    }
    let locations;
    for (const el of $('a[href]').toArray()) {
      const a=$(el), href=a.attr('href');
      if (href.startsWith('#')) continue;
      let p;
      try { p=resolve(file,href); }
      catch (error) {
        const item=sections.get(file)??terms.get(file);
        if (!item || error.code!=='MISSING_FILE') throw error;
        if (!locations) {
          locations=new Map();
          for (const t of markdown(item).tokens) if (t.map && t.children) {
            for (const c of t.children) if (c.type==='link_open') {
              const dest=c.attrGet('href');
              if (!locations.has(dest)) locations.set(dest,item.line+t.map[0]);
            }
          }
        }
        if (locations.has(href)) {
          error.line=locations.get(href);
          error.hint='Fix the destination '+href+' or create its target.';
          locations.delete(href);
        }
        report(locate(item.path,error));
        continue;
      }
      if (!p) continue;
      if (terms.has(p)) {
        const id=terms.get(p).id;
        check(file!==p,'A concept must not link to itself: '+id);
        a.addClass('term-link').attr({'data-term':id, href:'#term-'+id});
      } else if (sections.has(p)) a.attr('href','#'+sections.get(p).id);
      else if (p.endsWith('.html') && p!==path.join(root,'index.html')) {
        check(allowWidgets && a.parent().is('p') && a.parent().contents().length===1,
          'Widget must be a standalone Markdown link in a section: '+href);
        a.parent().replaceWith(at(local(p),()=>widget(p,sections.get(file).id)));
      } else {
        a.attr({href:asset(p,file),download:path.basename(p)});
      }
    }
    return $.root().html();
  }
  return {widget,rewrite,widgets,css,scripts,inputs,imports};
}

export function renderFocus(project,name='index.html') {
  const {widget,css,scripts,inputs}=resources(project);
  const html=at(name,()=>widget(path.join(project.root,name)));
  return {html,css,scripts,inputs};
}

export function renderContent({project,index,config,order,sections,terms},ui) {
  const {root,read}=project;
  const byId=new Map([...terms.values()].map(item=>[item.id,item]));
  // Collect independent block/link failures, but never index or publish a partial page.
  const problems=[], report=error=>problems.push(error);
  const {rewrite,widgets,css,scripts,inputs,imports}=resources(project,sections,terms,report);
  const pages=order.map(item=>at(item.path,()=>({
    id:item.id, path:item.path, title:item.title, html:rewrite(fragment(renderBlocks(item,config.categories,report)),item.file,true)
  })));
  const entries=[...terms.values()].map(item=>at(item.path,()=>{
    const {tokens,env}=markdown(item);
    const $=fragment(rewrite(fragment(md.renderer.render(tokens,md.options,env)),item.file,false));
    const links=relationList($,item,byId);
    const aliases=item.aliases.length?`<p class="term-aliases">${e(item.aliases.join(' · '))}</p>`:'';
    return `<article class="term-entry" id="term-${item.id}" data-concept="${item.id}" tabindex="-1">
      <h3>${e(item.title)}</h3>${aliases}${$.root().html()}${links}<div class="term-backrefs"></div>
    </article>`;
  }));
  if (problems.length) {
    const [first,...related]=problems;
    first.related=related;
    throw first;
  }
  check(terms.size,'Missing concepts for '+config.lang,{code:'MISSING_CONCEPTS',file:index.path,
    hint:'Link a concept file beside a section, or create concepts/<id>.'+config.lang+'.md.'});
  const filter=`<div class="term-filter js-only">
    <label for="atlas--search">${ui.search}</label>
    <input id="atlas--search" type="search" autocomplete="off" aria-controls="atlas--list">
    <output id="atlas--count" for="atlas--search" aria-live="polite"></output>
  </div>`;
  pages.push({id:'glossary',title:ui.glossary,html:filter+'<div id="atlas--list">'+entries.join('\n')+'</div>'});
  const override=path.join(root,'theme.css');
  if (fs.existsSync(override)) css.push(at('theme.css',()=>stylesheet(read(override))));
  return {pages,byId,widgets,css,scripts,inputs,imports};
}

export function indexLinks($,pages,byId,ui,widgets) {
  const references = new Map([...byId.keys()].map(id=>[id,[]]));
  const sources=new Map(pages.map(p=>[p.id,p]));
  const counts=new Map();
  const ids=new Set($('[id]').toArray().map(el=>$(el).attr('id')));
  for (const el of $('main a.term-link').toArray()) {
    const a=$(el), id=a.attr('data-term');
    check(byId.has(id) && a.attr('href')==='#term-'+id,'Malformed concept link: '+a.attr('href'));
    const context=a.closest('.term-entry, section.section');
    const cid=context.attr('id'), pair=id+'\0'+cid;
    const n=(counts.get(pair)??0)+1;
    counts.set(pair,n);
    let anchor=a.attr('id');
    if (!anchor) {
      anchor=`ref-${id}-${cid}-${n}`;
      // Preserve older, unambiguous occurrence IDs. Two hyphenated key
      // pairs can otherwise collapse into the same concatenated string.
      if (ids.has(anchor)) anchor=`ref-${id}--${cid}--${n}`;
      ids.add(anchor);
      a.attr('id',anchor);
    }
    const page=byId.get(context.attr('data-concept')) ?? sources.get(cid);
    const widget=a.closest('.widget').attr('id');
    const source=widget ? widgets.get(widget.slice(7)) : page.path;
    references.get(id).push({anchor,path:source,label:`${page.title} · ${n}`});
  }
  for (const [id,refs] of references) {
    const dest=$(`#term-${id} > .term-backrefs`);
    dest.append(`<b>${ui.mentions}</b> `);
    if (!refs.length) dest.append('—');
    for (const ref of refs) dest.append(`<a href="#${e(ref.anchor)}">${e(ref.label)}</a> `);
  }
  return references;
}
