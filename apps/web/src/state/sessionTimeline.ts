import { type ChatMessageItem, type ChatSession } from '../api';

export function mapRunStatusToSessionStatus(status: string): ChatSession['status'] {
  if (
    status === 'running' ||
    status === 'waiting_async' ||
    status === 'waiting_approval' ||
    status === 'waiting_user' ||
    status === 'verifying' ||
    status === 'budget_exhausted' ||
    status === 'needs_reconciliation' ||
    status === 'interrupted'
  ) {
    return status;
  }
  if (status === 'failed') return 'error';
  return 'idle';
}

export function appendMessage(messages: ChatMessageItem[], message: ChatMessageItem) {
  return messages.some(item => item.id === message.id) ? messages : [...messages, message];
}
