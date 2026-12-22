/** Text is only decoded for display; undo works on bytes. Guesses the encoding when it is not UTF-8. */
export function decoderFor(hunks) {
  const chunks = hunks.flatMap((h) => [h.section, ...h.lines.map((l) => l.bytes)]);
  const strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const isUtf8 = hunks.every((h) => h.lines.every((l) => { try { strict.decode(l.bytes); return true; } catch { return false; } }));
  const encoding = isUtf8 ? 'utf-8' : guessLegacy(chunks);
  const decoder = new TextDecoder(encoding, { ignoreBOM: true });
  return { encoding, decode: (bytes) => decoder.decode(bytes) };
}

// Cyrillic text has long runs of high bytes; Western text has single accented letters between ASCII ones.
function guessLegacy(chunks) {
  let high = 0;
  let runs = 0;
  for (const chunk of chunks) {
    let inside = false;
    for (const byte of chunk) {
      if (byte >= 0x80) {
        high += 1;
        if (!inside) runs += 1;
      }
      inside = byte >= 0x80;
    }
  }
  return high / runs >= 2.5 ? 'windows-1251' : 'windows-1252';
}
