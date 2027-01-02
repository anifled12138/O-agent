import type { ChatMessageItem } from '../api';

// Only remove a runtime footer when the linked run confirms the matching outcome.
export function splitNotice(message: ChatMessageItem) {
  const marker = message.runStatus === 'interrupted' ? '任务已中断：'
    : message.runStatus === 'failed' ? '> ❌ 任务未通过完成检查（状态：`failed`）：'
    : message.runStatus === 'budget_exhausted' ? '> ⚠️ 任务尚未完成（状态：`budget_exhausted`）：'
    : '';
  if (!marker || message.role !== 'assistant') return { message };
  const at = message.content.lastIndexOf(marker);
  if (at < 0 || (at && !message.content.slice(0, at).endsWith('\n\n'))) return { message };
  const content = message.content.slice(0, at).trimEnd();
  return {
    message: content || message.toolCalls.length || message.reasoning ? { ...message, content } : undefined,
    reason: message.content.slice(at + marker.length),
  };
}

export function isResumeAction(input: ChatMessageItem, previous?: ChatMessageItem) {
  if (input.role !== 'user' || input.attachments?.length) return false;
  if (input.id.startsWith('resume_')) return true;
  // Older desktop versions did not mark the button. Match only its exact generated text after a pause.
  return previous?.role === 'assistant' && ['budget_exhausted', 'interrupted'].includes(previous.runStatus ?? '') &&
    input.content === '请基于已有执行轨迹、工作区现状和检查点，从中断处继续完成剩余任务。';
}

export function noticeText(reason: string | null | undefined) {
  if (!reason) return '上次执行已中断，可从断点继续';
  if (/\b400\b|invalid_request/i.test(reason))
    return '模型服务拒绝了请求（400），可切换模型后继续。';
  if (/\b429\b|rate[_ -]?limit|resource_exhausted/i.test(reason))
    return '模型服务暂时限流（429），进度已保留，请稍后继续。';
  if (/\b40[13]\b/.test(reason)) return '模型服务拒绝访问，请检查密钥和模型权限。';
  if (/providerhttperror|模型请求|\bHTTP\s*5\d\d|fetch failed|ECONNRESET/i.test(reason))
    return '模型服务暂时不可用，请稍后继续。';
  return reason.split('\n')[0].slice(0, 140);
}
