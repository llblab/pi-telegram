function mountAtlas(startWidgets, resume) {
  'use strict';
  const doc = document.documentElement, body = document.body;
  const layout=body.querySelector('.layout'), alternate=body.querySelector('template[data-edition]');
  const original=alternate && layout.cloneNode(true);
  const lifecycle=new AbortController(), {signal}=lifecycle;
  const header = document.querySelector('.header'), sidebar = document.getElementById('sidebar');
  const main = document.querySelector('main'), hero = main.querySelector('.hero');
  const nav = [...sidebar.querySelectorAll('nav a')];
  const sections = nav.map(a => document.getElementById(a.hash.slice(1)));
  const mobile = matchMedia('(max-width: 850px)'), toggle = header.querySelector('.menu-toggle');
  const modes = [...header.querySelectorAll('[data-mode]')], pager = main.querySelector('.pager');
  const prev = pager.querySelector('[data-prev]'), next = pager.querySelector('[data-next]');
  const search = document.getElementById('atlas--search'), result = document.getElementById('atlas--count');
  const terms = [...document.querySelectorAll('#atlas--list > .term-entry')];
  let index = -1, slides = false, headerH = 0, lastY = 0, queued = false, highlight = null;
  doc.classList.add('js');

  const showHeader = () => body.classList.remove('header-away');
  function mark(i) {
    if (i===index && index>=0) return;
    index = Math.max(0, Math.min(i, sections.length-1));
    nav.forEach((a,j) => j===index ? a.setAttribute('aria-current','location') : a.removeAttribute('aria-current'));
    for (const [a,j] of [[prev,index-1],[next,index+1]]) {
      const valid = j>=0 && j<sections.length;
      a.setAttribute('aria-disabled',String(!valid));
      if (valid) a.href = '#'+sections[j].id;
      else a.removeAttribute('href');
    }
    pager.querySelector('output').textContent = `${index+1} / ${sections.length}`;
  }
  function active() {
    if (slides) return;
    let i=0;
    for (let j=0; j<sections.length; j++) if (sections[j].getBoundingClientRect().top<=headerH+28) i=j;
    if (scrollY>0 && scrollY+innerHeight>=doc.scrollHeight-2) i=sections.length-1;
    mark(i);
  }
  function measure() {
    headerH = Math.ceil(header.getBoundingClientRect().height);
    doc.style.setProperty('--header-h',headerH+'px');
    active();
  }
  const observer='ResizeObserver' in window ? new ResizeObserver(measure) : null;
  observer?.observe(header);
  addEventListener('resize',measure,{signal});
  header.addEventListener('focusin',showHeader);
  addEventListener('scroll',() => {
    if (queued) return;
    queued=true;
    requestAnimationFrame(() => {
      if (signal.aborted) return;
      queued=false;
      const y=Math.max(0,scrollY), d=y-lastY;
      if (slides || main.inert || y<=1) { showHeader(); lastY=y; }
      else if (Math.abs(d)>=6) {
        body.classList.toggle('header-away', d>0 && !header.contains(document.activeElement));
        lastY=y;
      }
      active();
    });
  }, {passive:true,signal});

  function menu(open,restore=false) {
    open = open && mobile.matches;
    showHeader();
    doc.classList.toggle('menu-open',open);
    for (const el of [main,header.querySelector('.brand'),...header.querySelectorAll('.reading-tools'),document.querySelector('.skip')]) el.inert=open;
    toggle.setAttribute('aria-expanded',String(open));
    toggle.textContent=open ? layout.dataset.closeLabel : layout.dataset.menuLabel;
    if (open) {
      measure();
      const entry=nav[index] ?? nav[0];
      entry.focus({preventScroll:true});
      entry.scrollIntoView({block:'nearest',behavior:'instant'});
    } else if (restore) toggle.focus({preventScroll:true});
  }
  toggle.addEventListener('click',()=>menu(!main.inert,true));
  mobile.addEventListener('change',()=>{menu(false);measure();},{signal});

  const normalize = s => s.normalize('NFKC').toLowerCase().replaceAll('ё','е').trim();
  const names = terms.map(t=>normalize([...t.querySelectorAll(':scope > h3, :scope > .term-aliases')].map(e=>e.textContent).join(' ')));
  function filter() {
    const query=normalize(search.value);
    let count=0;
    terms.forEach((t,i)=>{
      t.hidden=!names[i].includes(query);
      if (!t.hidden) count++;
    });
    result.textContent=`${count} / ${terms.length}`;
  }
  search.addEventListener('input',filter);
  filter();

  function getTarget(hash) {
    try { return hash ? document.getElementById(decodeURIComponent(hash.slice(1))) : body; }
    catch { return null; }
  }
  function show(i) {
    mark(i);
    sections.forEach((s,j)=>{s.hidden=slides && j!==index;});
    hero.hidden=slides && index!==0;
    showHeader();
  }
  function scrollToTarget(t,focus) {
    if (!t || !t.isConnected) return;
    if (t===body || t===main) scrollTo({top:0,behavior:'instant'});
    else t.scrollIntoView({block:'start',behavior:'instant'});
    if (focus && t!==body) t.focus({preventScroll:true});
    lastY=Math.max(0,scrollY);
    showHeader();
    active();
  }
  function reveal(t) {
    if (!t) return;
    const s=t.closest('main > section.section');
    if (slides) {
      if (s) show(sections.indexOf(s));
      else if (t===body || t===main) show(0);
    }
    if (t.closest('.term-entry[hidden]')) {search.value='';filter();}
    for (let el=t.parentElement;el;el=el.parentElement) if (el.tagName==='DETAILS') el.open=true;
    t.closest('.widget')?.dispatchEvent(new CustomEvent('atlas:reveal',{detail:{target:t}}));
  }
  function setMode(value,initial=false) {
    const toSlides=value==='slides';
    if (!initial && slides===toSlides) return;
    const t=getTarget(location.hash);
    let current=sections[index] ?? sections[0];
    const visible=t && t.closest('.section')===current && t.getBoundingClientRect().bottom>=headerH && t.getBoundingClientRect().top<innerHeight;
    if (initial && t?.closest('.section')) current=t.closest('.section');
    const dest=visible ? t : index===0 && scrollY<1 ? body : current;
    slides=toSlides;
    doc.classList.toggle('slides',slides);
    modes.forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.mode===value)));
    show(sections.indexOf(current));
    if (!initial) {
      if (slides && dest!==body && location.hash!=='#'+dest.id) history.replaceState(null,'','#'+dest.id);
      scrollToTarget(dest,false);
    }
  }
  modes.forEach(b=>b.addEventListener('click',()=>setMode(b.dataset.mode)));
  document.addEventListener('click',event=>{
    const a=event.target.closest('a[href^="#"]');
    if (!a || event.defaultPrevented || event.button!==0 || event.altKey || event.ctrlKey || event.shiftKey || event.metaKey) return;
    if (main.inert) menu(false);
    // Changing slide updates both pager hrefs. Let this click finish using
    // its original target before the hashchange handler updates the pager.
    if (pager.contains(a) && a.hash!==location.hash) return;
    const t=getTarget(a.hash);
    reveal(t);
    if (a.hash===location.hash) { event.preventDefault();scrollToTarget(t,true); }
  },{signal});
  function followHash() {
    if (main.inert) menu(false);
    const t=getTarget(location.hash);
    reveal(t);
    if (location.hash || slides) scrollToTarget(t,true);
  }
  addEventListener('hashchange',followHash,{signal});
  document.addEventListener('keydown',event=>{
    if (event.defaultPrevented || event.isComposing) return;
    if (main.inert) {
      if (event.key==='Escape') {event.preventDefault();menu(false,true);}
      if (event.key==='Tab') {
        const first=nav[0], last=toggle;
        if (event.shiftKey && event.target===first) {event.preventDefault();last.focus();}
        if (!event.shiftKey && event.target===last) {event.preventDefault();first.focus();}
      }
      return;
    }
    if (!slides || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
        event.target.closest('input,select,textarea,[contenteditable],.widget,[role=slider]')) return;
    const j=event.key==='ArrowRight' ? index+1 : event.key==='ArrowLeft' ? index-1 : -1;
    if (j>=0 && j<sections.length) {
      event.preventDefault();
      show(j);
      if (location.hash==='#'+sections[j].id) scrollToTarget(sections[j],true);
      else location.hash=sections[j].id;
    }
  },{signal});
  const legend=[...sidebar.querySelectorAll('.legend-item')];
  function emphasize() {
    legend.forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.sem===highlight)));
    for (const el of main.querySelectorAll('[data-sem]')) el.classList.toggle('is-emphasized',el.dataset.sem===highlight);
  }
  for (const b of legend) {
    b.disabled=false;
    b.addEventListener('click',()=>{
      highlight=highlight===b.dataset.sem ? null : b.dataset.sem;
      emphasize();
      if (main.inert) menu(false,true);
    });
  }
  const lookup=new Map(terms.map(t=>[t.dataset.concept,t]));
  window.Atlas=Object.freeze({
    termLink(key,label) {
      const t=lookup.get(key);
      if (!t) throw new Error('Unknown concept '+key);
      const a=document.createElement('a');
      a.className='term-link';a.dataset.term=key;a.href='#'+t.id;
      a.textContent=label || t.querySelector('h3').textContent;
      return a;
    },
    emphasize
  });
  // Only the active edition owns IDs, global listeners and widget instances.
  function switchLanguage() {
    const target=getTarget(location.hash), section=sections[index];
    const visible=target?.closest('.section')===section &&
      target.getBoundingClientRect().bottom>=headerH && target.getBoundingClientRect().top<innerHeight;
    const id=visible ? target.id : index===0 && scrollY<1 ? 'top' : section.id;
    const lang=alternate.dataset.edition;
    const replacement=alternate.content.firstElementChild;
    for (const control of layout.querySelectorAll('.widget input[id], .widget select[id], .widget textarea[id]')) {
      const field=alternate.content.getElementById(control.id);
      if (field && field.type===control.type && control.type!=='file') {
        if (control.type==='checkbox' || control.type==='radio') field.checked=control.checked;
        else field.value=control.value;
      }
    }
    lifecycle.abort();
    observer?.disconnect();
    alternate.dataset.edition=doc.lang;
    layout.replaceWith(replacement);
    alternate.content.append(original);
    doc.lang=lang;
    document.title=replacement.querySelector('h1').textContent;
    document.querySelector('meta[name=description]').content=replacement.querySelector('.hero p').textContent;
    mountAtlas(startWidgets,{id,section:section.id,slides,highlight});
  }
  for (const button of header.querySelectorAll('[data-language]')) {
    if (button.dataset.language!==doc.lang) button.addEventListener('click',switchLanguage);
  }
  measure();
  if (resume) {
    const target=document.getElementById(resume.id) ?? document.getElementById(resume.section);
    const hash='#'+target.id;
    if (hash!==location.hash && (location.hash || target!==body)) history.replaceState(null,'',hash);
    setMode(resume.slides?'slides':'linear',true);
    highlight=resume.highlight;
    emphasize();
    startWidgets();
    reveal(target);
    scrollToTarget(target,false);
    header.querySelector('[data-language][aria-pressed=true]').focus({preventScroll:true});
  } else {
    setMode(body.dataset.defaultMode,true);
    if (location.hash) addEventListener('DOMContentLoaded',followHash,{once:true,signal});
    startWidgets();
  }
}
