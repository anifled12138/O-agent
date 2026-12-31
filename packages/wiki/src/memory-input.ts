import type { RecallMemoryRequest } from '@harness/protocol';

export class MemoryInputError extends Error {}

export function parseRecallRequest(input: Record<string, unknown>): RecallMemoryRequest & { hybrid: boolean } {
  const { query, mode = 'search', scope, asOf, ids, limit = 5, hybrid = true } = input;
  if (typeof hybrid !== 'boolean') throw new MemoryInputError('hybrid 必须是布尔值');
  if (mode !== 'search' && mode !== 'read' && mode !== 'history') throw new MemoryInputError('无效的召回模式');
  if (scope !== undefined && scope !== 'user' && scope !== 'workspace' && scope !== 'project' && scope !== 'session')
    throw new MemoryInputError('无效的记忆范围');
  if (typeof query !== 'string') throw new MemoryInputError('query 必须是文本');
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 20)
    throw new MemoryInputError('limit 必须是 1 至 20 的整数');
  if (asOf !== undefined && (mode !== 'history' || typeof asOf !== 'string' || !Number.isFinite(Date.parse(asOf))))
    throw new MemoryInputError('asOf 仅支持历史模式的有效时间戳');
  if (ids !== undefined && (!Array.isArray(ids) || ids.length > 20 ||
      ids.some(id => typeof id !== 'string' || !id.trim() || id.length > 200)))
    throw new MemoryInputError('ids 最多 20 个有效记忆 ID');
  if (mode === 'read' && !ids?.length) throw new MemoryInputError('读取记忆需要 ids');
  if (mode === 'history' && !asOf && !ids?.length && !query.trim())
    throw new MemoryInputError('历史查询需要关键词、ids 或 asOf');
  return { query, mode, scope, asOf, ids, hybrid, limit };
}

// Redact before deriving summaries, snapshots or search tokens. Keep ordinary Markdown URLs intact.
export function redactMemory(text: string) {
  return text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[redacted]')
    .replace(/([a-z][a-z\d+.-]*:\/\/)[^\s/"'<>@]+@/gi, '$1[redacted]@')
    .replace(/(\b(?:authorization|cookie|set-cookie)["']?\s*[:=：])[^\r\n]*/gi, '$1 [redacted]')
    .replace(/\bBearer\s+[^\s,;"'<>]+/gi, 'Bearer [redacted]')
    // Recovery hints include both --option=value and --option value.
    .replace(/(--(?:api[_-]?key|token|password|passwd|secret)(?:[ \t]*=[ \t]*|[ \t]+)|(?:api[ _-]?key|token|secret|password|passwd|authorization|signature|密钥|令牌|密码)["']?\s*[:=：]\s*)(?:"(?:\\.|[^"\\\r\n])*"?|'[^'\r\n]*'?|(?:Bearer\s+)?[^\s,;"'&<>]+)/gi,
      (match, prefix: string) => {
        const quote = match[prefix.length];
        return prefix + (quote === '"' || quote === "'" ? quote + '[redacted]' + quote : '[redacted]');
      })
    // A final hyphen is part of the token. V28 requires at least 20 characters after AIza.
    .replace(/\b(?:pt_live_[\w-]+|whsec_[\w-]+|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[\w-]+)/g, '[redacted]')
    .replace(/\b(?:sk-[\w-]+|gh[pousr]_[\w-]+|github_pat_[\w-]+|AKIA[A-Z0-9]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g, '[redacted]');
}
