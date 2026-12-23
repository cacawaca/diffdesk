# diffdesk

![diffdesk: принять, отменить или прокомментировать правки агента](docs/cover.svg)

**ИИ-агент изменил 14 файлов. diffdesk показывает все правки на одной локальной странице: каждую можно оставить, отменить или прокомментировать.**

[English version](README.md)

Запустите в git-репозитории, пока агент работает или когда он закончил:

![Страница проверки: слева предупреждения, справа каждая правка с кнопками Keep, Undo и Comment](docs/screenshot.png)

```console
$ npx github:cacawaca/diffdesk
diffdesk  http://127.0.0.1:52514/nGk0v3mXo8…/
Stop with Ctrl+C.
```

Страница откроется в браузере и будет сама обновляться вслед за файлами. `j` переходит к следующей правке, дальше выбор за вами:

- **Keep** (`a`): просмотрено, правка сворачивается. Если агент потом её изменит, она появится снова.
- **Undo** (`u`): убрать из файла только эту правку. `z` вернёт её обратно.
- **Comment** (`c`): замечание к правке или к строкам, которые вы выделили мышью по номерам.

В конце `p` собирает одно сообщение для агента:

````text
I reviewed your changes. Please address this comment.

src/http/limits.js:12-14
```diff
+  const limit = config.limits[key.split(':')[0]] ?? config.rate;
+  const bucket = buckets.get(key) ?? { tokens: limit, at: now };
+  const refill = ((now - bucket.at) / 60000) * limit;
```
Неизвестный префикс должен давать ошибку, а не молча брать общий лимит.

I also undid the change below in the working tree. Do not bring it back unless I ask. If other code depends on it, adjust that code.

- test/session.test.js (deletion, the file is back)
````

Нужны Node.js 20 или новее и git. Без зависимостей, без сети, без регистрации. Интерфейс на английском, комментарии пишите на любом языке.

## Что легко пропустить

Список «Look here first» собирает то, что теряется в длинном диффе: удалённые и пропущенные тесты, `.only`, меньше проверок в тестах, новые, удалённые и изменённые зависимости, изменённые скрипты тестов и установки в `package.json`, правки CI и `|| true` в них, файлы с доступами и секретами, отключённые проверки линтера и типов, удалённые файлы, новые исполняемые файлы. Если агент снова внёс правку, которую вы отменили, она тоже помечается. Это факты о диффе, а не оценка: пустой список не значит, что код верный.

Правки одних пробелов и lock-файлы свёрнуты. В Python и YAML отступы имеют смысл, поэтому там они открыты.

## Безопасна ли отмена

- Отменяется ровно выбранная правка, иначе будет отказ. Если файл на диске хоть на байт отличается от показанного, ничего не записывается.
- Перед каждой записью старый файл копируется в `.git/diffdesk/backups`. Restore возвращает те же байты. Если файл успели изменить после отмены, Restore сначала спросит и сохранит копию новой версии.
- Концы строк, отсутствие перевода строки в конце и другие кодировки не меняются.
- Индекс git не трогается никогда. Если отменённая на диске правка осталась в индексе, страница об этом скажет.

## Параметры

| Параметр | Что делает |
| :- | :- |
| `--base main` | показать и то, что закоммичено после ответвления от `main` |
| `--wait` | после «Finish review» напечатать сообщение в stdout и завершиться |
| `--out review.md` | куда пишет «Save to file» |
| `--port 4000`, `--no-open` | постоянный порт, не открывать браузер |
| `--json`, `--prompt` | напечатать правки с предупреждениями или собранные комментарии, без страницы |
| `-C <папка>` | работать в другой папке |

С `--wait` агент может сам попросить о проверке. Добавьте в `CLAUDE.md` или `AGENTS.md`: «Когда закончишь задачу, запусти `npx github:cacawaca/diffdesk --wait` в фоне и сделай то, что он напечатает».

Все клавиши показывает `?`. Они работают и в русской раскладке. Коды выхода: 0 всё в порядке, 2 неверные параметры, нет git-репозитория или ошибка git.

## Кто может открыть страницу

Только программы на вашем компьютере, которые знают случайный адрес. Сервер слушает 127.0.0.1, проверяет `Host` и `Origin`, принимает изменения только от своей страницы и показывает содержимое файлов как текст, а не как HTML.

## Ограничения

- Сравнение идёт с последним коммитом, а не с началом работы агента. Если у вас уже были правки, нажмите «Keep all» до запуска агента, и выделяться будут только новые.
- Правки проверяются, когда они уже на диске. Помешать агенту писать в файлы diffdesk не может.
- По одной отменяются только правки в тексте. Двоичные и новые файлы, а также переименования отменяются целиком; ссылки, подмодули и файлы с конфликтом слияния только показываются. Файлы за фильтром git, например LFS, можно отменить только целиком.
- Если две правки зависят друг от друга, после отмены одной код может сломаться. Запустите тесты.
- Редактор с несохранённым текстом того же файла узнает об отмене, только когда перечитает файл.
- Подсветка синтаксиса простая, в необычном коде она иногда ошибается.

**Похожее:** [difit](https://github.com/yoshiko-pg/difit), известный просмотрщик с комментариями. Он лучше подходит для коммитов и pull request и знает больше языков, но отмена правок в его документации не описана. Для VS Code есть расширения, где правки принимают и отклоняют прямо в редакторе, например [hunkwise](https://github.com/molon/hunkwise).

## Лицензия

<!-- family -->
## Другие инструменты

Маленькие, без зависимостей, каждый делает одно дело.

| | |
| :- | :- |
| **Экономия токенов** | [bigreads](https://github.com/cacawaca/bigreads) · [cachebreak](https://github.com/cacawaca/cachebreak) · [codeskim](https://github.com/cacawaca/codeskim) · [ctxbill](https://github.com/cacawaca/ctxbill) · [jsonslim](https://github.com/cacawaca/jsonslim) · [schemabrief](https://github.com/cacawaca/schemabrief) · [abbench](https://github.com/cacawaca/abbench) |
| **Дизайн** | [a11ypeek](https://github.com/cacawaca/a11ypeek) · [contrastfix](https://github.com/cacawaca/contrastfix) · [darkgap](https://github.com/cacawaca/darkgap) · [design-direction](https://github.com/cacawaca/design-direction) · [huekit](https://github.com/cacawaca/huekit) · [offgrid](https://github.com/cacawaca/offgrid) · [sloplook](https://github.com/cacawaca/sloplook) · [spriteproof](https://github.com/cacawaca/spriteproof) |
| **Безопасность** | [hiddenink](https://github.com/cacawaca/hiddenink) · [redactpipe](https://github.com/cacawaca/redactpipe) · [skillguard](https://github.com/cacawaca/skillguard) · [staylane](https://github.com/cacawaca/staylane) |
| **Код и агенты** | [shiftbook](https://github.com/cacawaca/shiftbook) · [agentsync](https://github.com/cacawaca/agentsync) · [envgap](https://github.com/cacawaca/envgap) · [ghostimport](https://github.com/cacawaca/ghostimport) · [handoff](https://github.com/cacawaca/handoff) · [lazyscan](https://github.com/cacawaca/lazyscan) · [realapi](https://github.com/cacawaca/realapi) · [truexit](https://github.com/cacawaca/truexit) · [winwise](https://github.com/cacawaca/winwise) |
| **Разработка ИИ-приложений** | [anytoken](https://github.com/cacawaca/anytoken) · [fakellm](https://github.com/cacawaca/fakellm) · [jsonmend](https://github.com/cacawaca/jsonmend) · [mcpcheck](https://github.com/cacawaca/mcpcheck) · [mdchunk](https://github.com/cacawaca/mdchunk) · [minieval](https://github.com/cacawaca/minieval) · [sturdyfetch](https://github.com/cacawaca/sturdyfetch) |
| **Тексты и данные** | [csvpeek](https://github.com/cacawaca/csvpeek) · [deslop](https://github.com/cacawaca/deslop) · [i18ngap](https://github.com/cacawaca/i18ngap) · [keepaccents](https://github.com/cacawaca/keepaccents) · [readmeproof](https://github.com/cacawaca/readmeproof) · [texttraps](https://github.com/cacawaca/texttraps) · [srtcheck](https://github.com/cacawaca/srtcheck) |
<!-- /family -->

MIT
