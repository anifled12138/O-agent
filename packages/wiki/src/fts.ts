// Keep the full spelling beside subwords. The SQLite tokenizer treats _-./:\ as token characters.
const lexemes = /\p{Script=Han}+|(?:[A-Za-z]:)?[./\\]*[a-zA-Z0-9_]+(?:[-./:\\]+[a-zA-Z0-9_]+)*/gu;

export function literalTerms(text: string) {
  return [...new Set(Array.from(text.matchAll(lexemes), ([part]) => part.toLowerCase()))];
}

function* terms(text: string, indexing: boolean) {
  for (const [part] of text.matchAll(lexemes)) {
    if (/^\p{Script=Han}/u.test(part)) {
      const chars = Array.from(part);
      for (let i = 0; i < chars.length; i++) {
        if (indexing || chars.length === 1) yield chars[i];
        if (i) yield chars[i - 1] + chars[i];
      }
      continue;
    }
    yield part.toLowerCase();
    for (const word of part.split(/[-./:\\_]+/)) {
      if (!word) continue;
      yield word.toLowerCase();
      for (const sub of word.split(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/)) {
        yield sub.toLowerCase();
      }
    }
  }
}

export function tokenizeForFts(text: string): string {
  return [...new Set(terms(text, true))].join(' ');
}

export function memoryQueryTerms(query: string): string[] {
  if (/^(?:你好|您好|继续|好的?|谢谢|hi|hello|continue|ok)[\s\p{P}]*$/iu.test(query.trim())) return [];
  const words = new Set<string>();
  for (const word of terms(query, false)) {
    words.add(word);
  }
  return [...words];
}

// Use bigrams alone for multi-character queries so a shared single character cannot cause recall.
export function memoryRelevance(query: string[], indexed: string, title: string, tags: string[]) {
  const words = new Set(indexed.split(' '));
  const matches = query.filter(word => words.has(word));
  if (!matches.length) return 0;
  const coverage = matches.length / query.length;
  const labels = new Set(tokenizeForFts(tags.join(' ')).split(' '));
  const heading = new Set(tokenizeForFts(title).split(' '));
  return 100 * coverage + matches.reduce((n, word) =>
    n + (labels.has(word) ? 10 : 0) + (heading.has(word) ? 5 : 0), 0);
}
