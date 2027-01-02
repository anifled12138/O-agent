import path from 'node:path';
import { promises as fs } from 'node:fs';
import { newId } from '@harness/protocol';
import { captureWorkspaceSnapshot, restoreWorkspaceSnapshot } from '@harness/dag';
import type { ChatSession, ExperienceNote, StoredCustomTool, StoredMessage } from './store.js';
import type { ServerRouteContext } from './routes/index.js';

export interface SessionTransferBundle {
  bundleVersion: 3;
  mode: 'workspace_copy';
  sourceNodeId: string;
  sourceNodeName: string;
  exportedAt: string;
  session: Pick<
    ChatSession,
    'title' | 'planSteps' | 'permissionProfile' | 'compactedSummary' | 'model'
  >;
  messages: StoredMessage[];
  workspaceTreeHash: string;
  workspaceFiles: Record<string, string>;
  customTools: StoredCustomTool[];
  notes: ExperienceNote[];
}

type TransferContext = Pick<ServerRouteContext, 'config' | 'store' | 'runManager' | 'toolManager' | 'getDefaultWorkspacesRoot'>;

export async function exportSessionBundle(ctx: TransferContext, sessionId: string): Promise<SessionTransferBundle> {
  const session = ctx.store.getSession(sessionId);
  if (!session) throw new Error('会话不存在');
  if (session.executionNodeId !== ctx.config.runtimeId) throw new Error('请在项目所在设备导出工作区');
  ctx.store.runtime.assertReconciled(sessionId);
  ctx.store.workspace.assertNoRewrite(sessionId);
  if (
    session.activeBranchId ||
    ctx.store.runtime.getActiveLease(sessionId) ||
    ctx.store.async.listRunningTasks(sessionId).length
  ) {
    throw new Error('请先结束运行、后台任务和探索分支');
  }
  return ctx.runManager.withIdleSession(sessionId, async () => {
    const snap = await captureWorkspaceSnapshot(session.workspaceDir, true);
    ctx.store.runtime.assertReconciled(sessionId);
    const latest = ctx.store.getSession(sessionId);
    if (
      !latest ||
      latest.activeBranchId ||
      latest.updatedAt !== session.updatedAt ||
      ctx.store.async.listRunningTasks(sessionId).length ||
      ctx.store.runtime.getActiveLease(sessionId)
    ) {
      throw new Error('会话在复制期间发生变更，请重试');
    }
    if (snap.captureStatus !== 'complete') {
      throw new Error(`工作区快照不完整（跳过 ${snap.skipped.length} 项），无法复制工作区`);
    }
    return {
      bundleVersion: 3,
      mode: 'workspace_copy',
      sourceNodeId: ctx.config.runtimeId,
      sourceNodeName: ctx.config.runtimeName,
      exportedAt: new Date().toISOString(),
      session: {
        title: session.title,
        planSteps: session.planSteps.map((s) => ({ ...s, checkpointId: undefined })),
        permissionProfile: session.permissionProfile,
        compactedSummary: session.compactedSummary,
        model: session.model,
      },
      messages: ctx.store.listMessages(session.id).map((m) => ({ ...m, checkpointId: undefined })),
      workspaceTreeHash: snap.workspaceTreeHash,
      workspaceFiles: snap.workspaceSnapshot,
      customTools: ctx.toolManager.listPublishedTools(),
      notes: ctx.store.listNotes().filter((n) => n.enabled),
    };
  });
}

export async function importSessionBundle(
  ctx: TransferContext,
  bundle: SessionTransferBundle,
  titleSuffix?: string,
): Promise<{
  session: ChatSession;
  fileCount: number;
  messageCount: number;
  importedToolCount: number;
  workspaceVerified: boolean;
  transferMode: 'workspace_copy';
}> {
  if (bundle.bundleVersion !== 3 || bundle.mode !== 'workspace_copy') {
    throw new Error('不支持旧版迁移包，请升级源设备并重新导出');
  }
  for (const [rel, val] of Object.entries(bundle.workspaceFiles ?? {})) {
    if (typeof val === 'string' && val.startsWith('cas:')) {
      throw new Error(`远端迁移包包含非便携本机 CAS 引用: ${rel}`);
    }
  }
  const newSessionId = newId('sess');
  const newWsDir = path.join(ctx.getDefaultWorkspacesRoot(), newSessionId);
  await fs.mkdir(newWsDir, { recursive: true });
  const restored = await restoreWorkspaceSnapshot(
    newWsDir,
    bundle.workspaceFiles ?? {},
    bundle.workspaceTreeHash,
  );

  if (!restored.verified) throw new Error('工作区复制校验失败');
  const defaultProv = ctx.store.listProviders()[0];
  const now = new Date().toISOString();
  const baseTitle = bundle.session?.title || '接管会话';
  const handedSession: ChatSession = {
    id: newSessionId,
    title: titleSuffix ? `${baseTitle}${titleSuffix}` : baseTitle,
    providerId: defaultProv?.id ?? null,
    model: defaultProv?.model ?? bundle.session?.model ?? null,
    executionNodeId: ctx.config.runtimeId,
    workspaceDir: newWsDir,
    permissionProfile: bundle.session?.permissionProfile ?? 'workspace_auto',
    compactedSummary: bundle.session?.compactedSummary,
    status: 'idle',
    planSteps: Array.isArray(bundle.session?.planSteps)
      ? bundle.session.planSteps.map((step) => ({ ...step, checkpointId: undefined }))
      : [],
    createdAt: now,
    updatedAt: now,
  };
  ctx.store.createSession(handedSession);

  const msgs = Array.isArray(bundle.messages) ? bundle.messages : [];
  for (const m of msgs) {
    ctx.store.saveMessage({ ...m, checkpointId: undefined, id: newId('msg'), sessionId: newSessionId });
  }

  let importedToolCount = 0;
  for (const t of bundle.customTools ?? []) {
    if (!t?.name || !t?.sourceCode) continue;
    if (ctx.toolManager.listAllTools().some(tool => tool.name === t.name)) continue;
    try {
      await ctx.toolManager.createTool({
        name: t.name,
        description: t.description,
        sourceCode: t.sourceCode,
        sampleInput: t.sampleInput,
        tier: t.tier === 'L3_RELEASE' ? 'L3_RELEASE' : 'L1_FRAGMENT',
        permissions: t.permissions,
        workspaceDir: newWsDir,
      });
      importedToolCount += 1;
    } catch (error) {
      console.warn('Skipped tool during session import', t.name, error);
    }
  }

  return {
    session: handedSession,
    fileCount: Object.keys(bundle.workspaceFiles ?? {}).length,
    messageCount: msgs.length,
    importedToolCount,
    workspaceVerified: restored.verified,
    transferMode: 'workspace_copy',
  };
}
