import type { CapabilityContract, ChatMessage } from '@harness/protocol';

/**
 * Lightweight deterministic token estimator (CJK ~0.8 tokens/char, Latin ~3.8 chars/token).
 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) cjk++;
  }
  const other = text.length - cjk;
  return Math.ceil(cjk * 0.8 + other / 3.8);
}

export function estimateChatMessagesTokens(messages: ChatMessage[]): number {
  let total = 0;
  for (const m of messages) {
    total += estimateTextTokens(m.content) + 16;
    if (m.reasoning) total += estimateTextTokens(m.reasoning);
    if (m.toolCalls) {
      for (const tc of m.toolCalls) {
        total += estimateTextTokens(tc.name) + estimateTextTokens(JSON.stringify(tc.arguments)) + 16;
      }
    }
    for (const att of m.attachments ?? []) {
      total += att.kind === 'image' ? 850 : 40;
    }
  }
  return total;
}


export function schemaTokens(tools: CapabilityContract[]) {
  if (!tools.length) return 0;
  return estimateTextTokens(JSON.stringify(tools.map(t => ({
    name: t.name, description: t.description, parameters: t.inputSchema,
  }))));
}
