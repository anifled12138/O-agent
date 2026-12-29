import type {
  A2AAgentCard,
  A2APeerRecord,
  A2ATaskSummary,
  DeploymentHealthSummary,
  EvalSuiteSummary,
  EvolutionInboxItem,
  GitFileDiff,
  GitStatusSummary,
  LspDiagnosticItem,
  MemoryRecord,
  SubagentRoleProfile,
  SubagentTaskView,
} from '@harness/api-contracts';

const STORAGE_KEY = 'o_agent_contract_mock';

export function isContractMockEnabled(): boolean {
  if (typeof window === 'undefined') return false;
  const params = new URLSearchParams(window.location.search);
  if (params.get('mock') === '1') return true;
  if (params.get('mock') === '0') return false;
  return localStorage.getItem(STORAGE_KEY) === '1';
}

export function setContractMockEnabled(enabled: boolean): void {
  if (typeof window === 'undefined') return;
  localStorage.setItem(STORAGE_KEY, enabled ? '1' : '0');
}

/**
 * Stateful in-browser preview fixtures strictly adhering to `@harness/api-contracts`.
 * Always labeled honestly in the UI as "契约预览" so mock data is never confused with live backend state.
 */
class ContractPreviewStore {
  gitStatus: GitStatusSummary = {
    isGitRepo: true,
    branch: 'feat/demo-golden-loop',
    headSha: 'e617dec',
    ahead: 2,
    behind: 0,
    clean: false,
    files: [
      {
        relPath: 'apps/server/src/plugins/browser.ts',
        status: 'modified',
        staged: false,
        additions: 18,
        deletions: 4,
      },
      {
        relPath: 'apps/web/src/layouts/WorkbenchShell.tsx',
        status: 'added',
        staged: true,
        additions: 124,
        deletions: 0,
      },
      {
        relPath: 'packages/runtime/src/request-budget.ts',
        status: 'modified',
        staged: false,
        additions: 9,
        deletions: 2,
      },
    ],
  };

  gitDiffs: Record<string, GitFileDiff> = {
    'apps/server/src/plugins/browser.ts': {
      relPath: 'apps/server/src/plugins/browser.ts',
      status: 'modified',
      binary: false,
      additions: 18,
      deletions: 4,
      hunks: [
        {
          id: 'hunk-1',
          header: '@@ -128,7 +128,12 @@ export class BrowserSessions {',
          oldStart: 128,
          oldLines: 7,
          newStart: 128,
          newLines: 12,
          lines: [
            { kind: 'context', oldLine: 128, newLine: 128, content: '      const v: View = { browser, page, errors, origins };' },
            { kind: 'delete', oldLine: 129, content: "      await context.routeWebSocket('**/*', ws => ws.close());" },
            { kind: 'add', newLine: 129, content: "      await context.routeWebSocket('**/*', ws => {" },
            { kind: 'add', newLine: 130, content: '        const wsOrigin = new URL(ws.url()).origin.replace(/^ws/, "http");' },
            { kind: 'add', newLine: 131, content: '        if (!origins.has(wsOrigin)) ws.close();' },
            { kind: 'add', newLine: 132, content: '      });' },
            { kind: 'context', oldLine: 130, newLine: 133, content: "      await context.route('**/*', async route => {" },
          ],
        },
      ],
    },
    'apps/web/src/layouts/WorkbenchShell.tsx': {
      relPath: 'apps/web/src/layouts/WorkbenchShell.tsx',
      status: 'added',
      binary: false,
      additions: 124,
      deletions: 0,
      hunks: [
        {
          id: 'hunk-2',
          header: '@@ -0,0 +1,6 @@',
          oldStart: 0,
          oldLines: 0,
          newStart: 1,
          newLines: 6,
          lines: [
            { kind: 'add', newLine: 1, content: "import type { ReactNode } from 'react';" },
            { kind: 'add', newLine: 2, content: 'export function WorkbenchShell({ sidebar, header, main, rightDrawer }: Props) {' },
            { kind: 'add', newLine: 3, content: '  return <div className="h-screen w-screen flex overflow-hidden">...</div>;' },
            { kind: 'add', newLine: 4, content: '}' },
          ],
        },
      ],
    },
    'packages/runtime/src/request-budget.ts': {
      relPath: 'packages/runtime/src/request-budget.ts',
      status: 'modified',
      binary: false,
      additions: 9,
      deletions: 2,
      hunks: [
        {
          id: 'hunk-3',
          header: '@@ -38,5 +38,8 @@ function chooseReasoning(',
          oldStart: 38,
          oldLines: 5,
          newStart: 38,
          newLines: 8,
          lines: [
            { kind: 'context', oldLine: 38, newLine: 38, content: "  if (tight) return pick('low', '预算余量较少');" },
            { kind: 'delete', oldLine: 39, content: "  if (retry) return pick('high', '工具或验收失败后重试');" },
            { kind: 'add', newLine: 39, content: "  if (retry) return pick('high', '验收或工具失败后升档排障');" },
            { kind: 'add', newLine: 40, content: "  if (stage === 'plan') return pick('high', '多步任务架构规划');" },
          ],
        },
      ],
    },
  };

  diagnostics: LspDiagnosticItem[] = [
    {
      relPath: 'apps/server/src/plugins/browser.ts',
      line: 130,
      column: 15,
      severity: 'warning',
      code: 'TS6133',
      source: 'typescript',
      message: '建议校验 ws.url() 协议合法性以防止非 http/ws 异常输入',
    },
  ];

  roles: SubagentRoleProfile[] = [
    {
      id: 'role_researcher',
      name: 'researcher',
      description: '代码库只读调研、依赖追溯与文档查阅（优先轻量快模型）',
      mode: 'read_only',
      systemPrompt: '仅使用只读工具高效定位代码路径与调用链，输出带行号的结构化结论。',
      allowedTools: ['list_files', 'read_file', 'grep_search', 'glob_files', 'web_search'],
      defaultEffort: 'low',
      maxSteps: 10,
      timeoutMs: 90_000,
      builtIn: true,
      updatedAt: new Date().toISOString(),
    },
    {
      id: 'role_implementer',
      name: 'implementer',
      description: '在独立 Git Worktree 中编写功能代码并运行局部单测',
      mode: 'writable_worktree',
      systemPrompt: '在分配的隔离 Worktree 中完成最小闭环改动，并通过相关测试与类型检查。',
      allowedTools: ['read_file', 'write_file', 'edit_file', 'apply_patch', 'run_command', 'lsp_diagnostics'],
      defaultEffort: 'medium',
      maxSteps: 25,
      timeoutMs: 300_000,
      builtIn: true,
      updatedAt: new Date().toISOString(),
    },
    {
      id: 'role_reviewer',
      name: 'reviewer',
      description: '独立视角代码审查、边界缺陷定位与安全回归检查',
      mode: 'read_only',
      systemPrompt: '严格审查变更 Diff 中的竞态、权限绕过、未处理错误与契约漂移。',
      allowedTools: ['read_file', 'grep_search', 'git_diff', 'lsp_diagnostics'],
      defaultEffort: 'high',
      maxSteps: 12,
      timeoutMs: 120_000,
      builtIn: true,
      updatedAt: new Date().toISOString(),
    },
    {
      id: 'role_tester',
      name: 'tester',
      description: '端到端验收测试与浏览器可视化回归核验',
      mode: 'writable_worktree',
      systemPrompt: '编写并执行端到端与回归测试，验证真实下游副作用而非仅检查响应码。',
      allowedTools: ['read_file', 'write_file', 'run_command', 'browser_control'],
      defaultEffort: 'medium',
      maxSteps: 20,
      timeoutMs: 240_000,
      builtIn: true,
      updatedAt: new Date().toISOString(),
    },
  ];

  subagentTasks: SubagentTaskView[] = [
    {
      id: 'sub_preview_1',
      sessionId: 'preview',
      roleId: 'role_implementer',
      roleName: 'implementer',
      mode: 'writable_worktree',
      status: 'running',
      prompt: '在隔离 Worktree 中补全浏览器同源 WebSocket 放行并补充单测',
      worktreePath: 'D:/o-agent-wt/sub-ws-fix',
      branchName: 'sub/browser-ws',
      modelUsed: 'deepseek-v4-pro',
      steps: 4,
      toolCalls: 9,
      changedFiles: ['apps/server/src/plugins/browser.ts', 'apps/server/tests/browser.test.ts'],
      startedAt: new Date(Date.now() - 42_000).toISOString(),
    },
    {
      id: 'sub_preview_2',
      sessionId: 'preview',
      roleId: 'role_researcher',
      roleName: 'researcher',
      mode: 'read_only',
      status: 'completed',
      prompt: '梳理所有 VerificationGate 失败回灌链路并列出重试上限配置',
      modelUsed: 'deepseek-flash',
      steps: 3,
      toolCalls: 6,
      summary: '已核实 runner.ts 默认 maxVerificationAttempts=3，beforeRunComplete 最多允许额外续跑 2 次。',
      startedAt: new Date(Date.now() - 95_000).toISOString(),
      finishedAt: new Date(Date.now() - 62_000).toISOString(),
    },
  ];

  memories: MemoryRecord[] = [
    {
      id: 'mem_user_1',
      scope: 'user',
      title: '代码风格与回应偏好',
      content: '优先使用 TypeScript 严格模式与小步可验证提交；汇报结论先给核心结果再展开细节。',
      tags: ['偏好', 'TypeScript'],
      enabled: true,
      source: 'manual',
      confidence: 0.96,
      hits: 14,
      createdAt: new Date(Date.now() - 86400_000 * 5).toISOString(),
      updatedAt: new Date(Date.now() - 3600_000 * 6).toISOString(),
    },
    {
      id: 'mem_proj_1',
      scope: 'project',
      workspaceHash: 'default',
      title: 'O-Agent 验证铁律',
      content: '提交前必须运行 npm run typecheck、npm test 和 npm run build；前端禁止导入 node:* 模块。',
      tags: ['验证', '架构'],
      enabled: true,
      source: 'auto_distilled',
      confidence: 0.92,
      hits: 9,
      createdAt: new Date(Date.now() - 86400_000 * 2).toISOString(),
      updatedAt: new Date(Date.now() - 3600_000 * 2).toISOString(),
    },
  ];

  evolutionInbox: EvolutionInboxItem[] = [
    {
      id: 'inbox_1',
      kind: 'wiki_note',
      workspaceHash: 'default',
      title: 'Vite 前端开发服务器同源 WebSocket 调试规范',
      summary: '在浏览器插件中放行已授权同源 WS 可保持 HMR 正常工作并避免假性控制台报错。',
      payload: { tags: ['browser', 'vite', 'hmr'] },
      confidence: 0.88,
      estimatedTokenSavings: 1450,
      status: 'pending',
      createdAt: new Date(Date.now() - 1800_000).toISOString(),
    },
    {
      id: 'inbox_2',
      kind: 'preset_script',
      workspaceHash: 'default',
      title: '全量验证预设 verify_all',
      summary: '检测到最近 5 次任务重复执行 npm run typecheck && npm test && npm run build，固化为预设预计单次节省 1200 tokens。',
      payload: { command: 'npm run typecheck && npm test && npm run build' },
      confidence: 0.94,
      estimatedTokenSavings: 1200,
      status: 'pending',
      createdAt: new Date(Date.now() - 3600_000).toISOString(),
    },
  ];

  localAgentCard: A2AAgentCard = {
    name: 'O-Agent Harness',
    description: '支持微内核能力自举、CAS 局部恢复与浏览器验收闭环的工程智能体',
    url: typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:8787',
    version: '2.2.0',
    capabilities: { streaming: true, pushNotifications: false, stateTransitionHistory: true },
    authentication: { schemes: ['bearer'] },
    defaultInputModes: ['text/plain', 'application/json'],
    defaultOutputModes: ['text/plain', 'application/json'],
    skills: [
      { id: 'engineering-loop', name: '全栈编码与验收闭环', description: '代码修改、终端验证与浏览器自检修复' },
      { id: 'tool-bootstrap', name: '安全工具自举', description: 'L1/L2/L3 沙箱工具动态编写与回放验证' },
    ],
  };

  a2aPeers: A2APeerRecord[] = [
    {
      id: 'peer_review_bot',
      name: 'Security Reviewer Agent',
      agentCardUrl: 'https://agents.example.internal/.well-known/agent-card.json',
      enabled: true,
      hasAuthToken: true,
      status: 'connected',
      card: {
        name: 'Security Reviewer Agent',
        description: '专注依赖审计、SSRF/路径穿越检测与 PR 安全复核的外部 A2A 代理',
        url: 'https://agents.example.internal/a2a',
        version: '1.0.0',
        capabilities: { streaming: true },
        defaultInputModes: ['text/plain'],
        defaultOutputModes: ['text/plain'],
        skills: [{ id: 'sec-audit', name: '静态安全复核', description: '检查代码补丁中的安全边界漏洞' }],
      },
      updatedAt: new Date().toISOString(),
    },
  ];

  a2aTasks: A2ATaskSummary[] = [
    {
      id: 'a2a_task_1',
      peerId: 'peer_review_bot',
      direction: 'outbound',
      state: 'completed',
      prompt: '复核 apps/server/src/plugins/browser.ts 的跨源重定向与 WS 过滤逻辑',
      outputSummary: '未发现高危 SSRF 绕过路径，建议为 ws.url() 增加 try/catch 防护。',
      createdAt: new Date(Date.now() - 240_000).toISOString(),
      updatedAt: new Date(Date.now() - 180_000).toISOString(),
    },
  ];

  evalSuites: EvalSuiteSummary[] = [
    {
      id: 'golden-loop-v2',
      name: '黄金闭环端到端基准套件',
      description: '覆盖后端修复、全栈浏览器自测、DAG 局部恢复、工具自举与多代理协作',
      caseCount: 12,
      lastRun: {
        runId: 'eval_preview_01',
        suiteId: 'golden-loop-v2',
        mode: 'mock',
        modelId: 'deepseek-v4-pro',
        passRate: 0.917,
        totalCases: 12,
        passedCases: 11,
        avgDurationMs: 14800,
        promptTokens: 150000,
        cachedPromptTokens: 111000,
        completionTokens: 34200,
        totalTokens: 184200,
        cacheHitRate: 0.74,
        createdAt: new Date(Date.now() - 7200_000).toISOString(),
        cases: [
          { caseId: 'c1', title: '后端接口 Bug 修复与单测验证', category: 'backend', passed: true, durationMs: 9200, promptTokens: 10000, completionTokens: 1400, totalTokens: 11400, cachedPromptTokens: 8200 },
          { caseId: 'c2', title: '全栈页面构建 + 浏览器截图修复闭环', category: 'fullstack_browser', passed: true, durationMs: 21400, promptTokens: 22000, completionTokens: 2800, totalTokens: 24800, cachedPromptTokens: 18100 },
          { caseId: 'c3', title: '交错 DAG 步骤局部回滚与独立文件保留', category: 'recovery', passed: true, durationMs: 8600, promptTokens: 9000, completionTokens: 800, totalTokens: 9800, cachedPromptTokens: 7300 },
          { caseId: 'c4', title: 'L1 工具自举与确定性回放门控升级', category: 'bootstrap', passed: true, durationMs: 12100, promptTokens: 12000, completionTokens: 2200, totalTokens: 14200, cachedPromptTokens: 10400 },
        ],
      },
    },
  ];

  deploymentHealth(runtimeKind: 'cloud' | 'local'): DeploymentHealthSummary {
    return {
      runtimeKind: runtimeKind === 'cloud' ? 'cloud' : 'desktop',
      platform: runtimeKind === 'cloud' ? 'linux x64' : 'win32 x64',
      nodeVersion: 'v22.x',
      chromiumAvailable: true,
      bwrapAvailable: runtimeKind === 'cloud',
      authEnabled: runtimeKind === 'cloud',
      eventChainValid: true,
      uptimeSec: 3600,
    };
  }
}

export const contractPreviewStore = new ContractPreviewStore();
