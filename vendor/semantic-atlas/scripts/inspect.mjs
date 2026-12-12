import {markdown} from './source.mjs';

const normalize=s=>s.normalize('NFKC').toLowerCase().replaceAll('ё','е').trim();
const word=/[\p{L}\p{M}\p{N}_]/u;

// Review candidates only. Never change the token stream or infer identity.
function suggestions(items,names,refs) {
  const hints=[];
  for (const [name,ids] of names) {
    if (ids.length>1) hints.push({code:'AMBIGUOUS_NAME',name,ids});
  }
  for (const item of items) {
    // Triage missing coverage, not link density. One prompt per unlinked concept/file.
    const seen=new Set();
    if (item.meta.type==='Concept') seen.add(item.id);
    for (const [id,mentions] of refs) if (mentions.some(m=>m.path===item.path)) seen.add(id);
    for (const token of markdown(item).tokens) {
      if (token.type!=='inline' || !token.map) continue;
      let linked=false;
      for (const child of token.children) {
        if (child.type==='link_open') linked=true;
        if (child.type==='link_close') linked=false;
        if (linked || child.type!=='text') continue;
        const text=normalize(child.content);
        for (const [name,ids] of names) {
          if (ids.length!==1 || seen.has(ids[0])) continue;
          let i=text.indexOf(name);
          while (i!==-1) {
            if (!word.test(text[i-1]??'') && !word.test(text[i+name.length]??'')) {
              seen.add(ids[0]);
              hints.push({code:'POSSIBLE_MENTION',file:item.path,line:item.line+token.map[0],name,id:ids[0]});
              break;
            }
            i=text.indexOf(name,i+1);
          }
        }
      }
    }
  }
  return hints;
}

export function inspect(model,edition,{find,suggest}) {
  const {config,terms,order}=model;
  const selected=item=>!find || item.id===find;
  const records=[...terms.values()];
  const concepts=records.filter(selected).map(({id,title,aliases,relations,path})=>({
    id,title,path,aliases,relations,mentions:edition.refs.get(id).map(({anchor,path})=>({anchor,path}))
  }));
  const sections=order.filter(selected).map(({id,title,path})=>({id,title,path}));
  const legend=[...config.categories.values()].filter(selected);
  const widgets=[...edition.widgets].filter(([id])=>!find || id===find || id.split('--')[0]===find).map(([,file])=>file);
  const report={lang:config.lang,index:model.index.path,source:edition.source,sections,concepts,legend,widgets};
  if (suggest) {
    const names=new Map();
    for (const item of records) for (const raw of [item.title,...item.aliases]) {
      const name=normalize(raw);
      if (!name) continue;
      if (!names.has(name)) names.set(name,[]);
      const ids=names.get(name);
      if (!ids.includes(item.id)) ids.push(item.id);
    }
    const selectedPaths=new Set([...sections,...concepts].map(item=>item.path).concat(widgets));
    report.suggestions=suggestions([...order,...records],names,edition.refs)
      .filter(h=>!find || h.id===find || h.ids?.includes(find) || selectedPaths.has(h.file));
    for (const [file,consumers] of edition.imports) {
      if (consumers.size<2 || file.split('/').includes('assets')) continue;
      const paths=[...consumers];
      if (!find || paths.some(p=>selectedPaths.has(p))) {
        report.suggestions.push({code:'SHARED_ASSET',file,consumers:paths});
      }
    }
  }
  return report;
}
