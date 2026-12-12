const choices = document.documentElement.lang === 'ru' ? {
  explain: [
    ['Короткий ответ в чате','Показать, что стало происходить при повторном чтении, и назвать проверенный сценарий.'],
    ['Разбор в чате','Сопоставить чтение до и после изменения. Разобрать попадание, промах, сброс после записи и пределы тестов.']
  ],
  model: [
    ['Один HTML с моделью','Дать изменить число повторных запросов и увидеть, сколько обращений к хранилищу экономит кеш при заданных допущениях.'],
    ['Один HTML с несколькими сценариями','Добавить ограничение размера, вытеснение и запись. Подписать допущения и показать, как они влияют на результат.']
  ],
  atlas: [
    ['Компактный HTML и исходники OKF','Связать короткие разделы о чтении и сбросе, отметить правила и проверки, дать определения и обратные ссылки.'],
    ['Подробный HTML и исходники OKF','Добавить сценарии вытеснения, модель, сравнение стратегий и границы проверенного. Сохранить навигацию и связанные определения.']
  ],
  markdown: [
    ['Структурированный Markdown','Оставить в ответе краткий план, пояснения и определения. Явное ограничение формата исключает HTML.'],
    ['Подробный Markdown','Включить механизм, таблицу сценариев, допущения и глоссарий. Интерактивные состояния показать на отдельных примерах.']
  ]
} : {
  explain: [
    ['Short chat reply','Describe what changed on the second read and name the scenario the test covered.'],
    ['Detailed chat reply','Compare reads before and after the change. Explain hits, misses, invalidation after a write and the limits of the tests.']
  ],
  model: [
    ['One HTML model','Let readers vary the number of repeated requests and see how many calls the cache saves under the stated assumptions.'],
    ['One HTML file with several scenarios','Add a size limit, eviction and writes. State the assumptions and show how they affect the result.']
  ],
  atlas: [
    ['Compact HTML guide and OKF sources','Link short sections on reads and invalidation. Mark rules and checks, then add definitions and backlinks.'],
    ['Detailed HTML guide and OKF sources','Add eviction scenarios, a model, a comparison of strategies and the limits of the tests. Keep navigation and linked definitions.']
  ],
  markdown: [
    ['Structured Markdown','Include a short outline, explanations and definitions in the reply. The format constraint rules out HTML.'],
    ['Detailed Markdown','Explain the mechanism and assumptions. Include a scenario table and a glossary. Use separate examples to illustrate interactive states.']
  ]
};
atlas.bind(({'route-request':request,'route-depth':deep})=>{
  const [title,body] = choices[request][Number(deep)];
  root.querySelector('h3').textContent=title;
  root.querySelector('.route-answer p').textContent=body;
});
