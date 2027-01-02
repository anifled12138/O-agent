import { randomUUID } from 'node:crypto';

// The renderer never receives the desktop decision channel or the terminal challenge.
const pending = new Map<string, (allow: boolean) => void>();
const challenges = new Map<string, string>();
if (process.env.HARNESS_EXTENSION_DIALOG === '1') {
  process.on('message', (msg: unknown) => {
    const value = msg as { type?: string; id?: string; allow?: boolean };
    if (value?.type === 'extension-decision' && value.id) pending.get(value.id)?.(value.allow === true);
  });
  process.on('disconnect', () => { for (const resolve of pending.values()) resolve(false); });
}

export async function confirmExtensionAccess(detail: string, code?: string) {
  if (process.env.HARNESS_EXTENSION_DIALOG === '1') {
    if (!process.connected || !process.send) return false;
    return new Promise<boolean>(resolve => {
      const id = randomUUID();
      const finish = (allow: boolean) => { pending.delete(id); resolve(allow); };
      pending.set(id, finish);
      process.send!({ type: 'extension-access', id, detail }, error => { if (error) finish(false); });
    });
  }
  const expected = challenges.get(detail);
  challenges.delete(detail);
  if (code) return expected === code;
  const challenge = randomUUID();
  challenges.set(detail, challenge);
  console.info('O-Agent 扩展授权，核对后在设置输入一次性确认码', JSON.stringify(detail), challenge);
  throw Error('请核对服务端终端的授权请求，输入一次性确认码后重试');
}
