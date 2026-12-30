import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import {
  apiFetch,
  DEFAULT_PERMISSION_PROFILE,
  buildOrderedEnabledModels,
  effortChoices,
  recommendedEffortForModel,
  type ChatMessageItem,
  type ChatSession,
  type CloudLinkStatus,
  type ContextRecoveryReport,
  type ContextStats,
  type HealthInfo,
  type MessageAttachment,
  type PendingApproval,
  type PendingQuestion,
  type PermissionProfile,
  type ProviderItem,
  type RuntimeNodeInfo,
  type SteeringMessageView,
  type WorkspaceFile,
} from '../api';
import { type DomainState } from '../services/httpClient';
import { type WorkspaceProjectContextView } from '../services/workbenchApi';
import type { PageKey, RightDrawerTab } from './useWorkbenchUI';

export interface ComposerDefaults {
  providerId: string;
  model: string;
  effort: string;
  effortByModel: Record<string, string>;
}

export type PendingEffect = { id: string; toolName: string; startedAt: string; argsDigest: string };
export interface CompactSavingsView {
  beforeTokens: number;
  afterTokens: number;
  savedTokens: number;
  savedPercent: number;
}

export interface SessionParams {
  health: HealthInfo | null;
  nodes: RuntimeNodeInfo[];
  cloudLink: CloudLinkStatus | null;
  providers: ProviderItem[];
  modelOrder: string[];
  sessions: ChatSession[];
  setSessions: Dispatch<SetStateAction<ChatSession[]>>;
  refreshGlobal: () => Promise<void>;
  setPage: (page: PageKey) => void;
  setRightOpen: (open: boolean) => void;
  forceOpenDrawerTab: (tab: RightDrawerTab) => void;
  showToast: (msg: string, err?: boolean) => void;
}

export type SessionState = ReturnType<typeof useSessionState>;

export function useSessionState({ sessions, providers, modelOrder }: SessionParams) {
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessageItem[]>([]);
  const [contextStats, setContextStats] = useState<ContextStats | null>(null);
  const [pendingApprovals, setPendingApprovals] = useState<PendingApproval[]>([]);
  const [pendingQuestions, setPendingQuestions] = useState<PendingQuestion[]>([]);
  const [effects, setEffects] = useState<{ session: string; rows: PendingEffect[] }>();
  const [resolvingEffect, setResolvingEffect] = useState(false);

  const [input, setInput] = useState('');
  const [attachments, setAttachments] = useState<MessageAttachment[]>([]);
  const [uploadingFiles, setUploadingFiles] = useState(false);
  const [compacting, setCompacting] = useState(false);
  const [selectedProviderId, setSelectedProviderId] = useState<string>('');
  const [selectedModel, setSelectedModel] = useState<string>('');
  const [turnEffort, setTurnEffort] = useState('');
  const [composerDefaults, setComposerDefaults] = useState<ComposerDefaults>({
    providerId: '',
    model: '',
    effort: '',
    effortByModel: {},
  });
  const [defaultsLoaded, setDefaultsLoaded] = useState(false);
  const [defaultPermission, setDefaultPermission] = useState<PermissionProfile>(DEFAULT_PERMISSION_PROFILE);

  const [streaming, setStreaming] = useState(false);
  const [streamingMsg, setStreamingMsg] = useState<ChatMessageItem | null>(null);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [pendingSteering, setPendingSteering] = useState<SteeringMessageView[]>([]);
  const [lastRecoveryReport, setLastRecoveryReport] = useState<ContextRecoveryReport | null>(null);
  const [lastCompactSavings, setLastCompactSavings] = useState<CompactSavingsView | null>(null);

  // Live workspace context & files for @ mentions in MinimalComposer
  const [sessionFailure, setSessionFailure] = useState<DomainState>();
  const [workspaceFiles, setWorkspaceFiles] = useState<WorkspaceFile[]>([]);
  const [workspaceContext, setWorkspaceContext] = useState<WorkspaceProjectContextView>({
    rulesFile: null,
    skills: [],
  });

  const abortRef = useRef<AbortController | null>(null);
  const reconnectAbortRef = useRef<AbortController | null>(null);
  const activeSessionIdRef = useRef<string | null>(null);
  const skipResetForSessionRef = useRef<string | null>(null);
  const loadSeqRef = useRef(0);
  const creatingSessionRef = useRef<Promise<ChatSession> | null>(null);
  const selectedModelRef = useRef<{ providerId: string; model: string }>({ providerId: '', model: '' });
  const composerDefaultsRef = useRef<ComposerDefaults>(composerDefaults);

  activeSessionIdRef.current = activeSessionId;
  selectedModelRef.current = { providerId: selectedProviderId, model: selectedModel };
  composerDefaultsRef.current = composerDefaults;

  // Load persisted composer defaults (last user-chosen model + effort) from backend SQLite
  useEffect(() => {
    let cancelled = false;
    void apiFetch<ComposerDefaults>('/api/v2/settings/composer-defaults')
      .then((res) => {
        if (cancelled) return;
        const normalized: ComposerDefaults = {
          providerId: typeof res?.providerId === 'string' ? res.providerId : '',
          model: typeof res?.model === 'string' ? res.model : '',
          effort: typeof res?.effort === 'string' && res.effort !== 'auto' ? res.effort : '',
          effortByModel:
            res?.effortByModel && typeof res.effortByModel === 'object' ? res.effortByModel : {},
        };
        setComposerDefaults(normalized);
        composerDefaultsRef.current = normalized;
      })
      .catch(() => {
        // Older backend or locked auth before unlock — fall back to ordered enabled models
      })
      .finally(() => {
        if (!cancelled) setDefaultsLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const persistComposerDefaults = useCallback((patch: Partial<ComposerDefaults>) => {
    const prev = composerDefaultsRef.current;
    const next: ComposerDefaults = {
      providerId: patch.providerId ?? prev.providerId,
      model: patch.model ?? prev.model,
      effort: patch.effort !== undefined ? (patch.effort === 'auto' ? '' : patch.effort) : prev.effort,
      effortByModel: patch.effortByModel ?? prev.effortByModel,
    };
    composerDefaultsRef.current = next;
    setComposerDefaults(next);
    void apiFetch<ComposerDefaults>('/api/v2/settings/composer-defaults', {
      method: 'PUT',
      body: JSON.stringify(next),
    })
      .then((saved) => {
        if (saved && typeof saved === 'object') {
          composerDefaultsRef.current = saved;
          setComposerDefaults(saved);
        }
      })
      .catch(() => {
        // Non-fatal: UI still reflects current session selection
      });
  }, []);

  const resolveEffortForModel = useCallback(
    (provId: string, modelId: string, overrideDefaults?: ComposerDefaults): string => {
      const ordered = buildOrderedEnabledModels(providers, modelOrder);
      const entry = ordered.find((e) => e.key === `${provId}::${modelId}`);
      if (!entry?.model.supportsReasoning) return '';
      const valid = effortChoices(entry.model.limits?.efforts) ?? [];
      if (valid.length === 0) return '';
      const prefs = overrideDefaults ?? composerDefaultsRef.current;
      const saved = prefs.effortByModel[entry.key] || (prefs.providerId === provId && prefs.model === modelId ? prefs.effort : '');
      if (saved && saved !== 'auto' && valid.includes(saved)) return saved;
      return recommendedEffortForModel(entry.model);
    },
    [providers, modelOrder],
  );

  // Sync selected model + concrete effort with persisted defaults & enabled models
  useEffect(() => {
    const ordered = buildOrderedEnabledModels(providers, modelOrder);
    if (ordered.length === 0) {
      setSelectedProviderId('');
      setSelectedModel('');
      setTurnEffort('');
      return;
    }
    const currentKey = `${selectedModelRef.current.providerId}::${selectedModelRef.current.model}`;
    const hasCurrent = ordered.some((e) => e.key === currentKey);
    if (!hasCurrent) {
      const pref = composerDefaultsRef.current;
      const preferredEntry =
        pref.providerId && pref.model
          ? ordered.find((e) => e.key === `${pref.providerId}::${pref.model}`)
          : undefined;
      const target = preferredEntry ?? ordered[0];
      setSelectedProviderId(target.providerId);
      setSelectedModel(target.model.id);
      setTurnEffort(resolveEffortForModel(target.providerId, target.model.id));
    } else if (defaultsLoaded) {
      // Ensure concrete effort is populated for the active reasoning model
      const entry = ordered.find((e) => e.key === currentKey);
      if (entry?.model.supportsReasoning) {
        const valid = effortChoices(entry.model.limits?.efforts) ?? [];
        setTurnEffort((prev) =>
          prev && valid.includes(prev) ? prev : resolveEffortForModel(entry.providerId, entry.model.id),
        );
      } else {
        setTurnEffort('');
      }
    }
  }, [providers, modelOrder, defaultsLoaded, composerDefaults.providerId, composerDefaults.model, resolveEffortForModel]);

  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? null;

  return {
    activeSessionId, setActiveSessionId, messages, setMessages, contextStats, setContextStats,
    pendingApprovals, setPendingApprovals, pendingQuestions, setPendingQuestions, effects, setEffects,
    resolvingEffect, setResolvingEffect, input, setInput, attachments, setAttachments, uploadingFiles,
    setUploadingFiles, compacting, setCompacting, selectedProviderId, setSelectedProviderId,
    selectedModel, setSelectedModel, turnEffort, setTurnEffort, composerDefaults,
    persistComposerDefaults, resolveEffortForModel, defaultPermission,
    setDefaultPermission, streaming, setStreaming, streamingMsg, setStreamingMsg, activeRunId,
    setActiveRunId, pendingSteering, setPendingSteering, lastRecoveryReport, setLastRecoveryReport, lastCompactSavings,
    setLastCompactSavings, sessionFailure, setSessionFailure, workspaceFiles, setWorkspaceFiles,
    workspaceContext, setWorkspaceContext, abortRef, reconnectAbortRef, activeSessionIdRef,
    skipResetForSessionRef, loadSeqRef, creatingSessionRef, selectedModelRef, composerDefaultsRef, activeSession,
  };
}
