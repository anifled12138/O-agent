/** Keep the signature outside the editable range and count only actual delimiters. */
export function textFormat(raw: string) {
  const bom = raw.startsWith('\uFEFF') ? '\uFEFF' : '';
  const body = raw.slice(bom.length);
  let crlf = 0, lf = 0;
  for (let i = body.indexOf('\n'); i >= 0; i = body.indexOf('\n', i + 1)) {
    if (body[i - 1] === '\r') crlf++;
    else lf++;
  }
  return { bom, body, mixed: !!(crlf && lf), eol: crlf === lf ? undefined : crlf > lf ? '\r\n' : '\n' };
}

// M1 diagnostics reserve one terminal row (80 columns including newline)
// per excerpt line. Stop on a code point boundary even on minified files.
export function diagnosticLine(line: string) {
  const preview = line.replace(/\r?\n$/, '').slice(0, 79);
  return preview.replace(/[\uD800-\uDBFF]$/, '');
}

// Slide a target-height window, maintaining multiset Dice overlap in linear time.
// Bigrams ignore whitespace and case for diagnostics only. Include short lines too.
export function nearestHunk(lines: string[], target: string, preferred = 0) {
  const compact = (s: string) => s.replace(/\s+/g, '');
  const wanted = target.replace(/\r?\n$/, '').split(/\r?\n/).map(compact);
  const height = Math.min(lines.length, wanted.length);
  if (!height) return { label: 'nearest candidate', snippet: '<EOF>' };
  const counts = new Map<string, number>();
  let size = 0, overlap = 0;
  function adjust(value: string, delta: number, pattern = false) {
    const s = compact(value).toLowerCase();
    for (let i = 0; i < Math.max(1, s.length - 1); i++) {
      const key = s.slice(i, i + 2);
      const remaining = counts.get(key) ?? 0;
      if (pattern) counts.set(key, remaining + 1);
      else if (counts.has(key)) {
        if (delta > 0 ? remaining > 0 : remaining >= 0) overlap += delta;
        counts.set(key, remaining - delta);
      }
      size += delta;
    }
  }
  let anchor = 0;
  for (const [i, line] of wanted.entries()) {
    adjust(line, 1, true);
    if (line.length > wanted[anchor].length) anchor = i;
  }
  let best = -1, start = 0;
  for (let i = 0; i < lines.length; i++) {
    adjust(lines[i], 1);
    if (i >= height) adjust(lines[i - height], -1);
    const pos = i + 1 - height;
    if (pos < 0) continue;
    const score = overlap / size;
    if (score > best || (score === best && Math.abs(pos - preferred) < Math.abs(start - preferred))) {
      best = score;
      start = pos;
    }
  }
  const whitespace = wanted.every((s, i) => start + i < lines.length && compact(lines[start + i]) === s);
  // Locate the strongest line inside the winning window, even when a
  // missing or extra line shifted the longest part of the requested hunk.
  let at = start;
  if (!whitespace) {
    counts.clear();
    size = overlap = 0;
    adjust(wanted[anchor], 1, true);
    best = -1;
    for (let i = start; i < start + height; i++) {
      adjust(lines[i], 1);
      if (overlap / size > best) {
        best = overlap / size;
        at = i;
      }
      adjust(lines[i], -1);
    }
  }
  // One neighbor on each side shows the candidate's boundaries without
  // echoing an arbitrarily large target or file back to the caller.
  const first = Math.max(0, at - 1);
  const rows = lines.slice(first, at + 2).map(diagnosticLine);
  const label = whitespace ? 'indentation/whitespace mismatch near line ' : 'nearest candidate line ';
  return { label: label + (at + 1), snippet: rows.join('\n') + '\n(lines ' +
    rows.map((_, i) => first + i + 1).join(', ') + ')' };
}
