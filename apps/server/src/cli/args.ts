import { parseArgs } from 'node:util';

const toggle = { type: 'boolean' } as const;
const value = { type: 'string' } as const;
const options = {
  json: toggle, jsonl: toggle, 'allow-all': toggle, verify: toggle, approve: toggle, help: toggle,
  'check-only': toggle, standalone: toggle, enable: toggle, disable: toggle, 'dev-on': toggle, 'dev-off': toggle,
  trust: toggle, untrust: toggle, reconcile: toggle, 'prune-cas-temps': toggle,
  'data-dir': value, url: value, token: value, session: value, resume: value, prompt: value, workspace: value,
  provider: value, model: value, effort: value, limit: value, scope: value, suite: value, in: value, out: value,
  body: value, mode: value, focus: value, name: value, description: value, version: value,
  title: value, permission: value, args: value, 'min-age-ms': value,
  'max-steps': value, 'max-tokens': value, 'max-model-requests': value, 'max-wall-ms': value,
};

export type Args = ReturnType<typeof parseCli>;

export function parseCli(argv: string[]) {
  const { positionals, values: flags } = parseArgs({ args: argv, allowPositionals: true, options });
  const command = positionals.shift() ?? 'help';
  if (flags.reconcile && command !== 'doctor') throw Error('--reconcile requires doctor');
  if ((flags['prune-cas-temps'] || flags['min-age-ms'] !== undefined) && command !== 'doctor') {
    throw Error('--prune-cas-temps requires doctor');
  }
  for (const [key, value] of Object.entries(flags)) {
    if (typeof value === 'string' && !value.trim() && key !== 'prompt') throw Error('--' + key + ' is empty');
  }
  if (flags.json && flags.jsonl) throw Error('Choose --json or --jsonl');
  return { command: flags.help ? 'help' : command, positionals, flags,
    json: Boolean(flags.json), jsonl: Boolean(flags.jsonl) };
}

export function positive(value: string, key: string) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1) throw Error('--' + key + ' must be a positive safe integer');
  return n;
}

// A stalled pipe must never dispatch a truncated task. Reset the idle timer on each chunk.
export async function readStdin() {
  const input = process.stdin;
  if (input.isTTY) return '';
  input.setEncoding('utf8');
  const timer = setTimeout(() => input.destroy(Error('Timed out waiting for stdin EOF')), 10_000);
  try {
    let text = '';
    for await (const chunk of input) {
      timer.refresh();
      text += chunk;
    }
    return text;
  } finally {
    clearTimeout(timer);
  }
}

export function writeJson(value: unknown, line = false) {
  process.stdout.write(JSON.stringify(value, null, line ? undefined : 2) + '\n');
}

export function display(args: Args, value: unknown, lines: string[]) {
  if (args.json) writeJson(value);
  else console.log(lines.length ? lines.join('\n') : '(none)');
}

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
