export function parseJsonArgs(raw: string): Record<string, unknown> {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : { value: parsed };
  } catch (err) {
    return {
      _parseError: err instanceof Error ? err.message : 'Invalid JSON arguments',
      _raw: raw,
    };
  }
}
