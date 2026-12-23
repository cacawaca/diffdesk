# diffdesk

![diffdesk: Keep, undo or comment on every change an agent made](docs/cover.svg)

**Your coding agent changed 14 files. diffdesk shows you every change on one local page, and you keep it, undo it or comment on it.**

[Русская версия](README.ru.md)

Run it in a git repository, during or after the agent's work:

![The review page: warnings on the left, every change with Keep, Undo and Comment on the right](docs/screenshot.png)

```console
$ npx github:cacawaca/diffdesk
diffdesk  http://127.0.0.1:52514/nGk0v3mXo8…/
Stop with Ctrl+C.
```

The page opens in your browser and follows the files as they change. Press `j` for the next change, then:

- **Keep** (`a`) marks it as reviewed and folds it away. If the agent edits it later, it comes back.
- **Undo** (`u`) takes this one change out of the file. `z` puts it back.
- **Comment** (`c`) writes a note on the change, or on lines you drag over.

At the end, `p` gives you one message for the agent:

````text
I reviewed your changes. Please address this comment.

src/http/limits.js:12-14
```diff
+  const limit = config.limits[key.split(':')[0]] ?? config.rate;
+  const bucket = buckets.get(key) ?? { tokens: limit, at: now };
+  const refill = ((now - bucket.at) / 60000) * limit;
```
An unknown prefix should fail, not fall back silently.

I also undid the change below in the working tree. Do not bring it back unless I ask. If other code depends on it, adjust that code.

- test/session.test.js (deletion, the file is back)
````

Needs Node.js 20 or newer and git. No dependencies, no network, no account.

## What it helps you notice

"Look here first" lists changes that are easy to miss in a long diff: deleted, skipped or `.only` tests, fewer assertions, new, removed or changed dependencies, changed test and install scripts in `package.json`, CI files and `|| true` in them, files with access settings or secrets, disabled lint and type checks, deleted files, new executable files. A change you undid that the agent made again is marked too. These are facts about the diff, not a verdict: an empty list does not mean that the code is right.

White-space changes and lock files are folded. In Python and YAML, where indentation has a meaning, they stay open.

## Is Undo safe?

- It reverts the chosen change or refuses. If the file on disk is not byte for byte the one you were shown, nothing is written.
- Before every write, the old file is copied to `.git/diffdesk/backups`. Restore brings back the same bytes. If the file was edited after the undo, Restore asks first and backs up the newer version too.
- Line endings, a missing final newline and other encodings stay as they are.
- Your index is never touched. If a change is still staged after you undid it on disk, the page says so.

## Options

| Option | Effect |
| :- | :- |
| `--base main` | also show what was committed since the branch left `main` |
| `--wait` | print the message to stdout when you press "Finish review", then exit |
| `--out review.md` | where "Save to file" writes |
| `--port 4000`, `--no-open` | fixed port, no browser |
| `--json`, `--prompt` | print the changes with warnings, or your comments so far; no page |
| `-C <folder>` | use another folder |

`--wait` lets the agent ask for the review itself. Put this in your `CLAUDE.md` or `AGENTS.md`: "When you finish a task, run `npx github:cacawaca/diffdesk --wait` in the background and follow what it prints."

Press `?` on the page for all keys. They also work with a Russian or other non-Latin keyboard layout. Exit codes: 0 ok, 2 bad usage, no git repository, or git failed.

## Who can reach the page

Only programs on your computer that know the random address. The server listens on 127.0.0.1, checks `Host` and `Origin`, accepts writes only from its own page, and shows file contents as text, never as HTML.

## Limits

- It compares with the last commit, not with the start of the agent's session. If you already had changes, press "Keep all" before the agent starts; then only new ones stand out.
- Changes are reviewed after they are on disk. diffdesk does not stop an agent from writing.
- Undo a single change only in text. Binary files, new files and renames are undone as a whole; links, submodules and files in a merge conflict are only shown. Files behind a git filter such as LFS can be undone only as a whole.
- "Undo" of two changes that depend on each other can leave code that does not run. Run your tests afterwards.
- An editor with unsaved text in the same file does not know about the undo until it reloads.
- Syntax colours come from a small built-in highlighter and are sometimes wrong in unusual code.

**Related:** [difit](https://github.com/yoshiko-pg/difit) is an established viewer with comments. Use it to read commits and pull requests, or for more languages; its documentation describes no way to undo a change. In VS Code there are extensions that accept or discard changes inside the editor, for example [hunkwise](https://github.com/molon/hunkwise).

<!-- family -->
## More tools

Small, no dependencies, one job each.

| | |
| :- | :- |
| **Saving tokens** | [bigreads](https://github.com/cacawaca/bigreads) · [cachebreak](https://github.com/cacawaca/cachebreak) · [codeskim](https://github.com/cacawaca/codeskim) · [ctxbill](https://github.com/cacawaca/ctxbill) · [jsonslim](https://github.com/cacawaca/jsonslim) · [schemabrief](https://github.com/cacawaca/schemabrief) · [abbench](https://github.com/cacawaca/abbench) |
| **Design** | [a11ypeek](https://github.com/cacawaca/a11ypeek) · [contrastfix](https://github.com/cacawaca/contrastfix) · [darkgap](https://github.com/cacawaca/darkgap) · [design-direction](https://github.com/cacawaca/design-direction) · [huekit](https://github.com/cacawaca/huekit) · [offgrid](https://github.com/cacawaca/offgrid) · [sloplook](https://github.com/cacawaca/sloplook) · [spriteproof](https://github.com/cacawaca/spriteproof) |
| **Safety** | [hiddenink](https://github.com/cacawaca/hiddenink) · [redactpipe](https://github.com/cacawaca/redactpipe) · [skillguard](https://github.com/cacawaca/skillguard) · [staylane](https://github.com/cacawaca/staylane) |
| **Code and agents** | [shiftbook](https://github.com/cacawaca/shiftbook) · [agentsync](https://github.com/cacawaca/agentsync) · [envgap](https://github.com/cacawaca/envgap) · [ghostimport](https://github.com/cacawaca/ghostimport) · [handoff](https://github.com/cacawaca/handoff) · [lazyscan](https://github.com/cacawaca/lazyscan) · [realapi](https://github.com/cacawaca/realapi) · [truexit](https://github.com/cacawaca/truexit) · [winwise](https://github.com/cacawaca/winwise) |
| **Building AI apps** | [anytoken](https://github.com/cacawaca/anytoken) · [fakellm](https://github.com/cacawaca/fakellm) · [jsonmend](https://github.com/cacawaca/jsonmend) · [mcpcheck](https://github.com/cacawaca/mcpcheck) · [mdchunk](https://github.com/cacawaca/mdchunk) · [minieval](https://github.com/cacawaca/minieval) · [sturdyfetch](https://github.com/cacawaca/sturdyfetch) |
| **Text and data** | [csvpeek](https://github.com/cacawaca/csvpeek) · [deslop](https://github.com/cacawaca/deslop) · [i18ngap](https://github.com/cacawaca/i18ngap) · [keepaccents](https://github.com/cacawaca/keepaccents) · [readmeproof](https://github.com/cacawaca/readmeproof) · [texttraps](https://github.com/cacawaca/texttraps) · [srtcheck](https://github.com/cacawaca/srtcheck) |
<!-- /family -->

## License

MIT
