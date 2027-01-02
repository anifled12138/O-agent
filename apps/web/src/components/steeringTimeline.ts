interface TimelineTool { position?: { text: number; reasoning: number } }
interface TimelineMessage<T extends TimelineTool = TimelineTool> {
  intermediate?: boolean;
  elapsedMs?: number;
  checkpointId?: string;
  id: string;
  sessionId: string;
  createdAt: string;
  role: 'user' | 'assistant';
  content: string;
  reasoning?: string;
  toolCalls: T[];
  steeringCuts?: { id: string; text: number; reasoning: number; tools: number; progress?: string }[];
}

type Cut = NonNullable<TimelineMessage['steeringCuts']>[number];

// Split only the presentation. The final record owns verification, usage and checkpoint actions.
function project<T extends TimelineTool>(out: TimelineMessage<T>[], answer: TimelineMessage<T>): TimelineMessage<T> {
  const cuts = answer.steeringCuts;
  if (!cuts?.length) return answer;
  const start = out.length - cuts.length;
  let prefix = '';
  let from = { text: 0, reasoning: 0, tools: 0 };
  const end = { text: answer.content.length, reasoning: answer.reasoning?.length ?? 0, tools: answer.toolCalls.length };
  const sections: TimelineMessage<T>[] = [];
  const slice = (to: Omit<Cut, 'id'>) => ({
    content: prefix + answer.content.slice(from.text, to.text),
    reasoning: answer.reasoning?.slice(from.reasoning, to.reasoning),
    toolCalls: answer.toolCalls.slice(from.tools, to.tools).map(tool => tool.position ? {
      ...tool, position: { text: prefix.length + tool.position.text - from.text, reasoning: tool.position.reasoning - from.reasoning },
    } : tool),
  });
  for (const [i, cut] of cuts.entries()) {
    const input = out[start + i];
    if (input?.id !== cut.id || input.role !== 'user' || input.sessionId !== answer.sessionId ||
        (['text','reasoning','tools'] as const).some(k => !Number.isSafeInteger(cut[k]) ||
          cut[k] < from[k] || cut[k] > end[k])) return answer;
    sections.push({ ...slice(cut), id: 'before-' + input.id, sessionId: answer.sessionId,
      role: 'assistant', intermediate: true, createdAt: input.createdAt }, input);
    from = cut;
    prefix = cut.progress ? cut.progress + '\n\n' : '';
  }
  out.splice(start, cuts.length, ...sections);
  return { ...answer, ...slice(end), steeringCuts: undefined };
}

export function steeringHistory<T extends TimelineTool>(messages: TimelineMessage<T>[]) {
  const history: TimelineMessage<T>[] = [];
  for (const message of messages) history.push(message.role === 'assistant' ? project(history, message) : message);
  for (let i = 1; i < history.length; i++) {
    const input = history[i - 1], answer = history[i];
    if (input.role !== 'user' || answer.role !== 'assistant' || input.sessionId !== answer.sessionId) continue;
    const elapsedMs = Date.parse(answer.createdAt) - Date.parse(input.createdAt);
    if (elapsedMs > 0) history[i] = { ...answer, elapsedMs };
  }
  return history;
}

export function steeringStream<T extends TimelineTool>(history: TimelineMessage<T>[], draft: TimelineMessage<T> | null) {
  if (!draft?.steeringCuts?.length) return { history, draft };
  const copy = [...history];
  return { history: copy, draft: project(copy, draft) };
}
