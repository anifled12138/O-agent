import { getDomain } from '../services/httpClient';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Activity, RefreshCw } from 'lucide-react';
import {
  type AcceptanceContractView, type AsyncTaskView, type BranchDetailView, type ChatSession, type
  ContextRecoveryReport, type CrystallizationCandidateView, type ImmunityCardView, type
  RunArtifactView, type RunRecordView, type ToolInvocationView, type VerificationReportView, type
  WorkspacePresetView,
} from '../api';
import type { BranchSources, RecoveryView } from './branches/types';
import { AcceptanceContract } from './branches/AcceptanceContract';
import { BranchList } from './branches/BranchList';
import { RunHistory } from './branches/RunHistory';
import { AsyncTasks } from './branches/AsyncTasks';
import { WorkspacePresets } from './branches/WorkspacePresets';
import { ImmunityCards } from './branches/ImmunityCards';

export function RuntimeBranchPane({
  session,
  branchRef,
  streaming,
  lastRecoveryReport,
  onOpenArtifactFile,
  onSessionMutated,
  onToast,
}: {
  session: ChatSession;
  branchRef?: (section: HTMLElement | null) => void;
  streaming: boolean;
  lastRecoveryReport: ContextRecoveryReport | null;
  onOpenArtifactFile: (relPath: string) => void;
  onSessionMutated: () => Promise<void>;
  onToast: (msg: string, err?: boolean) => void;
}) {
  const [loading, setLoading] = useState(false);
  const [recovery, setRecovery] = useState<RecoveryView | null>(null);
  const [branches, setBranches] = useState<BranchDetailView[]>([]);
  const [runs, setRuns] = useState<RunRecordView[]>([]);
  const [latestInvocations, setLatestInvocations] = useState<ToolInvocationView[]>([]);
  const [latestVerifications, setLatestVerifications] = useState<VerificationReportView[]>([]);
  const [artifacts, setArtifacts] = useState<RunArtifactView[]>([]);
  const [immunityCards, setImmunityCards] = useState<ImmunityCardView[]>([]);
  const [asyncTasks, setAsyncTasks] = useState<AsyncTaskView[]>([]);
  const [presets, setPresets] = useState<WorkspacePresetView[]>([]);
  const [candidates, setCandidates] = useState<CrystallizationCandidateView[]>([]);
  const [contract, setContract] = useState<AcceptanceContractView | null>(null);
  const [sources, setSources] = useState<BranchSources>({});
  const loadId = useRef(0);

  const loadAll = useCallback(async () => {
    const id = ++loadId.current;
    setLoading(true);
    try {
      const [branchRes, runRes, immRes, asyncRes, presetRes, candRes, contractRes] = await Promise.all([
        getDomain<{ activeBranchId: string | null; branches: BranchDetailView[] }>(
          `/api/v2/sessions/${session.id}/branches`,
        ),
        getDomain<{
          runs: RunRecordView[];
          recovery: RecoveryView | null;
          latestInvocations: ToolInvocationView[];
          latestVerifications: VerificationReportView[];
          artifacts: RunArtifactView[];
        }>(`/api/v2/sessions/${session.id}/runs`),
        getDomain<{ cards: ImmunityCardView[] }>(
          `/api/v2/immunity?workspaceDir=${encodeURIComponent(session.workspaceDir)}`,
        ),
        getDomain<{ tasks: AsyncTaskView[] }>(
          `/api/v2/sessions/${session.id}/async-tasks`,
        ),
        getDomain<{ presets: WorkspacePresetView[] }>(
          `/api/v2/sessions/${session.id}/presets`,
        ),
        getDomain<{ candidates: CrystallizationCandidateView[] }>(
          `/api/v2/crystallizer/candidates?workspaceDir=${encodeURIComponent(session.workspaceDir)}`,
        ),
        getDomain<{ contract: AcceptanceContractView | null }>(
          `/api/v2/sessions/${session.id}/contract`,
        ),
      ]);
      if (loadId.current !== id) return;
      setSources({
        branches: branchRes, runs: runRes, immunity: immRes, tasks: asyncRes,
        presets: presetRes, candidates: candRes, contract: contractRes,
      });
      setBranches(branchRes.data?.branches ?? []);
      setRuns(runRes.data?.runs ?? []);
      setRecovery(runRes.data?.recovery ?? null);
      setLatestInvocations(runRes.data?.latestInvocations ?? []);
      setLatestVerifications(runRes.data?.latestVerifications ?? []);
      setArtifacts(runRes.data?.artifacts ?? []);
      setImmunityCards(immRes.data?.cards ?? []);
      setAsyncTasks(asyncRes.data?.tasks ?? []);
      setPresets(presetRes.data?.presets ?? []);
      setCandidates(candRes.data?.candidates ?? []);
      setContract(contractRes.data?.contract ?? null);
    } finally {
      if (loadId.current === id) setLoading(false);
    }
  }, [session.id, session.workspaceDir]);

  useEffect(() => {
    void loadAll();
  }, [loadAll, session.updatedAt, session.activeBranchId, session.status]);

  return (
    <div className="flex-1 overflow-y-auto p-3.5 space-y-4">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-1.5 text-[11px] font-medium text-zinc-500">
          <Activity className="w-3.5 h-3.5" />
          运行时观测与分支事务
        </div>
        <button
          type="button"
          onClick={() => void loadAll()}
          className="p-1 rounded-md text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 hover:bg-zinc-200/60 dark:hover:bg-zinc-800 transition"
          aria-label="刷新运行状态与分支数据" data-oa-tip=""
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
        </button>
      </div>

      <AcceptanceContract
        session={session}
        contract={contract}
        sources={sources}
        loadAll={loadAll}
        onToast={onToast}
      />
      <BranchList
        session={session}
        branchRef={branchRef}
        streaming={streaming}
        branches={branches}
        loading={loading}
        sources={sources}
        onSessionMutated={onSessionMutated}
        loadAll={loadAll}
        onToast={onToast}
      />
      <RunHistory
        runs={runs}
        latestInvocations={latestInvocations}
        latestVerifications={latestVerifications}
        artifacts={artifacts}
        recovery={recovery}
        lastRecoveryReport={lastRecoveryReport}
        onOpenArtifactFile={onOpenArtifactFile}
        sources={sources}
        loadAll={loadAll}
      />
      <AsyncTasks
        onOpenArtifactFile={onOpenArtifactFile}
        session={session}
        asyncTasks={asyncTasks}
        sources={sources}
        onToast={onToast}
        onSessionMutated={onSessionMutated}
        loadAll={loadAll}
      />
      <WorkspacePresets
        session={session}
        presets={presets}
        candidates={candidates}
        setCandidates={setCandidates}
        sources={sources}
        onToast={onToast}
        loadAll={loadAll}
      />
      <ImmunityCards
        immunityCards={immunityCards}
        sources={sources}
        onToast={onToast}
        loadAll={loadAll}
      />
    </div>
  );
}
