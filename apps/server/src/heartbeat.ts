import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { workspaceCAS } from '@harness/dag';
import { newId } from '@harness/protocol';
import type { ModelClient } from '@harness/provider';
import type { Microkernel } from '@harness/kernel';
import { verifyActivePromises } from './goal-promises.js';
import type { HarnessStore } from './store.js';
import { OpsError, redact, type HeartbeatRun } from './store-ops.js';
import { collectV5Diagnostics } from './ops/v5-diagnostics.js';
import { runSleepTimeDream } from './memory-dream.js';
import { BUNDLE_MANAGER_SERVICE, type PluginBundleManager } from './plugin-bundle.js';

export interface HeartbeatConfig {
  enabled: boolean;
  intervalMinutes: number;
  activeHoursEnabled: boolean;
  activeStart: string;
  activeEnd: string;
  timezone?: string;
  suppressOk: boolean;
  autoConsolidateMemory: boolean;
  workspaceDir?: string;
}

const key = 'heartbeat_config';
const reportedKey = 'heartbeat_reported_degradations';
const defaults: HeartbeatConfig = {
  enabled: false, intervalMinutes: 30, activeHoursEnabled: true, activeStart: '09:00', activeEnd: '23:00',
  suppressOk: true, autoConsolidateMemory: true,
};
const template = '# 心跳清单\n\n<!-- 在这里写下希望定期检查的事项。没有待办时可以留空。\n- [ ] 查看是否有需要处理的任务\n-->\n';
const instruction = '请仅根据清单和诊断数据判断，不要假设已执行外部操作。' +
  '如果没有需要提醒用户或立即处理的异常，请只回复 HEARTBEAT_OK；否则用 1-3 句简明中文说明需要关注的事项和建议动作。';

function validate(input: Record<string, unknown>): HeartbeatConfig {
  for (const name of Object.keys(input)) {
    if (!Object.hasOwn(defaults, name) && name !== 'timezone' && name !== 'workspaceDir')
      throw new OpsError(400, '未知心跳配置字段');
  }
  const config = { ...defaults, ...input };
  for (const field of ['enabled', 'activeHoursEnabled', 'suppressOk', 'autoConsolidateMemory'] as const) {
    if (typeof config[field] !== 'boolean') throw new OpsError(400, field + ' 必须为布尔值');
  }
  if (!Number.isSafeInteger(config.intervalMinutes) || config.intervalMinutes < 1)
    throw new OpsError(400, 'intervalMinutes 必须为正整数');
  for (const time of [config.activeStart, config.activeEnd]) {
    if (typeof time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time))
      throw new OpsError(400, '时间格式应为 HH:MM');
  }
  const { timezone, workspaceDir } = config;
  if (timezone !== undefined) {
    if (typeof timezone !== 'string' || /^[+-]/.test(timezone)) throw new OpsError(400, '需要 IANA 时区');
    try { new Intl.DateTimeFormat('en', { timeZone: timezone }); }
    catch { throw new OpsError(400, '无效时区'); }
  }
  if (workspaceDir !== undefined && (typeof workspaceDir !== 'string' || !isAbsolute(workspaceDir) || workspaceDir.includes('\0')))
    throw new OpsError(400, '工作区需要绝对路径');
  return config;
}

export function hasActionableChecklistItems(markdown: string) {
  return markdown.replace(/<!--[\s\S]*?(?:-->|$)/g, '').split(/\r?\n/).some(line => {
    const text = line.trim();
    if (!text || /^#+(?:\s|$)/.test(text) || /^(?:[-*+]|\d+[.)])\s+\[[xX]\](?:\s|$)/.test(text)) return false;
    return !/^(?:[-*+]|\d+[.)])(?:\s+\[ \])?$/.test(text) && !/^(?:-{3,}|\*{3,}|_{3,})$/.test(text);
  });
}

function active(config: HeartbeatConfig, now: Date) {
  if (!config.activeHoursEnabled) return true;
  const time = new Intl.DateTimeFormat('en-GB', {
    timeZone: config.timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(now);
  const { activeStart: start, activeEnd: end } = config;
  return start <= end ? time >= start && time <= end : time >= start || time <= end;
}

function readMarkdown(path: string) {
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file) return undefined;
  if (!file.isFile()) throw new Error('心跳清单必须是普通文件');
  return readFileSync(path, 'utf8');
}

function describe(error: unknown) {
  return redact(error instanceof Error ? error.message : String(error)) || '心跳检查失败';
}

interface HeartbeatOptions {
  store: HarnessStore;
  kernel?: Microkernel;
  dataDir: string;
  resolveModelClient?: () => ModelClient | undefined;
  notify?: (summary: string, outcome: 'ok' | 'alert') => void | Promise<void>;
}

export class HeartbeatEngine {
  readonly checklistPath: string;
  private readonly store: HarnessStore;
  private readonly controller = new AbortController();
  private pending?: Promise<HeartbeatRun>;

  constructor(private readonly options: HeartbeatOptions) {
    this.store = options.store;
    this.checklistPath = join(options.dataDir, 'HEARTBEAT.md');
  }

  get running() { return Boolean(this.pending); }

  async close() {
    this.controller.abort();
    await this.pending;
  }

  getConfig() {
    return validate(this.store.getSetting<Record<string, unknown>>(key, {}));
  }

  saveConfig(input: Record<string, unknown>) {
    const config = validate(input);
    return this.store.ops.transaction(() => {
      this.store.setSetting(key, config);
      if (!isDeepStrictEqual(this.store.getSetting(key, null), config)) throw new Error('心跳配置写入校验失败');
      return this.getConfig();
    });
  }

  readChecklist() {
    const content = readMarkdown(this.checklistPath);
    if (content !== undefined) return content;
    try {
      writeFileSync(this.checklistPath, template, { flag: 'wx' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const saved = readMarkdown(this.checklistPath);
    if (saved === undefined) throw new Error('心跳清单创建失败');
    return saved;
  }

  saveChecklist(content: unknown) {
    if (typeof content !== 'string' || Buffer.from(content).toString() !== content)
      throw new OpsError(400, 'content 必须为有效的 UTF-8 文本');
    const temp = this.checklistPath + '.' + newId('tmp');
    try {
      writeFileSync(temp, content, { flag: 'wx', flush: true });
      if (readMarkdown(temp) !== content) throw new Error('心跳清单写入失败');
      renameSync(temp, this.checklistPath);
    } finally {
      rmSync(temp, { force: true });
    }
    const saved = readMarkdown(this.checklistPath);
    if (saved !== content) throw new Error('心跳清单校验失败');
    return saved;
  }

  private workspacePath(config: HeartbeatConfig) {
    return config.workspaceDir ? join(config.workspaceDir, '.oagent', 'HEARTBEAT.md') : null;
  }

  private dueAt(config: HeartbeatConfig, now: Date) {
    const last = this.store.ops.lastHeartbeatAt();
    return last ? Date.parse(last) + config.intervalMinutes * 60_000 : now.getTime();
  }

  status(now = new Date()) {
    const config = this.getConfig();
    return {
      config, checklist: this.readChecklist(), checklistPath: this.checklistPath,
      workspaceChecklistPath: this.workspacePath(config), running: this.running,
      nextRunAt: config.enabled ? new Date(this.dueAt(config, now)).toJSON() : null,
      runs: this.store.ops.listHeartbeatRuns(),
    };
  }

  async tick(now = new Date()) {
    if (this.running || this.controller.signal.aborted) return;
    const config = this.getConfig();
    if (config.enabled && now.getTime() >= this.dueAt(config, now)) await this.runNow({ now });
  }

  async runNow({ manual = false, now = new Date() } = {}) {
    if (this.running) throw new OpsError(409, '心跳检查正在进行');
    if (this.controller.signal.aborted) throw new OpsError(503, '心跳检查已停止');
    this.pending = this.pulse(manual, now);
    try { return await this.pending; }
    finally { this.pending = undefined; }
  }

  private async pulse(manual: boolean, now: Date): Promise<HeartbeatRun> {
    const start = performance.now();
    const run: HeartbeatRun = {
      id: newId('heartbeat'), triggeredBy: manual ? 'manual' : 'scheduled', createdAt: now.toISOString(),
      outcome: 'error', suppressed: true, summary: '', error: null, tokensUsed: 0, durationMs: 0,
    };
    let checkedPromises = false;
    try {
      const manager = this.options.kernel?.getService<PluginBundleManager>(BUNDLE_MANAGER_SERVICE);
      if (manager) {
        const result = await manager.pruneVersions({ expiredOnly: true, now, respectAutoPurge: true });
        for (const row of result.deleted) this.store.ops.log('info', 'heartbeat',
          `Purged plugin version ${row.pluginId}@${row.version}; reclaimed ${row.sizeBytes} bytes`);
      }
      const config = this.getConfig();
      if (!manual && !active(config, now)) {
        run.outcome = 'outside_active_hours';
        run.summary = '当前为静默时段';
      } else {
        checkedPromises = await this.check(run, config);
      }
    } catch (error) {
      run.outcome = 'error';
      run.suppressed = true;
      run.error = [run.error, describe(error)].filter(Boolean).join('\n');
    }
    run.durationMs = Math.round(performance.now() - start);
    const saved = checkedPromises && !this.controller.signal.aborted ? this.store.ops.transaction(() => {
      this.applyPromiseSignals(run);
      return this.store.ops.recordHeartbeat(run);
    }) : this.store.ops.recordHeartbeat(run);
    if (!saved.suppressed && (saved.outcome === 'ok' || saved.outcome === 'alert')) {
      try { await this.options.notify?.(saved.summary, saved.outcome); }
      catch (error) { this.store.ops.log('error', 'heartbeat', saved.id + ' 通知分发失败 ' + describe(error)); }
    }
    return saved;
  }

  private async check(run: HeartbeatRun, config: HeartbeatConfig) {
    const diagnostics = collectV5Diagnostics(this.store.getRawDb());
    const { active, healthy, degraded } = diagnostics.goalPromises;
    // Only independent checklist items and task signals can trigger a model call.
    try {
      await this.checkChecklist(run, config, diagnostics);
    } catch (error) {
      run.error = [run.error, describe(error)].filter(Boolean).join('\n');
    }
    if (!active && !healthy && !degraded) return false;
    const result = await verifyActivePromises({ store: this.store, kernel: this.options.kernel });
    if (result.registryUnavailable) {
      run.error = [run.error, '运行时注册表尚不可用，部分目标承诺未检查'].filter(Boolean).join('\n');
      if (run.outcome !== 'alert') {
        run.outcome = 'error';
        run.suppressed = true;
        run.summary = '';
      }
    }
    return true;
  }

  private applyPromiseSignals(run: HeartbeatRun) {
    // Another verifier can win the write race. Read current rows (including repairs
    // and cancellations) and commit acknowledgements atomically with the run.
    const previous = this.store.getSetting<Record<string, string>>(reportedKey, {});
    const current: Record<string, string> = {};
    const signals: string[] = [];
    for (const row of this.store.ops.listPromises(undefined, true)) {
      if (row.status !== 'degraded') continue;
      // Unchanged checks preserve lastCheckedAt. Never copy target or evidence into alerts.
      current[row.id] = JSON.stringify([row.runtimeVersion, row.lastCheckedAt]);
      if (previous[row.id] !== current[row.id]) signals.push(row.id);
    }
    if (!isDeepStrictEqual(previous, current)) {
      this.store.setSetting(reportedKey, current);
      if (!isDeepStrictEqual(this.store.getSetting(reportedKey, null), current))
        throw new Error('目标承诺告警记录写入校验失败');
    }
    if (!signals.length) {
      if (run.outcome === 'ok_skipped' && Object.keys(current).length)
        run.summary = '目标承诺仍处于降级状态，无新增告警。' + run.summary;
      return;
    }
    const message = redact(signals.length + ' 项目标承诺已降级，请检查承诺记录：' + signals.join('、'));
    run.summary = run.outcome === 'alert' ? message + '。' + run.summary : message;
    run.outcome = 'alert';
    run.suppressed = false;
  }

  private async checkChecklist(run: HeartbeatRun, config: HeartbeatConfig, diagnostics: ReturnType<typeof collectV5Diagnostics>) {
    const stale = diagnostics.activeRuns.staleCount;
    const failed = this.store.ops.failedTasksSinceHeartbeat();
    const signals = [
      stale && stale + ' 个运行中的任务已失去所属进程，请检查运行记录',
      failed && failed + ' 个后台任务失败，请查看任务日志',
    ].filter(Boolean).join('。');
    const maintenance: string[] = [];
    if (config.autoConsolidateMemory) {
      try {
        const dream = await runSleepTimeDream({ store: this.store, dataDir: this.options.dataDir,
          workspaceDir: config.workspaceDir });
        if (dream.prunedStaleMemories) maintenance.push('归档失效记忆 ' + dream.prunedStaleMemories);
        if (dream.promotedBullets) maintenance.push('沉淀记忆 ' + dream.promotedBullets);
        if (dream.crystallizedSkills.length) maintenance.push('生成技能 ' + dream.crystallizedSkills.length);
        if (dream.reconciledArchived) maintenance.push('清理提案 ' + dream.reconciledArchived);
      } catch (error) {
        run.error = '记忆整理失败 ' + describe(error);
      }
      try {
        // Give long-running snapshot writes an hour of grace before reclaiming crash leftovers.
        const casPruned = await workspaceCAS().pruneOrphanTemps(3_600_000);
        if (casPruned.removedCount > 0) maintenance.push('清理孤儿缓存 ' + casPruned.removedCount);
      } catch (error) {
        run.error = [run.error, '缓存清理失败 ' + describe(error)].filter(Boolean).join('\n');
      }
    }
    const stats = maintenance.join('，');

    const global = this.readChecklist();
    const workspace = this.workspacePath(config);
    const local = workspace ? readMarkdown(workspace) : undefined;
    if (!signals && !hasActionableChecklistItems(global) && !hasActionableChecklistItems(local ?? '')) {
      if (diagnostics.unavailableTables.length) throw new Error(diagnostics.warnings.join('\n'));
      if (!run.error) {
        run.outcome = 'ok_skipped';
        run.summary = ['清单无待检查项', stats].filter(Boolean).join('。');
      }
      return;
    }

    let client;
    try { client = this.options.resolveModelClient?.(); }
    catch (error) {
      if (!signals) throw error;
      run.error = [run.error, describe(error)].filter(Boolean).join('\n');
    }
    if (!client) {
      if (!signals) throw new Error('未配置模型，无法检查清单');
      run.outcome = 'alert';
      run.suppressed = false;
      run.summary = [signals, stats].filter(Boolean).join('。');
      return;
    }

    const summary = '失去进程的任务 ' + stale + '，新增失败任务 ' + failed +
      '，待审提案 ' + diagnostics.evolutionInboxPending + '，保留的钩子错误 ' + diagnostics.recentHookErrors.total;
    let reply: string;
    try {
      const response = await client.complete({
        signal: this.controller.signal,
        messages: [
          { role: 'system', content: instruction },
          { role: 'user', content: '全局 HEARTBEAT.md\n' + global +
            (local === undefined ? '' : '\n工作区 .oagent/HEARTBEAT.md\n' + local) + '\n系统诊断\n' + summary },
        ],
      });
      run.tokensUsed = response.usage.totalTokens;
      this.controller.signal.throwIfAborted();
      reply = response.content.trim();
      if (response.finishReason !== 'stop' || !reply || response.toolCalls.length)
        throw new Error('心跳模型未返回完整文本 ' + response.finishReason);
    } catch (error) {
      if (!signals || this.controller.signal.aborted) throw error;
      run.error = [run.error, describe(error)].filter(Boolean).join('\n');
      run.outcome = 'alert';
      run.suppressed = false;
      run.summary = [signals, stats].filter(Boolean).join('。');
      return;
    }
    // Never consume a confirmed failure as a clean heartbeat, even if the model disagrees.
    const acknowledged = /^HEARTBEAT_OK[.。!！]?$/.test(reply);
    const ok = acknowledged && !signals;
    run.outcome = ok ? (run.error ? 'error' : 'ok') : 'alert';
    run.suppressed = ok && (config.suppressOk || Boolean(run.error));
    const note = acknowledged ? '' : redact(reply);
    const body = signals && !note.includes(signals) ? [signals, note].filter(Boolean).join('\n') : note || 'HEARTBEAT_OK';
    run.summary = [body, stats].filter(Boolean).join('。');
  }
}
