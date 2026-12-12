---
type: Section
title: Сборка с нуля
x-atlas-blocks:
  Публикуемый файл: action
---

Понадобится Node.js 22 или новее. Выполняйте команды из каталога навыка. Парсеры уже входят в пакет, сеть для сборки не нужна.

### 1. Создать чистый проект

```sh
node scripts/atlas.mjs init ./guide --lang ru --title "Кеширование"
```

Команда создаст три файла с короткими заготовками. Замените текст в `index.md`, `overview/index.ru.md` и `overview/core.ru.md`. Общая тема оформления сохранится. Тексты и [виджеты](../concepts/widget.ru.md) этого руководства в проект не копируются. Существующий непустой каталог останется нетронутым.

### 2. Проверить и собрать

```sh
node scripts/atlas.mjs build ./guide --strict -o ./guide.html
```

`build` уже включает проверки. Чтобы проверить без записи файла, используйте `check`. С флагом `--strict` даже неиспользуемая категория или термин без упоминаний остановят команду. Для обработки результата программой добавьте `--json`.

### 3. Найти нужный файл

```sh
node scripts/atlas.mjs inspect ./example --find shell --json
node scripts/atlas.mjs inspect ./example --suggest
```

По идентификатору понятия можно узнать путь к файлу, связи и адреса упоминаний. Подсказки указывают на возможные пропуски ссылок. Сверьте смысл в контексте. Если сборка не удалась, добавьте `--json`, чтобы увидеть код ошибки и совет по исправлению.

### 4. Пересобрать этот пример

```sh
node scripts/atlas.mjs build ./example
```

Без `-o` [сборщик](../concepts/compiler.ru.md) пишет `index.html` в каталог проекта. Откройте `example/index.html` в браузере. Чтобы перейти с английского на русский, выберите RU в шапке.

### 5. Как оставить Markdown в проекте и опубликовать только сайт

Храните редактируемый проект и собранный `index.html` в `packages/app/wiki/`. Чтобы из атласа можно было открыть соответствующие файлы на GitHub, укажите источник один раз в метаданных корневого `index.md`:

```yaml
x-atlas-source:
  repo: owner/project
  ref: main
  folder: packages/app/wiki
```

Если навык хранится в `.agents/skills/`, из корня репозитория выполните:

```sh
node .agents/skills/semantic-atlas/scripts/atlas.mjs build packages/app/wiki --strict
node .agents/skills/semantic-atlas/scripts/atlas.mjs pages packages/app/wiki --mount app -o ../site-preview
node .agents/skills/semantic-atlas/scripts/atlas.mjs workflow packages/app/wiki --mount app
```

Последняя команда покажет workflow. Проверьте его перед добавлением `--write`. После отдельного разрешения на публикацию workflow обновит `app/index.html` в ветке `gh-pages`. В настройках Pages выберите корень этой ветки. Сайту не нужны исходники для работы. Перед запуском сверьтесь с [инструкцией GitHub](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site) и файлом `references/github-pages.md` в навыке.

### Публикуемый файл

Для чтения передайте один HTML. Для последующих правок сохраните рядом исходный [проект OKF](../concepts/okf.ru.md) и версию навыка. Исправления прямо в сгенерированном HTML исчезнут при следующей сборке.
