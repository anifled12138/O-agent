import type { CapabilityContract, ChatMessage } from '@harness/protocol';

function isCjkCodeUnit(code: number): boolean {
  if (code <= 0x303f) return code >= 0x3000; // CJK Symbols and Punctuation
  return (
    (code >= 0x3040 && code <= 0x30ff) || // Hiragana and Katakana
    (code >= 0x3400 && code <= 0x4dbf) || // CJK Unified Ideographs Extension A
    (code >= 0x4e00 && code <= 0x9fff) || // CJK Unified Ideographs
    (code >= 0xac00 && code <= 0xd7af) || // Hangul Syllables
    (code >= 0xf900 && code <= 0xfaff) || // CJK Compatibility Ideographs
    (code >= 0xff00 && code <= 0xffef)    // Halfwidth and Fullwidth Forms
  );
}

/**
 * Lightweight deterministic token estimator (CJK ~0.8 tokens/char, Latin ~3.8 chars/token).
 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i++) {
    if (isCjkCodeUnit(text.charCodeAt(i))) cjk++;
  }
  const other = text.length - cjk;
  return Math.ceil(cjk * 0.8 + other / 3.8);
}

export function estimateChatMessagesTokens(messages: ChatMessage[]): number {
  let lastUserIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') {
      lastUserIndex = i;
      break;
    }
  }
  let total = 0;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    total += estimateTextTokens(m.content) + 16;
    // Match provider wire serialization: only count reasoning for active-turn tool-call steps.
    if (m.reasoning && m.role === 'assistant' && m.toolCalls?.length && i > lastUserIndex) {
      total += estimateTextTokens(m.reasoning);
    }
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
