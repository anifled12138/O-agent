import path from 'node:path';
import { toolPaths } from '../approval.js';
import { promises as fs } from 'node:fs';
import {
  computeDigest,
  type BrowserCheckProposal,
  type CapabilityContract,
  type JsonSchema,
} from '@harness/protocol';
import { safeResolveReal, type KernelPlugin } from '@harness/kernel';
import type { RuntimeHookRegistry, VerificationSpec } from '@harness/runtime';
import { allowedTarget } from './browser.js';
import type { HarnessStore } from '../store.js';
import type { AcceptanceContractRecord } from '../store-evolution.js';

export function browserCheckId(check: NonNullable<AcceptanceContractRecord['browserCheck']>) {
  return 'browser_' + computeDigest(check);
}

export function normalizeBrowserCheck(check: BrowserCheckProposal | null | undefined, cloud = false) {
  if (check == null) return undefined;
  const url = allowedTarget(check.url,cloud);
  for (const key of ['requireVisible','noConsoleErrors','noFailedRequests'] as const) {
    if (check[key] !== undefined && typeof check[key] !== 'boolean') throw new Error(key+' 必须为布尔值');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.href.length > 2048 ||
      !Array.isArray(check.expected) || !check.expected.length ||
      check.expected.some(t => typeof t !== 'string' || !t.trim() || t.length > 300))
    throw new Error('请设置有效的 HTTP(S) 地址和 至少一条页面文字，每条最多 300 字');
  return {
    url:url.href, expected:cleanStringList(check.expected), requireVisible:check.requireVisible ?? true,
    noConsoleErrors:check.noConsoleErrors, noFailedRequests:check.noFailedRequests,
  };
}

const MUTATING_FILE_TOOLS = new Set(['write_file', 'edit_file', 'fs_write', 'apply_patch', 'git_revert_file']);

function normalizeRel(p: string): string {
  const clean = p.replaceAll('\\', '/').replace(/^\.\/+/, '').replace(/\/+$/, '').trim();
  return process.platform === 'win32' ? clean.toLowerCase() : clean;
}

function pathMatchesPrefix(targetPath: string, prefix: string): boolean {
  const t = normalizeRel(targetPath);
  const p = normalizeRel(prefix);
  if (!t || !p) return false;
  return t === p || t.startsWith(`${p}/`);
}

function cleanStringList(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  return Array.from(
    new Set(
      input
        .map((v) => String(v ?? '').trim())
        .filter(Boolean),
    ),
  );
}

/**
 * P0 Task Acceptance Contract Manager (`core:acceptance-contract`).
 * - Persists explicit goal, allowed/forbidden path boundaries, criteria, required files,
 *   and runnable verification commands per session.
 * - Enforces forbidden-path guards in `beforeToolCall` (failClosed: true).
 * - Feeds verification commands into VerificationGate and checks required files in `beforeRunComplete`.
 */
export class AcceptanceContractManager {
  private cloud = true;
  constructor(private readonly store: HarnessStore) {}

  configureBrowserPolicy(cloud:boolean) { this.cloud = cloud; }

  proposeBrowserCheck(sessionId:string, proposal:BrowserCheckProposal) {
    const next = normalizeBrowserCheck(proposal,this.cloud);
    if (!next) throw new Error('Agent 不能清除页面验收条件');
    const previous:BrowserCheckProposal | undefined = this.getContract(sessionId)?.browserCheck;
    if (previous && (previous.url !== next.url || previous.expected.some(text=>!next.expected.includes(text)) ||
        (previous.requireVisible !== false && !next.requireVisible) ||
        (previous.noConsoleErrors && next.noConsoleErrors === false) ||
        (previous.noFailedRequests && next.noFailedRequests === false))) {
      throw new Error('Agent 不可替换或放宽已有页面验收条件');
    }
    next.noConsoleErrors ??= previous?.noConsoleErrors;
    next.noFailedRequests ??= previous?.noFailedRequests;
    return next;
  }

  getContract(sessionId: string): AcceptanceContractRecord | undefined {
    return this.store.evolution.getAcceptanceContract(sessionId);
  }

  upsertContract(
    sessionId: string,
    input: {
      goal?: string;
      allowedPaths?: string[];
      forbiddenPaths?: string[];
      criteria?: string[];
      requiredFiles?: string[];
      verificationCommands?: string[];
      browserCheck?: BrowserCheckProposal | null;
    },
  ): AcceptanceContractRecord {
    const existing = this.store.evolution.getAcceptanceContract(sessionId);
    const goal = (input.goal?.trim() || existing?.goal || '完成当前会话任务');
    const record: AcceptanceContractRecord = {
      sessionId,
      goal,
      allowedPaths: input.allowedPaths !== undefined ? cleanStringList(input.allowedPaths) : (existing?.allowedPaths ?? []),
      forbiddenPaths: input.forbiddenPaths !== undefined ? cleanStringList(input.forbiddenPaths) : (existing?.forbiddenPaths ?? []),
      criteria: input.criteria !== undefined ? cleanStringList(input.criteria) : (existing?.criteria ?? []),
      requiredFiles: input.requiredFiles !== undefined ? cleanStringList(input.requiredFiles) : (existing?.requiredFiles ?? []),
      verificationCommands:
        input.verificationCommands !== undefined
          ? cleanStringList(input.verificationCommands)
          : (existing?.verificationCommands ?? []),
      browserCheck: input.browserCheck === undefined ? existing?.browserCheck : normalizeBrowserCheck(input.browserCheck,this.cloud),
      status: 'active',
      lastViolation: undefined,
      updatedAt: new Date().toISOString(),
    };
    this.store.evolution.saveAcceptanceContract(record);
    const stored = this.getContract(sessionId);
    if (!stored || computeDigest(stored) !== computeDigest(record)) throw new Error('验收契约保存后校验失败');
    return stored;
  }

  markStatus(
    sessionId: string,
    status: AcceptanceContractRecord['status'],
    lastViolation?: string,
  ): void {
    const existing = this.store.evolution.getAcceptanceContract(sessionId);
    if (!existing) return;
    existing.status = status;
    existing.lastViolation = lastViolation;
    existing.updatedAt = new Date().toISOString();
    this.store.evolution.saveAcceptanceContract(existing);
  }

  clearContract(sessionId: string): void {
    this.store.evolution.deleteAcceptanceContract(sessionId);
  }

  buildVerificationSpecs(sessionId: string): VerificationSpec[] {
    const contract = this.getContract(sessionId);
    if (!contract) return [];
    const specs: VerificationSpec[] = [];
    for (const rel of contract.requiredFiles) {
      specs.push({
        id: `contract_file_${rel}`,
        name: `契约必需文件：${rel}`,
        kind: 'file_exists',
        relPath: rel,
      });
    }
    for (const cmd of contract.verificationCommands) {
      specs.push({
        id: `contract_cmd_${computeDigest(cmd).slice(0, 8)}`,
        name: `契约验证命令：${cmd.slice(0, 48)}`,
        kind: 'command',
        command: cmd,
      });
    }
    return specs;
  }
}

function buildContractToolSchema(): CapabilityContract {
  const now = new Date().toISOString();
  const properties: Record<string, JsonSchema> = {
    browserCheck: {
      type:'object',required:['url','expected'],additionalProperties:false,
      properties:{
        url:{type:'string'},expected:{type:'array',items:{type:'string'}},requireVisible:{type:'boolean'},
        noConsoleErrors:{type:'boolean',description:'要求页面无控制台错误或未捕获异常，默认不检查'},
        noFailedRequests:{type:'boolean',description:'要求页面无失败的 HTTP 或 WebSocket 请求，默认不检查'},
      },
      description:'允许来源的完整网址及 至少一条预期文字，默认只检查可见文字。仅可补充已有条件，不能授权访问。',
    },
    goal: { type: 'string', description: '明确的任务交付目标' },
    allowedPaths: { type: 'array', items: { type: 'string' }, description: '允许修改的目录或文件前缀（可选）' },
    forbiddenPaths: { type: 'array', items: { type: 'string' }, description: '禁止修改的目录或文件前缀（强制拦截）' },
    criteria: { type: 'array', items: { type: 'string' }, description: '自然语言验收条款列表' },
    requiredFiles: { type: 'array', items: { type: 'string' }, description: '交付前必须真实存在的工作区文件列表' },
    verificationCommands: { type: 'array', items: { type: 'string' }, description: '交付前必须退出码为 0 的验证命令' },
  };
  return {
    id: 'core.contract.set',
    name: 'set_acceptance_contract',
    version: '2.1.0',
    tier: 'BUILTIN',
    digest: computeDigest({ id: 'core.contract.set', properties }),
    runtimeScope: 'portable',
    effectClass: 'read_only',
    description:
      '为当前复杂任务设定或更新可验证的「任务验收契约」（目标、禁止修改路径、必需交付文件、可执行验证命令）。Runtime 会在写入前强制拦截禁改路径，并在结束前通过 VerificationGate 验证达标。',
    tags: ['core', 'runtime', 'acceptance-contract'],
    inputSchema: { type: 'object', properties, required: ['goal'] },
    outputSchema: { type: 'object' },
    permissions: {
      fsReadPaths: ['.'],
      fsWritePaths: [],
      netHttpsHosts: [],
      secretNames: [],
      trustedCommands: [],
      maxMemoryMb: 128,
      timeoutMs: 10_000,
    },
    status: 'active',
    evidenceCount: 1,
    createdAt: now,
    updatedAt: now,
  };
}

export function createAcceptanceContractPlugin(params: {
  manager: AcceptanceContractManager;
  hooks: RuntimeHookRegistry;
}): KernelPlugin {
  const { manager, hooks } = params;
  return {
    id: 'core:acceptance-contract',
    name: '任务验收契约与边界门禁',
    provides: ['acceptance.contract'],
    setup(kernel, scope) {
      kernel.provideService(scope, 'acceptance.contract', manager);

      kernel.registerScopedCapability(scope, buildContractToolSchema(), async (args, ctx) => {
        const sessionId = ctx.sessionId ?? ctx.taskId;
        const saved = manager.upsertContract(sessionId, {
          browserCheck: args.browserCheck === undefined ? undefined :
            manager.proposeBrowserCheck(sessionId,args.browserCheck as BrowserCheckProposal),
          goal: args.goal ? String(args.goal) : undefined,
          allowedPaths: Array.isArray(args.allowedPaths) ? args.allowedPaths.map(String) : undefined,
          forbiddenPaths: Array.isArray(args.forbiddenPaths) ? args.forbiddenPaths.map(String) : undefined,
          criteria: Array.isArray(args.criteria) ? args.criteria.map(String) : undefined,
          requiredFiles: Array.isArray(args.requiredFiles) ? args.requiredFiles.map(String) : undefined,
          verificationCommands: Array.isArray(args.verificationCommands)
            ? args.verificationCommands.map(String)
            : undefined,
        });
        return {
          output: { ok: true, contract: saved },
          summary: `已更新任务验收契约（${saved.requiredFiles.length} 项必需文件，${saved.forbiddenPaths.length} 项禁改边界，${saved.verificationCommands.length} 条验证命令）`,
        };
      });

      hooks.register(
        {
          id: 'plugin:acceptance-contract',
          priority: 20,
          failClosed: true,
          beforeToolCall: (ctx) => {
            if (!MUTATING_FILE_TOOLS.has(ctx.toolCall.name)) return { action: 'allow' };
            const contract = manager.getContract(ctx.sessionId);
            if (!contract) return { action: 'allow' };
            if (!contract.allowedPaths.length && !contract.forbiddenPaths.length) return { action: 'allow' };
            const targets = toolPaths(ctx.toolCall.name, ctx.toolCall.arguments);
            if (!targets.length) return { action: 'deny', reason: '无法核实契约写入路径' };
            for (const target of targets) {
              const rawPath = path.relative(ctx.workspaceDir, path.resolve(ctx.workspaceDir, target));
              const hitForbidden = contract.forbiddenPaths.find((fp) => pathMatchesPrefix(rawPath, fp));
              if (hitForbidden) {
                const reason = `违反任务验收契约：禁止修改路径 "${hitForbidden}"（尝试写入 ${rawPath}）`;
                manager.markStatus(ctx.sessionId, 'violated', reason);
                return { action: 'deny', reason };
              }

              if (
                contract.allowedPaths.length > 0 &&
                !contract.allowedPaths.some((ap) => pathMatchesPrefix(rawPath, ap))
              ) {
                const reason = `超出任务验收契约允许范围：仅允许修改 [${contract.allowedPaths.join(', ')}]（尝试写入 ${rawPath}）`;
                manager.markStatus(ctx.sessionId, 'violated', reason);
                return { action: 'deny', reason };
              }
            }
            return { action: 'allow' };
          },
          afterVerification: (ctx) => {
            const contract = manager.getContract(ctx.sessionId);
            if (contract?.browserCheck && ctx.verification.status === 'failed')
              manager.markStatus(ctx.sessionId,'violated',ctx.verification.summary);
          },
          beforeRunComplete: async (ctx) => {
            const contract = manager.getContract(ctx.sessionId);
            if (!contract || (!ctx.verification && contract.status === 'satisfied')) return;

            if (contract.browserCheck && !ctx.verification?.checks.some(c =>
              c.id === browserCheckId(contract.browserCheck!) && c.passed)) {
              return { action:'continue', reason:'页面验收条件已变化，请按当前契约重新核验' };
            }
            const missingFiles: string[] = [];
            for (const rel of contract.requiredFiles) {
              try {
                const abs = await safeResolveReal(ctx.workspaceDir, rel);
                const st = await fs.stat(abs);
                if (!st.isFile()) missingFiles.push(rel);
              } catch {
                missingFiles.push(rel);
              }
            }

            if (missingFiles.length > 0) {
              return {
                action: 'continue',
                reason: `任务验收契约尚未满足：缺少必需交付文件 [${missingFiles.join(', ')}]，请补齐并验证后再交付。`,
              };
            }

            if (ctx.verification?.status === 'failed') {
              return {
                action: 'continue',
                reason: `任务验收契约验证未通过：${ctx.verification.summary}，请修复失败项后再结束。`,
              };
            }

            manager.markStatus(ctx.sessionId, 'satisfied', undefined);
          },
        },
        scope,
      );
    },
  };
}
