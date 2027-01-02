type Part<T> = { type: 'text'; value: string } | { type: 'tools'; calls: T[] };

export function messageTimeline<T extends { position?: { text: number }; status: string }>(
  { content, toolCalls }: { content: string; toolCalls: T[] }, streaming = false,
): { parts: Part<T>[]; final?: string } {
  const parts: Part<T>[] = [];
  let cursor = 0;
  function append(end: number) {
    const prose = content.slice(cursor, end);
    if (prose.trim()) parts.push({ type: 'text', value: prose });
    cursor = end;
  }

  for (const call of toolCalls) {
    const p = call.position;
    if (!p || !Number.isSafeInteger(p.text) || p.text < cursor || p.text > content.length) {
      // A legacy answer without reliable boundaries must stay visible in full.
      parts.length = 0;
      cursor = 0;
      append(content.length);
      parts.push({ type: 'tools', calls: toolCalls });
      return { parts };
    }
    append(p.text);
    const last = parts.at(-1);
    if (last?.type === 'tools') last.calls.push(call);
    else parts.push({ type: 'tools', calls: [call] });
  }

  // Only a settled response with actual text after the last tool can fold.
  const tail = content.slice(cursor);
  if (!streaming && toolCalls.length && !toolCalls.some(t => t.status === 'running') && tail.trim())
    return { parts, final: tail.replace(/^\s*\n/, '') };
  append(content.length);
  return { parts };
}
