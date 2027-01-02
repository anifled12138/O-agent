import { safeResolveReal } from '@harness/kernel';
import { randomUUID, createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  computeDigest,
  type CapabilityContract,
  type PermissionManifest,
} from '@harness/protocol';
import type { ToolAssertion, ToolWorkshopManager } from './tool-manager.js';
import type { BranchStagingManager } from './plugins/branch-staging.js';
import type { CronScheduler } from './scheduler.js';
import type { ChatSession } from './store.js';

export const BOOTSTRAP_META_TOOL_NAMES = new Set([
  'create_tool',
  'inspect_tool',
  'update_tool',
  'promote_tool',
  'save_skill',
  'register_automation',
]);

function makeMetaContract(params: {
  id: string;
  name: string;
  effectClass: CapabilityContract['effectClass'];
  description: string;
  inputSchema: CapabilityContract['inputSchema'];
}): CapabilityContract {
  const now = new Date().toISOString();
  return {
    id: params.id,
    name: params.name,
    version: '2.2.0',
    tier: 'BUILTIN',
    digest: computeDigest({ id: params.id, name: params.name, v: '2.2.0' }),
    runtimeScope: 'portable',
    effectClass: params.effectClass,
    description: params.description,
    tags: ['bootstrap', 'meta'],
    inputSchema: params.inputSchema,
    outputSchema: { type: 'object' },
    permissions: {
      fsReadPaths: [],
      fsWritePaths: [],
      netHttpsHosts: [],
      secretNames: [],
      trustedCommands: [],
      maxMemoryMb: 64,
      timeoutMs: 10000,
    },
    status: 'active',
    evidenceCount: 0,
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Full 6-tool Self-Bootstrapping Meta-Suite (`core:bootstrap` plugin).
 * Publishes canonical bundle revisions for L1 functions and user-approved L3 plugins,
 * inspect & self-heal existing tools, promote verified tools to L2, crystallize Skills,
 * and register approved recurring automations. Branch drafts stay isolated until commit.
 * Authoring samples run in isolation; publishing never repeats their live side effects.
 */
export function buildBootstrapMetaContracts(): CapabilityContract[] {
  return [
    makeMetaContract({
      id: 'bootstrap.create_tool',
      name: 'create_tool',
      effectClass: 'idempotent',
      description:
        '现场编写、通过安全审计与沙箱测试并永久热挂载一个可复用工具。默认创建 L1 纯函数 `(input) => ({...})`（零 I/O）；若需读取工作区文件或访问公开 HTTPS 接口，可设 tier="L3_RELEASE" 并声明最小 permissions（签名 `async (input, broker) => ({...})`，支持 `broker.fs.read/write` 与 `broker.http.fetch`，按会话权限审批）。',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '工具英文标识符（如 parse_csv_metrics 或 fetch_arxiv）' },
          description: { type: 'string', description: '简洁说明该工具的功能与适用场景' },
          tier: {
            type: 'string',
            enum: ['L1_FRAGMENT', 'L3_RELEASE'],
            description: '默认 L1_FRAGMENT（纯计算）；需要文件或 HTTPS 能力时填 L3_RELEASE',
          },
          sourceCode: {
            type: 'string',
            description:
              'L1 为 `(input) => ({ ... })`；L3 为 `async (input, broker) => ({ ... })`，严禁使用 require/import/process/eval/Function',
          },
          sampleInput: { type: 'object', description: '用于验证该工具的示例 JSON 输入对象' },
          permissions: {
            type: 'object',
            description: '仅 L3_RELEASE 需要：最小权限清单',
            properties: {
              fsReadPaths: { type: 'array', items: { type: 'string' }, description: '允许读取的工作区相对路径，如 ["."]' },
              fsWritePaths: { type: 'array', items: { type: 'string' }, description: '允许写入的工作区相对路径，如 ["out"]' },
              netHttpsHosts: { type: 'array', items: { type: 'string' }, description: '允许访问的 HTTPS 域名白名单，如 ["export.arxiv.org"]' },
              timeoutMs: { type: 'integer', description: '超时毫秒数（500~30000）' },
            },
          },
        },
        required: ['name', 'description', 'sourceCode', 'sampleInput'],
      },
    }),

    makeMetaContract({
      id: 'bootstrap.inspect_tool',
      name: 'inspect_tool',
      effectClass: 'read_only',
      description:
        '查看已有自举工具的源码、等级（L1/L2/L3）、权限清单、验证次数与历史版本。不传 nameOrId 时列出所有已保存的自定义工具摘要。',
      inputSchema: {
        type: 'object',
        properties: {
          nameOrId: { type: 'string', description: '可选：要查看的工具名或 ID；留空则列出全部自定义工具' },
        },
      },
    }),

    makeMetaContract({
      id: 'bootstrap.update_tool',
      name: 'update_tool',
      effectClass: 'compensatable',
      description:
        '自我修复或演进已有自定义工具的源码、描述、示例输入或权限。提交前会自动通过安全审计与沙箱测试，保留旧版本快照并 2PC 热更新（失败则原版本不受影响）。',
      inputSchema: {
        type: 'object',
        properties: {
          nameOrId: { type: 'string', description: '要修改的工具名称或 ID' },
          sourceCode: { type: 'string', description: '修复或升级后的完整源码' },
          description: { type: 'string', description: '可选：更新工具描述' },
          sampleInput: { type: 'object', description: '可选：更新验证输入 JSON' },
          note: { type: 'string', description: '本次修复或演进说明' },
          permissions: {
            type: 'object',
            description: '可选（仅 L3）：更新权限清单（按会话权限审批）',
            properties: {
              fsReadPaths: { type: 'array', items: { type: 'string' } },
              fsWritePaths: { type: 'array', items: { type: 'string' } },
              netHttpsHosts: { type: 'array', items: { type: 'string' } },
              timeoutMs: { type: 'integer' },
            },
          },
        },
        required: ['nameOrId'],
      },
    }),

    makeMetaContract({
      id: 'bootstrap.promote_tool',
      name: 'promote_tool',
      effectClass: 'idempotent',
      description:
        '对已经过验证的自举工具发起等级固化升级：L1→L2（执行确定性回放一致性校验）或 L2→L3（升级为受控 Broker 插件，按会话权限审批）。',
      inputSchema: {
        type: 'object',
        properties: {
          nameOrId: { type: 'string', description: '要升级的工具名称或 ID' },
          permissions: {
            type: 'object',
            description: '仅 L2→L3 升级时填写权限清单',
            properties: {
              fsReadPaths: { type: 'array', items: { type: 'string' } },
              fsWritePaths: { type: 'array', items: { type: 'string' } },
              netHttpsHosts: { type: 'array', items: { type: 'string' } },
              timeoutMs: { type: 'integer' },
            },
          },
          assertions: {
            type: 'array',
            description: 'L1→L2 升级所需的多样本功能断言（至少 2 个不同输入及期望输出）',
            items: {
              type: 'object',
              properties: {
                input: { type: 'object' },
                expected: { type: 'object' },
              },
              required: ['input', 'expected'],
            },
          },
        },
        required: ['nameOrId'],
      },
    }),

    makeMetaContract({
      id: 'bootstrap.save_skill',
      name: 'save_skill',
      effectClass: 'compensatable',
      description:
        '将可复用的多步工作流、最佳实践、避坑指南或工具组合沉淀为标准 SKILL.md 技能文档（保存到工作区 `.oagent/skills/<name>/SKILL.md` 或全局技能库），后续会话会自动发现并按需加载。',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '技能短名称（英文/数字/连字符，如 paper-data-cleaner）' },
          description: { type: 'string', description: '一句话描述何时应触发该技能' },
          expectedDigest: { type: 'string', description: '仅更新已有技能时传入 load_skill 返回的 digest，保留上一版快照' },
          instructions: { type: 'string', description: 'Markdown 格式的详细操作步骤、规范与示例' },
          scope: {
            type: 'string',
            enum: ['workspace', 'global'],
            description: '保存范围：workspace（仅当前项目，默认）或 global（跨项目全局复用）',
          },
        },
        required: ['name', 'description', 'instructions'],
      },
    }),

    makeMetaContract({
      id: 'bootstrap.register_automation',
      name: 'register_automation',
      effectClass: 'irreversible',
      description:
        '将已验证的周期性任务或自举工具工作流注册为 5 段 Cron 定时自动化任务（按会话权限审批），支持在云端 24 小时无人值守自动运行。',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '定时任务名称' },
          cronExpression: { type: 'string', description: '5 段 Cron 表达式（分 时 日 月 周），如 "0 8 * * *"' },
          prompt: { type: 'string', description: '每次定时唤醒时发给助手执行的清晰指令' },
        },
        required: ['name', 'cronExpression', 'prompt'],
      },
    }),
  ];
}

export async function executeBootstrapMetaTool(params: {
  toolName: string;
  args: Record<string, unknown>;
  session: ChatSession;
  toolManager: ToolWorkshopManager;
  branchManager?: BranchStagingManager;
  scheduler?: CronScheduler;
  globalDataDir?: string;
  onCapabilityChanged?: (contract: CapabilityContract) => void;
}): Promise<{ output: Record<string, unknown>; summary: string }> {
  const { toolName, args, session, toolManager, branchManager, scheduler, globalDataDir, onCapabilityChanged } = params;

  if (session.activeBranchId) {
    if (!branchManager) throw new Error('Branch staging unavailable');
    if (['update_tool', 'promote_tool', 'save_skill'].includes(toolName)) {
      throw new Error('探索分支禁止直接修改全局工具和技能，请在主分支操作');
    }
  }
  if (toolName === 'create_tool') {
    const sampleInput =
      args.sampleInput && typeof args.sampleInput === 'object'
        ? (args.sampleInput as Record<string, unknown>)
        : {};
    const tier = args.tier === 'L3_RELEASE' ? 'L3_RELEASE' : 'L1_FRAGMENT';
    const permissions =
      args.permissions && typeof args.permissions === 'object'
        ? (args.permissions as Partial<PermissionManifest>)
        : undefined;

    if (session.activeBranchId && branchManager) {
      const staged = await branchManager.stageTool({
        sessionId: session.id,
        branchId: session.activeBranchId,
        workspaceDir: session.workspaceDir,
        name: String(args.name ?? ''),
        description: String(args.description ?? ''),
        tier,
        sourceCode: String(args.sourceCode ?? ''),
        sampleInput,
        permissions,
      });
      return {
        output: {
          ok: true,
          stagedInBranch: session.activeBranchId,
          id: staged.tool.id,
          name: staged.tool.name,
          tier: staged.tool.tier,
          sampleOutput: staged.sampleOutput,
          durationMs: staged.durationMs,
          message: `工具 "${staged.tool.name}" 已暂存在探索分支 ${session.activeBranchId}（仅本分支可见，合并后才进入全局工具库）。`,
        },
        summary: `分支暂存新工具：${staged.tool.name} (${staged.tool.tier})`,
      };
    }

    const created = await toolManager.createTool({
      name: String(args.name ?? ''),
      description: String(args.description ?? ''),
      sourceCode: String(args.sourceCode ?? ''),
      sampleInput,
      tier,
      permissions,
      workspaceDir: session.workspaceDir,
      taskId: session.id,
    });
    onCapabilityChanged?.(created.contract);
    return {
      output: {
        ok: true,
        id: created.tool.id,
        name: created.tool.name,
        tier: created.tool.tier,
        version: created.tool.version,
        sampleOutput: created.sampleOutput,
        durationMs: created.durationMs,
        message: `工具 "${created.tool.name}" (${created.tool.tier}) 已通过安全审计与隔离验证，canonical bundle revision 已持久发布并核验挂载，下一轮可直接调用。`,
      },
      summary: `自举并挂载新工具：${created.tool.name} (${created.tool.tier})`,
    };
  }

  if (toolName === 'inspect_tool') {
    const query = args.nameOrId ? String(args.nameOrId).trim() : '';
    const allCustom = toolManager.listAllTools().filter((t) => t.tier !== 'BUILTIN');
    if (!query) {
      return {
        output: {
          count: allCustom.length,
          tools: allCustom.map((t) => ({
            id: t.id,
            name: t.name,
            tier: t.tier,
            version: t.version,
            enabled: t.enabled,
            evidenceCount: t.evidenceCount,
            description: t.description,
          })),
        },
        summary: `查看了 ${allCustom.length} 个自举工具目录`,
      };
    }
    const matched = allCustom.find((t) => t.id === query || t.name === query);
    if (!matched) {
      throw new Error(`未找到自定义工具 "${query}"`);
    }
    return {
      output: {
        id: matched.id,
        name: matched.name,
        tier: matched.tier,
        version: matched.version,
        enabled: matched.enabled,
        evidenceCount: matched.evidenceCount,
        description: matched.description,
        sourceCode: matched.sourceCode,
        sampleInput: matched.sampleInput,
        permissions: matched.permissions,
        historyVersions: (matched.versions ?? []).map((v) => ({
          version: v.version,
          tier: v.tier,
          note: v.note,
          savedAt: v.savedAt,
        })),
      },
      summary: `检查自举工具 ${matched.name}@${matched.version}`,
    };
  }

  if (toolName === 'update_tool') {
    const target = String(args.nameOrId ?? '').trim();
    if (!target) throw new Error('请提供要更新的工具名或 ID (nameOrId)');
    const existing = toolManager.listAllTools().find((t) => t.tier !== 'BUILTIN' && (t.id === target || t.name === target));
    if (!existing) throw new Error(`未找到可更新的自定义工具 "${target}"`);

    const res = await toolManager.updateTool(existing.id, {
      description: args.description !== undefined ? String(args.description) : undefined,
      sourceCode: args.sourceCode !== undefined ? String(args.sourceCode) : undefined,
      sampleInput:
        args.sampleInput && typeof args.sampleInput === 'object'
          ? (args.sampleInput as Record<string, unknown>)
          : undefined,
      permissions:
        args.permissions && typeof args.permissions === 'object'
          ? (args.permissions as Partial<PermissionManifest>)
          : undefined,
      note: args.note ? String(args.note) : 'Agent 自主修复/迭代更新',
      workspaceDir: session.workspaceDir,
    });
    return {
      output: {
        ok: true,
        id: res.tool.id,
        name: res.tool.name,
        version: res.tool.version,
        tier: res.tool.tier,
        sampleOutput: res.sampleOutput,
        durationMs: res.durationMs,
        historyCount: res.tool.versions.length,
        message: `工具 "${res.tool.name}" 已通过沙箱测试并热更新至 v${res.tool.version}，旧版本已归档支持一键回滚。`,
      },
      summary: `自修复并热更新工具：${res.tool.name} → v${res.tool.version}`,
    };
  }

  if (toolName === 'promote_tool') {
    const target = String(args.nameOrId ?? '').trim();
    if (!target) throw new Error('请提供要升级的工具名或 ID (nameOrId)');
    const existing = toolManager.listAllTools().find((t) => t.tier !== 'BUILTIN' && (t.id === target || t.name === target));
    if (!existing) throw new Error(`未找到自定义工具 "${target}"`);

    const assertions = Array.isArray(args.assertions)
      ? (args.assertions as ToolAssertion[])
      : undefined;
    const res = await toolManager.promoteTool(existing.id, {
      permissions:
        args.permissions && typeof args.permissions === 'object'
          ? (args.permissions as Partial<PermissionManifest>)
          : undefined,
      assertions,
      workspaceDir: session.workspaceDir,
    });
    return {
      output: {
        ok: true,
        id: res.tool.id,
        name: res.tool.name,
        tier: res.tool.tier,
        version: res.tool.version,
        replayPassed: res.replayPassed ?? true,
        message: `工具 "${res.tool.name}" 已升级固化为 ${res.tool.tier} (v${res.tool.version})。`,
      },
      summary: `固化升级工具：${res.tool.name} → ${res.tool.tier}`,
    };
  }

  if (toolName === 'save_skill') {
    const rawName = String(args.name ?? '').trim().toLowerCase();
    const slug = rawName.replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
    if (!slug || slug.length < 2) {
      throw new Error('技能名仅支持字母、数字、下划线或连字符（至少 2 个字符）');
    }
    const description = String(args.description ?? '').trim();
    const instructions = String(args.instructions ?? '').trim();
    if (!description || !instructions) {
      throw new Error('save_skill 需要提供 description 和 instructions');
    }

    const scope = args.scope === 'global' && globalDataDir && globalDataDir !== ':memory:' ? 'global' : 'workspace';
    const rootDir =
      scope === 'global'
        ? path.join(globalDataDir!, 'skills', slug)
        : path.join(session.workspaceDir, '.oagent', 'skills', slug);
    const base = scope === 'global' ? globalDataDir! : session.workspaceDir;
    const resolved = await safeResolveReal(base, path.relative(base, rootDir));
    await fs.mkdir(resolved, { recursive: true });
    const filePath = path.join(resolved, 'SKILL.md');
    const content = `---\nname: ${JSON.stringify(slug)}\ndescription: ${JSON.stringify(description)}\n---\n\n${instructions}\n`;
    const computeDigestRaw = (value: string) => createHash('sha256').update(value).digest('hex');
    const digest = computeDigestRaw(content);
    const temp = path.join(resolved, '.' + randomUUID());
    const lock = await fs.open(filePath + '.lock', 'wx');
    try {
      await fs.writeFile(temp, content, { flag: 'wx' });
      if (await fs.readFile(temp, 'utf8') !== content) throw Error('技能回读失败');
      if (args.expectedDigest === undefined) {
        await fs.link(temp, filePath);
      } else {
        if (!(await fs.lstat(filePath)).isFile()) throw Error('技能文件无效');
        const previous = await fs.readFile(filePath, 'utf8');
        if (computeDigestRaw(previous) !== args.expectedDigest) throw Error('技能已变更，请重新加载');
        await fs.writeFile(temp + '.snapshot', previous, { flag: 'wx' });
        await fs.rename(temp, filePath);
      }
    } finally {
      await lock.close();
      await fs.unlink(filePath + '.lock');
      await fs.unlink(temp).catch(() => {});
    }

    const displayPath =
      scope === 'workspace' ? `.oagent/skills/${slug}/SKILL.md` : filePath;
    return {
      output: {
        ok: true,
        name: slug,
        digest,
        scope,
        path: displayPath,
        message: `技能 "${slug}" 已沉淀至 ${displayPath}，后续会话进入时会自动发现。`,
      },
      summary: `沉淀可复用技能：${slug} (${scope === 'global' ? '全局' : '工作区'})`,
    };
  }

  if (toolName === 'register_automation') {
    if (session.activeBranchId && branchManager) {
      const staged = branchManager.stageAutomation({
        sessionId: session.id,
        branchId: session.activeBranchId,
        name: String(args.name ?? ''),
        cronExpression: String(args.cronExpression ?? ''),
        prompt: String(args.prompt ?? ''),
        workspaceDir: session.workspaceDir,
        providerId: session.providerId ?? undefined,
        model: session.model ?? undefined,
      });
      return {
        output: {
          ok: true,
          stagedInBranch: session.activeBranchId,
          status: staged.status,
          id: staged.id,
          name: staged.name,
          cronExpression: staged.cronExpression,
          message: `定时任务 "${staged.name}" 已暂存为 pending_commit（探索分支合并前不会触发执行）。`,
        },
        summary: `分支暂存定时任务：${staged.name} (pending_commit)`,
      };
    }
    if (!scheduler) throw new Error('定时调度器未就绪');
    const job = scheduler.createJob({
      name: String(args.name ?? ''),
      cronExpression: String(args.cronExpression ?? ''),
      prompt: String(args.prompt ?? ''),
      workspaceDir: session.workspaceDir,
      providerId: session.providerId ?? undefined,
      model: session.model ?? undefined,
      enabled: true,
    });
    return {
      output: {
        ok: true,
        id: job.id,
        name: job.name,
        cronExpression: job.cronExpression,
        enabled: job.enabled,
        message: `定时自动化任务 "${job.name}" (${job.cronExpression}) 已创建并启用，可在「设置与设备 → 定时自动化」中管理或立即试跑。`,
      },
      summary: `注册定时任务：${job.name} (${job.cronExpression})`,
    };
  }

  throw new Error(`未知的自举元工具: ${toolName}`);
}
