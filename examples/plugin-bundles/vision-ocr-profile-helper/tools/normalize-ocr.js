({ text, settings = {}, joinWrappedLines = settings.joinWrappedLines ?? false,
   normalizePunctuation = settings.normalizePunctuation ?? true }) => {
  if (typeof text !== 'string' || typeof joinWrappedLines !== 'boolean' || typeof normalizePunctuation !== 'boolean')
    throw Error('Expected text and boolean OCR options');
  const punctuation = { '，': ',', '。': '.', '：': ':', '；': ';', '！': '!', '？': '?', '（': '(', '）': ')' };
  const lines = text.replace(/\r\n?/g, '\n').split('\n').map(line => line.trim().replace(/[ \t\u3000]+/g, ' '));
  let cleaned = lines.join('\n').trim().replace(/\n{3,}/g, '\n\n');
  if (joinWrappedLines) cleaned = cleaned.split('\n\n').map(p => p.replace(/\n/g, ' ')).join('\n\n');
  cleaned = cleaned.replace(/([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]) (?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])/gu, '$1');
  if (normalizePunctuation) cleaned = cleaned.replace(/[，。：；！？（）]/g, mark => punctuation[mark]);
  return { text: cleaned };
}
