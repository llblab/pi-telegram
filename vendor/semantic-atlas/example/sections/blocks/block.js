const ru=document.documentElement.lang==='ru';
const examples=ru ? {
  principle:['Повторное чтение','Пока запись актуальна, повторный запрос того же ключа получает значение из кеша.'],
  action:['Сброс после записи','После изменения значения удалите старую запись из кеша по тому же ключу.'],
  test:['Проверка свежести','Измените значение и прочитайте его снова. Сравните результат с последней записью.']
} : {
  principle:['Repeated reads','While the entry is fresh, a second request for the same key reads the cached value.'],
  action:['Invalidate after a write','When a value changes, remove the old entry for that key from the cache.'],
  test:['Check freshness','Change the value and read it again. Compare the result with the last value written.']
};
const role=root.querySelector('#example-role'), tone=root.querySelector('#example-tone');
const input=root.querySelector('#example-heading'), preview=root.querySelector('.preview');
const code=root.querySelector('code'), copy=root.querySelector('[data-copy]');
atlas.bind(()=>{
  const [defaultHeading,text]=examples[role.value];
  input.placeholder=defaultHeading;
  const heading=input.value.trim() || defaultHeading;
  const markdown=heading.replace(/[\\`*_{}[\]()#+.!<>~&|]/g,'\\$&');
  preview.dataset.sem=role.value;
  preview.dataset.tone=tone.value;
  preview.querySelector('.tag').textContent=role.selectedOptions[0].textContent;
  preview.querySelector('h3').textContent=heading;
  preview.querySelector('p').textContent=text;
  code.textContent=['---','type: Section',ru?'title: Кеширование':'title: Caching','x-atlas-blocks:',
    '  '+JSON.stringify(markdown)+':','    category: '+role.value,'    tone: '+tone.value,
    '---','','### '+markdown,'',text].join('\n');
  root.querySelector('[data-save]').href='data:text/markdown;charset=utf-8,'+encodeURIComponent(code.textContent+'\n');
  copy.textContent=ru?'Копировать':'Copy';
});
copy.addEventListener('click',async()=>{
  try {
    await navigator.clipboard.writeText(code.textContent);
    copy.textContent=ru?'Скопировано':'Copied';
  } catch {
    const range=document.createRange(), selection=window.getSelection();
    range.selectNodeContents(code);
    selection.removeAllRanges();
    selection.addRange(range);
    copy.textContent=ru?'Выделено для копирования':'Selected for copying';
  }
});
