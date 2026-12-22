// A small line-based highlighter: comments, strings, numbers, keywords. It never changes the text, only cuts it into tokens.

const words = (text) => new Set(text.split(' '));
const JS = words('as async await break case catch class const continue debugger default delete do else enum export extends false finally for from function get if implements import in instanceof interface let new null of private protected public readonly return satisfies set static super switch this throw true try type typeof undefined var void while with yield');
const C_LIKE = { line: ['//'], block: ['/*', '*/'], quotes: ['"', "'"] };
const HASH = { line: ['#'], quotes: ['"', "'"] };

const LANGUAGES = {
  js: { ...C_LIKE, quotes: ['"', "'", '`'], long: ['`'], keywords: JS },
  java: { ...C_LIKE, long: ['"""'], keywords: words('abstract as async await base bool boolean break byte case catch char class const continue data decimal default delegate do double else enum event extends extern false final finally fixed float for foreach fun get goto if implements import in init instanceof int interface internal is lock long namespace native new null object open operator out override package params private protected public readonly record ref return sealed set short sizeof static string struct super switch synchronized this throw throws transient true try typeof uint ulong using val var virtual void volatile when where while yield') },
  c: { ...C_LIKE, line: ['//'], keywords: words('auto bool break case catch char class const constexpr continue default delete do double else enum explicit extern false float for friend goto if inline int long namespace new noexcept nullptr operator private protected public register return short signed sizeof static struct switch template this throw true try typedef typename union unsigned using virtual void volatile while NULL #include #define #if #ifdef #ifndef #else #endif #pragma') },
  go: { ...C_LIKE, quotes: ['"', '`', "'"], long: ['`'], keywords: words('break case chan const continue default defer else error fallthrough false for func go goto if import interface int map nil package range return select string struct switch true type var bool byte float64 int64') },
  rust: { ...C_LIKE, quotes: ['"'], keywords: words('as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while') },
  php: { ...C_LIKE, line: ['//', '#'], keywords: words('abstract array as break case catch class clone const continue declare default do echo else elseif extends false final finally fn for foreach function global if implements include instanceof interface isset match namespace new null private protected public readonly require require_once return static string switch throw trait true try use var void while yield') },
  python: { ...HASH, long: ['"""', "'''"], keywords: words('False None True and as assert async await break case class continue def del elif else except finally for from global if import in is lambda match nonlocal not or pass raise return self try while with yield') },
  ruby: { ...HASH, keywords: words('alias and begin break case class def do else elsif end ensure false for if in module next nil not or redo require rescue retry return self super then true undef unless until when while yield') },
  shell: { ...HASH, needSpace: true, keywords: words('case cd do done echo elif else esac exit export fi for function if in local read return set shift source then trap unset until while') },
  yaml: { ...HASH, needSpace: true, key: /^(\s*(?:- )?)([\w./@-]+|"[^"]*"|'[^']*')(?=\s*:(\s|$))/, keywords: words('true false null yes no on off') },
  toml: { ...HASH, long: ['"""', "'''"], key: /^(\s*)([\w.-]+)(?=\s*=)/, keywords: words('true false') },
  json: { ...C_LIKE, quotes: ['"'], key: /^(\s*(?:\{\s*)?)("(?:[^"\\]|\\.)*")(?=\s*:)/, keywords: words('true false null') },
  css: { ...C_LIKE, line: [], key: /^(\s*)([\w-]+)(?=\s*:\s)/, keywords: words('@media @import @layer @supports @container @keyframes @font-face @theme @apply !important') },
  scss: { ...C_LIKE, key: /^(\s*)([$\w-]+)(?=\s*:\s)/, keywords: words('@media @import @use @include @mixin @extend @if @else @each @return !important !default') },
  sql: { line: ['--'], block: ['/*', '*/'], quotes: ["'", '"'], anyCase: true, keywords: words('add all alter and as asc begin between by case check column commit constraint create cross database default delete desc distinct drop else end exists foreign from full function group having if in index inner insert into is join key left like limit not null on or order outer primary references returning right rollback select set table then transaction union unique update using values view when where with') },
  html: { markup: true, block: ['<!--', '-->'] },
  text: {},
};
const BY_EXTENSION = {
  js: 'js mjs cjs jsx ts mts cts tsx vue svelte astro', java: 'java cs kt kts swift scala dart groovy gradle', c: 'c h cc cpp cxx hpp hh m mm ino glsl hlsl shader',
  go: 'go', rust: 'rs', php: 'php', python: 'py pyi', ruby: 'rb rake gemspec', shell: 'sh bash zsh fish env dockerfile makefile mk ps1', yaml: 'yml yaml',
  toml: 'toml ini cfg conf editorconfig properties', json: 'json jsonc json5 webmanifest', css: 'css', scss: 'scss sass less', sql: 'sql', html: 'html htm xml svg xaml csproj props targets plist',
};
const EXTENSIONS = new Map(Object.entries(BY_EXTENSION).flatMap(([lang, list]) => list.split(' ').map((e) => [e, lang])));

export function languageOf(path) {
  const name = path.split('/').at(-1).toLowerCase();
  return EXTENSIONS.get(name) ?? EXTENSIONS.get(name.split('.').at(-1)) ?? 'text';
}

/**
 * Cuts one line into [kind, text] tokens; kind is '', 'k' keyword, 's' string, 'c' comment or 'n' number.
 * `state` is the closing mark of a comment or string that began on an earlier line, or null. Returns { tokens, state }.
 */
export function tokenize(text, lang, state = null) {
  const rules = LANGUAGES[lang];
  const tokens = [];
  const push = (kind, part) => {
    if (!part) return;
    if (tokens.length && tokens.at(-1)[0] === kind) tokens.at(-1)[1] += part; else tokens.push([kind, part]);
  };
  let i = 0;
  if (state) {
    const end = text.indexOf(state.close);
    if (end === -1) { push(state.kind, text); return { tokens, state }; }
    i = end + state.close.length;
    push(state.kind, text.slice(0, i));
    state = null;
  } else if (rules.block?.[0] === '/*' && /^\s*\*(\s|\/|$)/.test(text)) {
    // The hunk may begin inside a block comment; its lines usually start with a star.
    push('c', text);
    return { tokens, state: null };
  } else if (rules.key) {
    const m = rules.key.exec(text);
    if (m) { push('', m[1]); push('k', m[2]); i = m[0].length; }
  }

  while (i < text.length) {
    const rest = text.startsWith.bind(text);
    const comment = rules.line?.find((mark) => rest(mark, i));
    if (comment && !(rules.needSpace && i > 0 && !/\s/.test(text[i - 1])) && !(comment === '//' && text[i - 1] === ':')) {
      push('c', text.slice(i));
      break;
    }
    const block = rules.block && rest(rules.block[0], i);
    const long = !block && rules.long?.find((mark) => rest(mark, i));
    if (block || long) {
      const open = block ? rules.block[0] : long;
      const close = block ? rules.block[1] : long;
      const kind = block ? 'c' : 's';
      let end = text.indexOf(close, i + open.length);
      while (long && end > 0 && text[end - 1] === '\\') end = text.indexOf(close, end + 1);
      if (end === -1) { push(kind, text.slice(i)); state = { close, kind }; break; }
      push(kind, text.slice(i, end + close.length));
      i = end + close.length;
      continue;
    }
    if (rules.markup) {
      const tag = /^<\/?[\w:.-]+|^\/?>/.exec(text.slice(i)) ?? /^"[^"]*"/.exec(text.slice(i));
      const step = tag ? tag[0].length : 1;
      push(tag ? (tag[0][0] === '"' ? 's' : 'k') : '', text.slice(i, i + step));
      i += step;
      continue;
    }
    if (rules.quotes?.includes(text[i])) {
      let end = i + 1;
      while (end < text.length && text[end] !== text[i]) end += text[end] === '\\' ? 2 : 1;
      // An apostrophe without a partner is not a string (a Rust lifetime, plain words).
      if (end >= text.length && text[i] === "'") { push('', text[i]); i += 1; continue; }
      push('s', text.slice(i, end + 1));
      i = end + 1;
      continue;
    }
    const word = /^[@#!]?[\p{L}_$][\p{L}\p{N}_$]*|^[@#!]\w[\w-]*/u.exec(text.slice(i, i + 200));
    if (word) {
      const name = rules.anyCase ? word[0].toLowerCase() : word[0];
      push(rules.keywords?.has(name) && text[i - 1] !== '.' ? 'k' : '', word[0]);
      i += word[0].length;
      continue;
    }
    const number = rules.keywords && /^\d[\w.]*/.exec(text.slice(i, i + 100));
    if (number) { push('n', number[0]); i += number[0].length; continue; }
    push('', text[i]);
    i += 1;
  }
  return { tokens, state };
}

/** Tokens for every line of a hunk. Old and new lines are separate texts, so each side has its own state. */
export function highlight(lines, lang) {
  let before = null;
  let after = null;
  return lines.map(([type, text]) => {
    const result = tokenize(text, lang, type === '-' ? before : after);
    if (type !== '+') before = result.state;
    if (type !== '-') after = result.state;
    return result.tokens;
  });
}
