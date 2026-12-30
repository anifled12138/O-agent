import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import {
  DEFAULT_PERMISSION_PROFILE, buildOrderedEnabledModels, type ChatMessageItem, type ChatSession, type CloudLinkStatus, type ContextRecoveryReport, type ContextStats, type HealthInfo, type MessageAttachment, type PendingApproval, type PendingQuestion, type PermissionProfile, type ProviderItem, type RuntimeNodeInfo, type WorkspaceFile,
} from '../api';
import { type DomainState } from '../services/httpClient';
import { type WorkspaceProjectContextView } from '../services/workbenchApi';
import type { PageKey, RightDrawerTab } from './useWorkbenchUI';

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
  const [defaultPermission, setDefaultPermission] = useState<PermissionProfile>(DEFAULT_PERMISSION_PROFILE);

  const [streaming, setStreaming] = useState(false);
  const [streamingMsg, setStreamingMsg] = useState<ChatMessageItem | null>(null);
  const [pendingSteerCount, setPendingSteerCount] = useState(0);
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

  activeSessionIdRef.current = activeSessionId;
  selectedModelRef.current = { providerId: selectedProviderId, model: selectedModel };

  useEffect(() => {
    setTurnEffort('');
  }, [activeSessionId, selectedProviderId, selectedModel]);

  // Keep selected model synced with ordered enabled providers
  useEffect(() => {
    const ordered = buildOrderedEnabledModels(providers, modelOrder);
    if (ordered.length > 0) {
      const currentKey = `${selectedModelRef.current.providerId}::${selectedModelRef.current.model}`;
      if (!ordered.some((e) => e.key === currentKey)) {
        setSelectedProviderId(ordered[0].providerId);
        setSelectedModel(ordered[0].model.id);
      }
    } else {
      setSelectedProviderId('');
      setSelectedModel('');
    }
  }, [providers, modelOrder]);

  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? null;

  return {
    activeSessionId, setActiveSessionId, messages, setMessages, contextStats, setContextStats,
    pendingApprovals, setPendingApprovals, pendingQuestions, setPendingQuestions, effects, setEffects,
    resolvingEffect, setResolvingEffect, input, setInput, attachments, setAttachments, uploadingFiles,
    setUploadingFiles, compacting, setCompacting, selectedProviderId, setSelectedProviderId,
    selectedModel, setSelectedModel, turnEffort, setTurnEffort, defaultPermission,
    setDefaultPermission, streaming, setStreaming, streamingMsg, setStreamingMsg, pendingSteerCount,
    setPendingSteerCount, lastRecoveryReport, setLastRecoveryReport, lastCompactSavings,
    setLastCompactSavings, sessionFailure, setSessionFailure, workspaceFiles, setWorkspaceFiles,
    workspaceContext, setWorkspaceContext, abortRef, reconnectAbortRef, activeSessionIdRef,
    skipResetForSessionRef, loadSeqRef, creatingSessionRef, selectedModelRef, activeSession,
  };
}
