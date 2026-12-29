import { lazy, Suspense } from 'react';
import { Activity, GitCompareArrows, Globe, Terminal, X } from 'lucide-react';
import type { ChatSession, ContextRecoveryReport } from '../../api';
import type { RightDrawerTab } from '../../state/useWorkbenchUI';
import { DiffReviewPane } from './DiffReviewPane';
import { TasksAgentsPane } from './TasksAgentsPane';
import { InsightsPane } from './InsightsPane';

const BrowserPane = lazy(() => import('../BrowserPane'));

const TABS: Array<{ id: RightDrawerTab; label: string; icon: typeof Globe }> = [
  { id: 'changes', label: '变更', icon: GitCompareArrows },
  { id: 'browser', label: '浏览器', icon: Globe },
  { id: 'tasks', label: '进程与代理', icon: Terminal },
  { id: 'insights', label: '洞察', icon: Activity },
];

export function RightDrawer({
  session,
  activeTab,
  onSelectTab,
  streaming,
  fileToOpen,
  lastRecoveryReport,
  contractMock,
  onToggleContractMock,
  onRewriteStep,
  onRollbackStep,
  onOpenArtifactFile,
  onSessionMutated,
  onToast,
  onClose,
}: {
  session: ChatSession;
  activeTab: RightDrawerTab;
  onSelectTab: (tab: RightDrawerTab) => void;
  streaming: boolean;
  fileToOpen?: string | null;
  lastRecoveryReport: ContextRecoveryReport | null;
  contractMock: boolean;
  onToggleContractMock: () => void;
  onRewriteStep: (stepId: string, instruction: string, restoreCheckpoint: boolean) => Promise<void>;
  onRollbackStep: (stepId: string) => Promise<void>;
  onOpenArtifactFile: (relPath: string) => void;
  onSessionMutated: () => Promise<void>;
  onToast: (msg: string, err?: boolean) => void;
  onClose: () => void;
}) {
  return (
    <aside className="w-[380px] xl:w-[440px] shrink-0 border-l border-zinc-200/90 dark:border-zinc-800/90 bg-[#fafafa] dark:bg-[#0e0e11] flex flex-col min-h-0">
      {/* Compact 4-Tab Header */}
      <div className="h-11 px-2.5 border-b border-zinc-200/80 dark:border-zinc-800/90 flex items-center justify-between gap-2 shrink-0 bg-white dark:bg-[#131317]">
        <div className="flex items-center gap-0.5">
          {TABS.map(({ id, label, icon: Icon }) => {
            const active = activeTab === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => onSelectTab(id)}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium transition ${
                  active
                    ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900'
                    : 'text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                <span>{label}</span>
              </button>
            );
          })}
        </div>

        <button
          type="button"
          onClick={onClose}
          aria-label="收起右侧工作台"
          className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Active Tab Content */}
      {activeTab === 'changes' && (
        <DiffReviewPane
          session={session}
          fileToOpen={fileToOpen}
          contractMock={contractMock}
          onToggleContractMock={onToggleContractMock}
          onToast={onToast}
        />
      )}

      {activeTab === 'browser' && (
        <Suspense
          fallback={
            <div className="flex-1 flex items-center justify-center text-xs text-zinc-400">
              正在加载实时浏览器面板...
            </div>
          }
        >
          <BrowserPane sessionId={session.id} onEnabled={onSessionMutated} />
        </Suspense>
      )}

      {activeTab === 'tasks' && (
        <TasksAgentsPane
          session={session}
          contractMock={contractMock}
          onToggleContractMock={onToggleContractMock}
          onSessionMutated={onSessionMutated}
          onToast={onToast}
        />
      )}

      {activeTab === 'insights' && (
        <InsightsPane
          session={session}
          streaming={streaming}
          lastRecoveryReport={lastRecoveryReport}
          contractMock={contractMock}
          onToggleContractMock={onToggleContractMock}
          onRewriteStep={onRewriteStep}
          onRollbackStep={onRollbackStep}
          onOpenArtifactFile={onOpenArtifactFile}
          onSessionMutated={onSessionMutated}
          onToast={onToast}
        />
      )}
    </aside>
  );
}
