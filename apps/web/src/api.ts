import type { BranchPreviewView, ChatStreamEvent, MessageAttachment, ModelOption, ProviderItem } from '../../../packages/protocol/src/api/workbench.js';
import type { PermissionProfile } from '../../../packages/protocol/src/permissions.js';
import { apiFetch, subscribeAuthSse } from './services/httpClient.js';
export { DEFAULT_PERMISSION_PROFILE, PERMISSION_PROFILES, type PermissionProfile } from '../../../packages/protocol/src/permissions.js';
export { apiFetch, clearAuthToken, getAuthToken, setAuthToken } from './services/httpClient.js';

export interface DesktopBridge {
  isDesktop: boolean;
  platform: string;
  safeMode?: boolean;
  safeModeReason?: string;
  pickDirectory: () => Promise<string | null>;
  pickFile?: (options?: {
    title?: string;
    filters?: Array<{ name: string; extensions: string[] }>;
  }) => Promise<string | null>;
  openPath: (targetPath: string) => Promise<boolean>;
  openExternal: (url: string) => Promise<boolean>;
  getInfo: () => Promise<{ isDesktop: boolean; platform: string; dataDir: string; port: number }>;
  notify?: (payload: { title: string; body: string; sessionId?: string; silent?: boolean }) => Promise<boolean>;
  reportBootPhase?: (phase: string, meta?: Record<string, unknown>) => Promise<void>;
  setTitleBarTheme?: (payload: { dark: boolean; symbolColor?: string }) => Promise<boolean>;
}

declare global {
  interface Window {
    oDesktop?: DesktopBridge;
  }
}

export const effortNames: Record<string, string> = {
  adaptive: '智能',
  '': '默认',
  none: '关闭',
  off: '关闭',
  minimal: '最低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最大',
};

export function effortChoices(levels?: string[]): string[] | undefined {
  if (!levels?.length) return undefined;
  const concrete = levels.filter((e) => e && e !== 'auto');
  return concrete.length > 0 ? concrete : undefined;
}

export function recommendedEffortForModel(model?: ModelOption): string {
  if (!model?.supportsReasoning) return '';
  const choices = effortChoices(model.limits?.efforts);
  if (!choices?.length) return '';
  if (model.effort && model.effort !== 'auto' && choices.includes(model.effort)) return model.effort;
  if (choices.includes('medium')) return 'medium';
  if (choices.includes('high')) return 'high';
  const nonOff = choices.filter((e) => e !== 'none' && e !== 'off');
  return nonOff[Math.floor(nonOff.length / 2)] ?? choices[0];
}

export interface EnabledModelEntry {
  key: string;
  providerId: string;
  providerName: string;
  providerKind: ProviderItem['kind'];
  isDefaultProvider: boolean;
  model: ModelOption;
  isProviderDefaultModel: boolean;
}

/**
 * Single source of truth for building the ordered list of all enabled models across all providers.
 * Used identically by GlobalModelsOverview and the Chat Composer dropdown.
 */
export function buildOrderedEnabledModels(
  providers: ProviderItem[],
  modelOrder: string[],
): EnabledModelEntry[] {
  const entries: EnabledModelEntry[] = [];
  for (const p of providers) {
    const list =
      p.models?.length > 0
        ? p.models.filter((m) => m.enabled)
        : (p.enabledModels?.length ? p.enabledModels : [p.model]).map((id) => ({
            id,
            enabled: true,
            contextWindow: p.contextWindow || 128000,
            supportsVision: false,
          }));
    for (const m of list) {
      entries.push({
        key: `${p.id}::${m.id}`,
        providerId: p.id,
        providerName: p.name,
        providerKind: p.kind,
        isDefaultProvider: p.isDefault,
        model: m,
        isProviderDefaultModel: p.model === m.id,
      });
    }
  }

  const orderIndex = new Map(modelOrder.map((k, idx) => [k, idx]));
  return entries.sort((a, b) => {
    const ia = orderIndex.get(a.key);
    const ib = orderIndex.get(b.key);
    if (ia !== undefined && ib !== undefined) return ia - ib;
    if (ia !== undefined) return -1;
    if (ib !== undefined) return 1;
    if (a.isDefaultProvider !== b.isDefaultProvider) return a.isDefaultProvider ? -1 : 1;
    if (a.isProviderDefaultModel !== b.isProviderDefaultModel) return a.isProviderDefaultModel ? -1 : 1;
    return 0;
  });
}

export const permissionLabels: Record<PermissionProfile, string> = {
  workspace_auto: '工作区自动',
  full_auto: '完全免审',
  ask_every_time: '每次确认',
};

export const permissionDescriptions: Record<PermissionProfile, string> = {
  workspace_auto: '工作区内修改自动放行，命令与越界写入需确认',
  full_auto: '读写、命令与外部工具免确认自动执行',
  ask_every_time: '仅只读放行，写入与命令逐次确认',
};

export async function previewSessionBranch(sessionId: string, branchId: string): Promise<BranchPreviewView> {
  const view = await apiFetch<BranchPreviewView>(
    `/api/v2/sessions/${encodeURIComponent(sessionId)}/branches/${encodeURIComponent(branchId)}/preview`,
    { cache: 'no-store' },
  );
  if (view.branchId !== branchId || !view.workspaceDiff || !view.abortDiff) throw new Error('分支预览无效，请重试');
  return view;
}

export async function streamChatTurn(
  sessionId: string,
  payload: {
    content: string;
    attachments?: MessageAttachment[];
    providerId?: string;
    model?: string;
    effort?: string;
    taskMode?: 'continue' | 'new';
  },
  onEvent: (ev: ChatStreamEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  return subscribeAuthSse(`/api/v2/sessions/${sessionId}/chat`, onEvent, {
    method: 'POST',
    body: JSON.stringify(payload),
    signal,
  });
}

export async function streamStepRewrite(
  sessionId: string,
  stepId: string,
  payload: { instruction?: string; restoreCheckpoint?: boolean },
  onEvent: (ev: ChatStreamEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  return subscribeAuthSse(`/api/v2/sessions/${sessionId}/steps/${encodeURIComponent(stepId)}/rewrite`, onEvent, {
    method: 'POST',
    body: JSON.stringify(payload),
    signal,
  });
}

export async function subscribeSessionStream(
  sessionId: string,
  onEvent: (ev: ChatStreamEvent) => void,
  signal?: AbortSignal,
  fromIndex = 0,
): Promise<void> {
  return subscribeAuthSse(`/api/v2/sessions/${sessionId}/stream?from=${fromIndex}`, onEvent, { signal });
}

// Re-export browser-safe frozen API contracts for Track 1 frontend consumers
export type * from '../../../packages/protocol/src/api/index.js';
