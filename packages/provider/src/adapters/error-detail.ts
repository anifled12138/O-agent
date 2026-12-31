// A proxy can echo credentials in plain text, JSON fields, or a URL. Omit the
// entire sensitive detail so escaped header values cannot survive partial masking.
export function safeDetail(detail: string, secrets: readonly string[] = []) {
  if (/\b(?:authorization|(?:x[-_]goog[-_])?api[-_]?key)["']?\s*[:=]|\bbearer\s+|\bsk-[\w-]+/i.test(detail)
      || secrets.some(key => key && (detail.includes(key) || detail.includes(encodeURIComponent(key))
        || detail.includes(JSON.stringify(key).slice(1, -1))))) {
    return '[redacted]';
  }
  return detail;
}

export function requestSecrets(headers?: RequestInit['headers']) {
  const values = new Headers(headers);
  const auth = values.get('authorization');
  return [auth, auth?.replace(/^\S+\s+/, ''), values.get('x-api-key'), values.get('x-goog-api-key'),
    values.get('api-key')].filter((value): value is string => !!value);
}
