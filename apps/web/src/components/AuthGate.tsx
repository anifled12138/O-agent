import { useState, type FormEvent } from 'react';
import { KeyRound, Eye, EyeOff, Loader2, ShieldCheck } from 'lucide-react';
import { setAuthToken } from '../api';

export function AuthGate({
  runtimeName,
  onUnlocked,
}: {
  runtimeName?: string;
  onUnlocked: () => Promise<void>;
}) {
  const [token, setToken] = useState('');
  const [show, setShow] = useState(false);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const cleaned = token.trim();
    if (!cleaned || checking) return;
    setChecking(true);
    setError(null);
    try {
      const res = await fetch('/api/v2/nodes', {
        headers: { Authorization: `Bearer ${cleaned}` },
      });
      if (res.status === 401) {
        setError('访问口令不正确，请重新输入');
        return;
      }
      if (!res.ok) {
        setError(`验证失败 (${res.status})`);
        return;
      }
      setAuthToken(cleaned);
      await onUnlocked();
    } catch (err) {
      setError(err instanceof Error ? err.message : '网络请求失败');
    } finally {
      setChecking(false);
    }
  }

  return (
    <div className="h-screen w-screen flex items-center justify-center bg-[#f7f7f8] dark:bg-[#0e0e11] px-4">
      <form
        onSubmit={(e) => void handleSubmit(e)}
        className="w-full max-w-sm rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#141417] p-7 shadow-sm space-y-5"
      >
        <div className="space-y-2 text-center">
          <div className="w-11 h-11 rounded-2xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 flex items-center justify-center mx-auto">
            <ShieldCheck className="w-5 h-5" />
          </div>
          <h1 className="text-lg font-semibold text-zinc-900 dark:text-zinc-100">O-Agent 访问验证</h1>
          <p className="text-xs text-zinc-500 dark:text-zinc-400 leading-relaxed">
            {runtimeName ? `${runtimeName} 已开启访问口令保护。` : '当前云端服务已开启访问口令保护。'}
            请输入访问令牌以继续使用。
          </p>
        </div>

        <div className="space-y-2">
          <div className="relative">
            <KeyRound className="w-4 h-4 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type={show ? 'text' : 'password'}
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder="输入访问口令 (Token)"
              autoFocus
              className="w-full rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900 pl-9 pr-9 py-2.5 text-sm font-mono text-zinc-900 dark:text-zinc-100 focus:outline-none focus:border-zinc-400 dark:focus:border-zinc-600"
            />
            <button
              type="button"
              onClick={() => setShow((v) => !v)}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200"
              tabIndex={-1}
            >
              {show ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
            </button>
          </div>

          {error && (
            <div className="text-xs text-rose-600 dark:text-rose-400 px-1">{error}</div>
          )}
        </div>

        <button
          type="submit"
          disabled={checking || !token.trim()}
          className="w-full inline-flex items-center justify-center gap-2 py-2.5 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-sm font-medium hover:opacity-90 disabled:opacity-40 transition"
        >
          {checking && <Loader2 className="w-4 h-4 animate-spin" />}
          {checking ? '验证中...' : '解锁进入'}
        </button>

        <p className="text-[11px] text-center text-zinc-400">
          验证通过后将自动保存在本机浏览器中，下次免重复输入。
        </p>
      </form>
    </div>
  );
}
