// Keep the full spelling beside subwords. The SQLite tokenizer treats _-./:\ as token characters.
const lexemes = /\p{Script=Han}+|(?:[A-Za-z]:)?[./\\]*[a-zA-Z0-9_]+(?:[-./:\\]+[a-zA-Z0-9_]+)*/gu;

export function literalTerms(text: string) {
  return [...new Set(Array.from(text.normalize('NFKC').matchAll(lexemes), ([part]) => part.toLowerCase()))];
}

const standaloneAck = /^(?:你好|您好|继续[吧干做]?|好|好的|好的谢谢|谢谢你?|收到|明白了?|知道了|了解|行的?|可以|嗯嗯?|辛苦了|开始吧|hi|hello|continue|ok|okay|thanks|thank\s+you|got\s+it|go\s+on|go\s+ahead|proceed|sounds\s+good|yes|yep|sure)[\s\p{P}]*$/iu;

function* terms(text: string, indexing: boolean) {
  const normalized = text.normalize('NFKC');
  if (!indexing && standaloneAck.test(normalized.trim())) return;
  for (const [part] of normalized.matchAll(lexemes)) {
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
  return [...new Set(terms(query, false))];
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
