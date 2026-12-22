// Parsing git's patch output and taking parts of it back, on bytes: nothing here decodes text.

const LF = 10;
const CR = 13;

/** Splits into lines that keep their terminator, so that joining them gives the same bytes. */
export function splitLines(buffer) {
  const lines = [];
  let from = 0;
  while (from < buffer.length) {
    const end = buffer.indexOf(LF, from);
    const to = end === -1 ? buffer.length : end + 1;
    lines.push(buffer.subarray(from, to));
    from = to;
  }
  return lines;
}

/** Parses `git diff --raw -z --patch --no-abbrev` into one entry per changed path. */
export function parseDiff(output) {
  const entries = [];
  let pos = 0;
  const field = () => {
    const end = output.indexOf(0, pos);
    if (end === -1) throw new Error('Unexpected end of git output');
    const value = output.subarray(pos, end);
    pos = end + 1;
    return value;
  };
  while (output[pos] === 0x3a /* : */) {
    const [oldMode, newMode, oldOid, , status] = field().toString('latin1').slice(1).split(' ');
    const first = field();
    const second = /^[RC]/.test(status) ? field() : first;
    entries.push({ status: status[0], oldMode, newMode, oldOid, oldPathBytes: first, pathBytes: second, binary: false, hunks: [] });
  }
  if (output[pos] === 0) pos += 1;

  const patches = parsePatches(output.subarray(pos));
  let next = 0;
  for (const entry of entries) {
    const names = `${entry.oldPathBytes.toString('latin1')}\n${entry.pathBytes.toString('latin1')}`;
    // A type change (file to symlink) is one entry with two patches.
    while (next < patches.length && patches[next].names === names) {
      entry.binary ||= patches[next].binary;
      if (entry.status !== 'T') entry.hunks = patches[next].hunks;
      next += 1;
      if (entry.status !== 'T') break;
    }
  }
  if (next !== patches.length) throw new Error('git printed a patch that does not belong to any listed file');
  return entries;
}

function parsePatches(buffer) {
  const lines = splitLines(buffer);
  const patches = [];
  let i = 0;
  while (i < lines.length) {
    const head = lines[i].toString('latin1');
    if (!head.startsWith('diff --git ')) throw new Error(`Unexpected line in git output: ${head.slice(0, 60)}`);
    const patch = { names: headerNames(head.slice(11, -1)), binary: false, hunks: [] };
    patches.push(patch);
    for (i += 1; i < lines.length && !startsWith(lines[i], 'diff --git '); ) {
      if (startsWith(lines[i], '@@ ')) {
        const parsed = parseHunk(lines, i);
        patch.hunks.push(parsed.hunk);
        i = parsed.next;
      } else {
        const line = lines[i].toString('latin1');
        if (/^Binary files .* differ\n$/s.test(line)) patch.binary = true;
        // For renames these lines are unambiguous, unlike "diff --git a/x b/y" with spaces in it.
        const rename = /^(?:rename|copy) (from|to) (.*)\n$/s.exec(line);
        if (rename) patch[rename[1]] = unquote(rename[2]);
        i += 1;
      }
    }
    if (patch.from !== undefined) patch.names = `${patch.from}\n${patch.to}`;
  }
  return patches;
}

function headerNames(header) {
  if (header.startsWith('"')) {
    const end = /^"(?:[^"\\]|\\.)*"/s.exec(header)[0].length;
    return `${unquote(header.slice(0, end)).slice(2)}\n${unquote(header.slice(end + 1)).slice(2)}`;
  }
  // Without a rename both halves hold the same name: "a/NAME b/NAME".
  const half = (header.length - 1) / 2;
  return `${header.slice(2, half)}\n${header.slice(half + 3)}`;
}

const ESCAPES = { a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r', '"': '"', '\\': '\\' };
function unquote(name) {
  if (!name.startsWith('"')) return name;
  return name.slice(1, -1).replace(/\\([0-7]{3}|.)/gs, (_, e) => ESCAPES[e] ?? String.fromCharCode(parseInt(e, 8)));
}

const startsWith = (line, prefix) => line.length >= prefix.length && line.toString('latin1', 0, prefix.length) === prefix;

function parseHunk(lines, at) {
  const header = lines[at];
  const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?/.exec(header.toString('latin1'));
  if (!m) throw new Error('Unexpected hunk header in git output');
  let oldLeft = Number(m[2] ?? 1);
  let newLeft = Number(m[4] ?? 1);
  const hunk = { oldCount: oldLeft, newCount: newLeft, section: header.subarray(m[0].length, header.length - 1), lines: [] };
  // With a count of 0 git names the line before the hunk.
  hunk.oldStart = Number(m[1]) + (oldLeft === 0 ? 1 : 0);
  hunk.newStart = Number(m[3]) + (newLeft === 0 ? 1 : 0);
  let i = at + 1;
  for (; oldLeft > 0 || newLeft > 0 || lines[i]?.[0] === 0x5c /* \ */; i += 1) {
    const line = lines[i];
    if (!line) throw new Error('git output ended inside a hunk');
    const type = String.fromCharCode(line[0]);
    if (type === '\\') {
      const last = hunk.lines.at(-1);
      last.bytes = last.bytes.subarray(0, last.bytes.length - 1);
      continue;
    }
    if (type !== '+') oldLeft -= 1;
    if (type !== '-') newLeft -= 1;
    hunk.lines.push({ type, bytes: line.subarray(1) });
  }
  hunk.runs = findRuns(hunk);
  return { hunk, next: i };
}

/** Runs are the smallest pieces that can be undone: changed lines with no unchanged line between them. */
function findRuns(hunk) {
  const runs = [];
  let oldLine = hunk.oldStart;
  let newLine = hunk.newStart;
  let run = null;
  hunk.lines.forEach((line, i) => {
    if (line.type === ' ') run = null;
    else {
      if (!run) runs.push(run = { from: i, to: i, oldStart: oldLine, newStart: newLine });
      run.to = i;
    }
    if (line.type !== '+') oldLine += 1;
    if (line.type !== '-') newLine += 1;
  });
  return runs;
}

const endsWithCRLF = (line) => line.length > 1 && line.at(-1) === LF && line.at(-2) === CR;
const toCRLF = (line) => Buffer.concat([line.subarray(0, -1), Buffer.from('\r\n')]);
const plainLF = (line) => line.at(-1) === LF && !endsWithCRLF(line);

/** 1: same bytes, 2: same line that git stores with LF and the disk has with CRLF, 0: different. */
function matchLine(disk, stored) {
  if (disk.equals(stored)) return 1;
  return endsWithCRLF(disk) && plainLF(stored) && disk.length === stored.length + 1
    && disk.subarray(0, -2).equals(stored.subarray(0, -1)) ? 2 : 0;
}

export class PatchMismatch extends Error {}

/**
 * Takes the chosen runs out of `disk` and returns the new bytes.
 * First proves that the hunks describe the whole difference between the stored blob and the disk;
 * if a single line disagrees it throws, and nothing is guessed.
 * `checkout` is the blob as git would write it to disk; it decides line endings when the file cannot.
 */
export function revertRuns({ disk, blob, checkout, hunks, chosen }) {
  const diskLines = splitLines(disk);
  const blobLines = splitLines(blob);
  const checkoutLines = splitLines(checkout);
  const mismatch = () => { throw new PatchMismatch('The file on disk does not match the diff line by line.'); };
  let d = 0;
  let b = 0;
  let crlf = 0;
  let lf = 0;
  const out = []; // Buffers, or { restore } for lines that come back from the blob

  const unchanged = () => {
    const kind = d < diskLines.length && b < blobLines.length ? matchLine(diskLines[d], blobLines[b]) : 0;
    if (!kind) mismatch();
    if (kind === 2) crlf += 1; else if (plainLF(diskLines[d])) lf += 1;
    out.push(diskLines[d]);
    d += 1;
    b += 1;
  };

  for (const hunk of hunks) {
    while (b < hunk.oldStart - 1) unchanged();
    if (d !== hunk.newStart - 1) mismatch();
    let run = -1;
    hunk.lines.forEach((line, i) => {
      if (hunk.runs[run + 1]?.from === i) run += 1;
      if (line.type === ' ') return unchanged();
      const undo = chosen.has(hunk.runs[run]);
      if (line.type === '-') {
        if (!blobLines[b]?.equals(line.bytes)) mismatch();
        if (undo) out.push({ restore: b });
        b += 1;
      } else {
        const kind = diskLines[d] ? matchLine(diskLines[d], line.bytes) : 0;
        if (!kind) mismatch();
        if (!undo) {
          if (kind === 2) crlf += 1; else if (plainLF(diskLines[d])) lf += 1;
          out.push(diskLines[d]);
        }
        d += 1;
      }
    });
  }
  while (b < blobLines.length || d < diskLines.length) unchanged();

  // Restored lines follow the line endings of the rest of the file, but only where git converts them.
  const converts = crlf > 0 || (checkoutLines.length === blobLines.length && !checkout.equals(blob));
  const restore = (n) => {
    const line = blobLines[n];
    if (!converts || !plainLF(line)) return line;
    if (crlf && !lf) return toCRLF(line);
    if (lf && !crlf) return line;
    return checkoutLines.length === blobLines.length && matchLine(checkoutLines[n], line) ? checkoutLines[n] : line;
  };
  const result = out.map((item) => (Buffer.isBuffer(item) ? item : restore(item.restore)));
  if (result.slice(0, -1).some((line) => line.at(-1) !== LF)) mismatch();
  return Buffer.concat(result);
}
