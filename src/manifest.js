// Warnings for package.json, from the parsed old and new file. Lines alone miss a file that is written on one line.

const SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'overrides', 'resolutions'];
const ON_INSTALL = /^(preinstall|install|postinstall|prepare|preprepare|postprepare|prepublish)$/;
const CHECK_SCRIPT = /^(test|lint|check|typecheck|type-check|types|tsc|verify|validate|ci|audit)([:.-]|$)/;
const FAILURE_IGNORED = /(\|\||;)\s*(true|:|exit 0)\s*($|[;&)])/;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const entries = (value) => (isObject(value) ? Object.entries(value) : []);
const show = (value) => (typeof value === 'string' ? value : JSON.stringify(value)).slice(0, 60);
const list = (names) => `${names.slice(0, 3).join(', ')}${names.length > 3 ? ` and ${names.length - 3} more` : ''}`;

function parse(bytes) {
  try {
    const value = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
    return isObject(value) ? value : null;
  } catch { return null; }
}

/** A package that only moved between sections is neither new nor removed. */
function dependencies(manifest) {
  const found = new Map();
  for (const section of SECTIONS) for (const [name, version] of entries(manifest[section])) if (!found.has(name)) found.set(name, show(version));
  return found;
}

/** Returns [{ rule, weight, text, names }], or null when either side is not a JSON object. `oldBytes` is null for a new file. */
export function compareManifests(oldBytes, newBytes) {
  const before = oldBytes === null ? {} : parse(oldBytes);
  const after = parse(newBytes);
  if (!before || !after) return null;
  const found = [];
  const add = (rule, weight, text, names) => found.push({ rule, weight, text, names });

  const had = dependencies(before);
  const has = dependencies(after);
  const added = [...has.keys()].filter((name) => !had.has(name));
  const removed = [...had.keys()].filter((name) => !has.has(name));
  const changed = [...has.keys()].filter((name) => had.has(name) && had.get(name) !== has.get(name));
  if (added.length) add('dependency', 75, `New dependency: ${list(added)}`, added);
  if (removed.length) add('dependency-removed', 60, `Dependency removed: ${list(removed)}`, removed);
  if (changed.length) add('dependency-changed', 55, `Dependency changed: ${changed.length > 1 ? list(changed) : `${changed[0]} ${had.get(changed[0])} → ${has.get(changed[0])}`}`, changed);

  const oldScripts = new Map(entries(before.scripts).map(([name, value]) => [name, whole(value)]));
  const newScripts = new Map(entries(after.scripts).map(([name, value]) => [name, whole(value)]));
  for (const name of new Set([...newScripts.keys(), ...oldScripts.keys()])) {
    const old = oldScripts.get(name);
    const now = newScripts.get(name);
    if (old === now) continue;
    if (now !== undefined && FAILURE_IGNORED.test(now) && !FAILURE_IGNORED.test(old ?? '')) add('failure-ignored', 96, `A failing command is ignored in script "${name}"`, [name]);
    else if (now !== undefined && ON_INSTALL.test(name)) add('install-script', 85, `Script that runs on install: ${name}`, [name]);
    else if (old !== undefined && CHECK_SCRIPT.test(name)) add('script', 78, `Script "${name}" ${now === undefined ? 'removed' : 'changed'}`, [name]);
    // npm runs pre* and post* scripts by itself together with the script they are named after.
    else if (now !== undefined && /^(pre|post)./.test(name) && newScripts.has(name.replace(/^(pre|post)/, ''))) add('script', 78, `Script that runs by itself: ${name}`, [name]);
    else if (old !== undefined) add('script', 40, `Script "${name}" ${now === undefined ? 'removed' : 'changed'}`, [name]);
  }
  return found;
}

const whole = (value) => (typeof value === 'string' ? value : JSON.stringify(value));
