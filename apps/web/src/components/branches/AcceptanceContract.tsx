import { LoadStatus } from '../LoadStatus';
import { useState } from 'react';
import { ClipboardCheck } from 'lucide-react';
import { apiFetch, type AcceptanceContractView, type ChatSession } from '../../api';
import type { BranchSources } from './types';

export function AcceptanceContract({
  session, contract, sources, loadAll, onToast,
}: {
  session: ChatSession;
  contract: AcceptanceContractView | null;
  sources: BranchSources;
  loadAll: () => Promise<void>;
  onToast: (msg: string, err?: boolean) => void;
}) {
  const [editingContract, setEditingContract] = useState(false);
  const [contractGoal, setContractGoal] = useState('');
  const [contractForbidden, setContractForbidden] = useState('');
  const [contractReqFiles, setContractReqFiles] = useState('');
  const [browserUrl, setBrowserUrl] = useState('');
  const [browserText, setBrowserText] = useState('');
  const [contractCmds, setContractCmds] = useState('');

  function startEditContract() {
    setBrowserUrl(contract?.browserCheck?.url ?? '');
    setBrowserText(contract?.browserCheck?.expected.join('\n') ?? '');
    setContractGoal(contract?.goal ?? '');
    setContractForbidden((contract?.forbiddenPaths ?? []).join(', '));
    setContractReqFiles((contract?.requiredFiles ?? []).join(', '));
    setContractCmds((contract?.verificationCommands ?? []).join('\n'));
    setEditingContract(true);
  }

  async function handleSaveContract() {
    const splitCsv = (s: string) =>
      s
        .split(/[\n,，]/)
        .map((x) => x.trim())
        .filter(Boolean);
    try {
      await apiFetch(`/api/v2/sessions/${session.id}/contract`, {
        method: 'PUT',
        body: JSON.stringify({
          goal: contractGoal.trim() || '完成当前会话交付目标',
          forbiddenPaths: splitCsv(contractForbidden),
          requiredFiles: splitCsv(contractReqFiles),
          browserCheck: browserUrl.trim() || browserText.trim() ? {
            url:browserUrl.trim(),expected:browserText.split('\n').map(s=>s.trim()).filter(Boolean),
          } : null,
          verificationCommands: contractCmds
            .split('\n')
            .map((x) => x.trim())
            .filter(Boolean),
        }),
      });
      setEditingContract(false);
      await loadAll();
      onToast('已提交任务验收契约，请核对当前规则');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  async function handleClearContract() {
    try {
      await apiFetch(`/api/v2/sessions/${session.id}/contract`, { method: 'DELETE' });
      await loadAll();
      setEditingContract(false);
      onToast('已请求清除当前任务验收契约');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  return (
    <>
      {sources.contract?.source !== 'live' ? (
        <LoadStatus label="验收契约" state={sources.contract} retry={loadAll} />
      ) : (
        <section className="rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 p-3 space-y-2 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 font-medium text-zinc-800 dark:text-zinc-100">
              <ClipboardCheck className="w-3.5 h-3.5 text-emerald-500" />
              任务验收契约
            </span>
            <div className="flex items-center gap-1">
              {contract && !editingContract && (
                <span
                  className={`text-[10px] px-1.5 py-0.5 rounded-full font-medium ${
                    contract.status === 'satisfied'
                      ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                      : contract.status === 'violated'
                        ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                        : 'bg-indigo-500/15 text-indigo-600 dark:text-indigo-300'
                  }`}
                >
                  {contract.status === 'satisfied'
                    ? '已达标'
                    : contract.status === 'violated'
                      ? '曾触发拦截'
                      : '强制生效中'}
                </span>
              )}
              <button
                type="button"
                onClick={() => (editingContract ? setEditingContract(false) : startEditContract())}
                className="text-[10px] px-2 py-0.5 rounded-md bg-zinc-100 dark:bg-zinc-800 hover:bg-zinc-200 dark:hover:bg-zinc-700 text-zinc-700 dark:text-zinc-200 transition"
              >
                {editingContract ? '取消' : contract ? '编辑' : '设定'}
              </button>
            </div>
          </div>

          {editingContract ? (
            <div className="space-y-2 pt-1">
              <input
                value={contractGoal}
                onChange={(e) => setContractGoal(e.target.value)}
                placeholder="交付目标（如：修复登录鉴权并补全单测）"
                className="w-full rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 px-2.5 py-1.5 text-[11px] focus:outline-none focus:border-indigo-500"
              />
              <input
                value={contractForbidden}
                onChange={(e) => setContractForbidden(e.target.value)}
                placeholder="禁止修改路径（逗号分隔，如：migrations, .env）"
                className="w-full rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 px-2.5 py-1.5 text-[11px] focus:outline-none focus:border-indigo-500"
              />
              <input
                value={contractReqFiles}
                onChange={(e) => setContractReqFiles(e.target.value)}
                placeholder="必需交付文件（逗号分隔，如：src/auth.ts, tests/auth.test.ts）"
                className="w-full rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 px-2.5 py-1.5 text-[11px] focus:outline-none focus:border-indigo-500"
              />
              <div className="space-y-1 text-[11px]">
                <label htmlFor="check-url">浏览器验收（可选）</label>
                <input id="check-url" value={browserUrl} type="url" placeholder="完整目标地址，含路径和参数"
                  className="w-full rounded-lg border dark:border-zinc-700 bg-transparent px-2 py-1.5"
                  onChange={e=>setBrowserUrl(e.target.value)}/>
                <textarea aria-label="页面验收文字" value={browserText} rows={2} placeholder="页面必须显示的文字，每行一项"
                  className="w-full rounded-lg border dark:border-zinc-700 bg-transparent px-2 py-1.5"
                  onChange={e=>setBrowserText(e.target.value)}/>
                <p className="text-zinc-500">交付前需在浏览器中打开目标页并交给 Agent。地址和文字会发给模型，请勿填入凭据。</p>
              </div>
              <textarea
                value={contractCmds}
                onChange={(e) => setContractCmds(e.target.value)}
                rows={2}
                placeholder="交付验证命令（每行一条，如：npm run typecheck）"
                className="w-full rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 px-2.5 py-1.5 text-[11px] font-mono focus:outline-none focus:border-indigo-500 resize-none"
              />
              <div className="flex items-center justify-between">
                {contract ? (
                  <button
                    type="button"
                    onClick={() => void handleClearContract()}
                    className="text-[11px] text-rose-600 hover:underline"
                  >
                    清除契约
                  </button>
                ) : (
                  <span />
                )}
                <button
                  type="button"
                  onClick={() => void handleSaveContract()}
                  className="px-3 py-1 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-[11px] font-medium"
                >
                  保存生效
                </button>
              </div>
            </div>
          ) : contract ? (
            <div className="space-y-1 text-[11px] text-zinc-600 dark:text-zinc-300">
              <div className="font-medium text-zinc-800 dark:text-zinc-100">{contract.goal}</div>
              {contract.forbiddenPaths.length > 0 && (
                <div className="text-[10px] text-rose-600 dark:text-rose-400 font-mono">
                  禁改：{contract.forbiddenPaths.join(', ')}
                </div>
              )}
              {contract.requiredFiles.length > 0 && (
                <div className="text-[10px] text-zinc-500 font-mono">
                  必需文件：{contract.requiredFiles.join(', ')}
                </div>
              )}
              {contract.browserCheck && <div className="text-[11px] break-all">
                页面验收 / {contract.browserCheck.url} / {contract.browserCheck.expected.join('、')}
              </div>}
              {contract.verificationCommands.length > 0 && (
                <div className="text-[10px] text-emerald-700 dark:text-emerald-400 font-mono">
                  验证命令：{contract.verificationCommands.join(' ; ')}
                </div>
              )}
            </div>
          ) : (
            <div className="text-[11px] text-zinc-400 leading-relaxed">
              可设定禁改目录、必需交付文件和验收命令，Runtime 写入前硬拦截、交付前强制校验，杜绝虚假完成。
            </div>
          )}
        </section>
      )}
    </>
  );
}
