import { createInterface } from 'node:readline';
import type { ContextCompactorService } from '@harness/runtime';
import type { PendingApproval } from '../approval.js';
import { compactSessionContext } from '../compaction.js';
import { openSession, turn, type CliApp, type Conversation } from './run.js';
import type { Args } from './args.js';

function status({ app, session, modelClient }: Conversation) {
  const messages = app.store.listMessages(session.id);
  const tokens = messages.reduce((n, message) => n + (message.usage?.totalTokens ?? 0), 0);
  console.log('Session ' + session.id + '\nProvider ' + session.providerId + ' / ' + modelClient.config.model +
    '\nMessages ' + messages.length + ' | Tokens ' + tokens);
}

async function compact({ app, session, modelClient }: Conversation) {
  const { store } = app;
  const service = app.kernel.getService<ContextCompactorService>('context.compactor');
  if (!service) throw Error('Context compaction plugin disabled');
  const result = await app.runManager.withIdleSession(session.id, () => {
    store.workspace.assertNoRewrite(session.id);
    store.runtime.assertReconciled(session.id);
    if (store.runtime.getActiveLease(session.id)) throw Error('Session is busy');
    return compactSessionContext({
      session, store, service, modelClient, messages: store.listMessages(session.id),
      taskState: store.runtime.getLatestRun(session.id)?.taskState,
    });
  });
  const saved = Math.max(0, result.beforeTokens - result.afterTokens);
  console.log((result.compacted ? 'Compacted' : 'Unchanged') + ', saved ' + saved + ' estimated tokens');
}

export async function chat(app: CliApp, args: Args) {
  if (args.json || args.jsonl) throw Error('Use run or resume for structured output');
  const conversation = await openSession(app, args, 'Chat');
  const tty = Boolean(process.stdin.isTTY);
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: tty, crlfDelay: Infinity });
  // A single iterator preserves lines piped while an earlier turn is still streaming.
  const lines = rl[Symbol.asyncIterator]();
  async function approve(approval: PendingApproval) {
    process.stdout.write('\n' + approval.reason + '\n' + JSON.stringify(approval.args) + '\nAllow [y/N] ');
    // Never interpret a queued task from a script as consent.
    if (!tty) {
      console.log('N (non-interactive)');
      return false;
    }
    const answer = await lines.next();
    return !answer.done && /^(y|yes)$/i.test(answer.value.trim());
  }

  let code = 0;
  try {
    console.log('Session ' + conversation.session.id + '  /status  /compact  /exit');
    while (true) {
      if (tty) process.stdout.write('> ');
      const line = await lines.next();
      if (line.done) break;
      const text = line.value.trim();
      if (!text) continue;
      if (text === '/exit' || text === '/quit') break;
      if (text === '/status') status(conversation);
      else if (text === '/compact') await compact(conversation);
      else code = await turn(conversation, text, approve);
    }
    return code;
  } finally {
    rl.close();
  }
}
