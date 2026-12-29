({ logText }) => {
  if (typeof logText !== 'string') throw Error('Expected logText');
  const lines = logText.split(/\r\n?|\n/).filter(line => line.trim());
  const sampleErrors = [];
  let errors = 0, warnings = 0, http5xx = 0;
  for (const line of lines) {
    if (/\b(?:error|fatal|panic)\b/i.test(line)) {
      errors++;
      if (sampleErrors.length < 5) sampleErrors.push(line.slice(0, 240));
    }
    if (/\bwarn(?:ing)?\b/i.test(line)) warnings++;
    if (/\b5\d\d\b/.test(line)) http5xx++;
  }
  const healthy = lines.length > 0 && errors === 0 && http5xx === 0;
  return { totalLines: lines.length, errors, warnings, http5xx, sampleErrors, healthy };
}
