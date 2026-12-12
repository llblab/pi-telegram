// Shared by standalone models and mounted Atlas widgets.
function widgetAPI(root,shared) {
  function bind(render) {
    const controls=[...root.querySelectorAll('input,select,textarea')];
    const fields=[...root.querySelectorAll('fieldset[disabled]')];
    function update() {
      const state=Object.create(null);
      for (const el of controls) {
        const key=el.name || el.id;
        if (!key || (el.type==='radio' && !el.checked)) continue;
        state[key]=el.type==='checkbox'?el.checked:
          el.type==='number' || el.type==='range'?el.valueAsNumber:el.value;
      }
      render(state);
      shared?.emphasize();
    }
    update();
    fields.forEach(el=>el.disabled=false);
    root.addEventListener('input',update);
    root.querySelector('[data-reset]')?.addEventListener('click',()=>{
      for (const el of controls) {
        if (el.type==='checkbox' || el.type==='radio') el.checked=el.defaultChecked;
        else if (el.tagName==='SELECT') el.selectedIndex=Math.max(0,[...el.options].findIndex(o=>o.defaultSelected));
        else if (el.type!=='file') el.value=el.defaultValue;
      }
      update();
    });
    return update;
  }
  return Object.freeze({...shared,bind});
}
