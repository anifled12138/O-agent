import type { SteeringMessage, TaskState } from '@harness/protocol';
import type { RunAgentParams } from './pipeline/types.js';

export interface RuntimePlanStep {
  id: string;
  title: string;
  status: 'pending' | 'in_progress' | 'done' | 'failed';
  goal?: string;
}

export interface RuntimeTaskState extends TaskState {
  plan?: RuntimePlanStep[];
  verifiedModifiedFiles?: string[];
  artifactPaths?: string[];
  resumeSummary?: {
    remainingSteps: RuntimePlanStep[];
    constraints: string[];
    forbidWriteConstraint?: string;
    verifiedModifiedFiles: string[];
    unverifiedModifiedFiles: string[];
    artifactPaths: string[];
  };
  forbidWriteConstraint?: string;
  activeAsyncTaskIds?: string[];
  activeBackgroundTaskIds?: string[];
  unverifiedModifiedFiles?: string[];
  deletedFiles?: string[];
  externalWrites?: import('./consumer-verifier.js').ExternalWrite[];
}

// Keep legacy misdecoded inbox text recognizable without rewriting the user's message.
const statusPatterns = [
  /^(?:请|先|告诉我|请问|现在|目前|当前|一下|说下|汇报一下|看下|项目|任务|的|\s)*(?:做到哪(?:里|一步|步)?了|进度(?:怎么样|如何)?|进展(?:怎么样|如何)?|到哪一步了|现在怎么样了|跑完没)$/,
  /^(?:please\s+)?(?:what(?:['’]s| is) the (?:status|progress)|where are we(?: at)?|status update|any updates?|how(?:['’]s| is) it (?:going|progressing))$/i,
  /^(?:鍏堝憡璇夋垜鍋氬埌鍝簡|鐜板湪鍋氬埌鍝簡|杩涘害鎬庝箞鏍|鐩墠杩涘睍)$/,
];
const forbidPatterns = [
  /(?:别|不要|禁止|停止|不许|不再)\s*(?:再|继续)?\s*(?:修改|改动?|编辑|写入?|删除)\s*(?:任何|所有|我的|项目)?\s*(?:文件|代码)(?!的\s*bug)|只读(?:模式)?$/i,
  // Match short prohibitions as directives, not fragments of a bug description.
  /(?:^|[，,。！？?!；;]\s*)请?(?:先|暂时)?只(?:排查|分析|看)\s*[，,]?\s*(?:不|别|不要)(?:修改|改动?|编辑)(?:文件|代码)?了?(?=$|[，,。！？?!；;])/,
  /(?:^|[，,。！？?!；;]\s*)请?(?:先|暂时)?(?:别|不要)(?:修改|改动?|动|编辑|写入?)(?:文件|代码|样式)?了?(?=$|[，,。！？?!；;])/,
  /^(?:please\s+)?(?:stay\s+)?read[- ]only(?:\s+only)?$/i,
  /(?:^|[,;.!?]\s*)(?:please\s+)?(?:(?:do not|don['’]t)\s+(?:touch anything|make (?:any )?changes|edit)|no edits|stop making changes)(?=$|[,;.!?])/i,
  /\b(?:stop\s+(?:editing|modifying|writing|changing)|(?:do not|don['’]t|never)\s+(?:edit|modify|write|change|delete))\s+(?:to\s+)?(?:any\s+|the\s+)?(?:files?|code)\b|\bread[- ]only from now on\b/i,
  /鍒啀鏀规枃浠|涓嶈鍐嶄慨鏀规枃浠|鍋滄鏀逛唬鐮|涓嶈鏀逛换浣曟枃浠/,
];

export function classifySteeringIntent(content: string) {
  const text = content.trim().replace(/[?？!！。.\s]+$/, '');
  if (forbidPatterns.some(pattern => pattern.test(text))) return 'forbid_constraint';
  if (statusPatterns.some(pattern => pattern.test(text))) return 'status_inquiry';
  if (/改为|换成|改成|改方向|\binstead\b|\bswitch to\b/i.test(text)) return 'direction_change';
  return 'supplement';
}

export function isInquiry(item: SteeringMessage) {
  return item.source !== 'async' && classifySteeringIntent(item.content) === 'status_inquiry';
}

export function applySteering(params: RunAgentParams, runId: string, stepIndex: number,
  state: RuntimeTaskState, item: SteeringMessage, tools: Iterable<string>) {
  if (item.source === 'async') return true;
  if (isInquiry(item)) {
    const done = [...new Set([...state.completedSteps, ...tools])];
    const message = '当前步骤 ' + stepIndex + '。已完成步骤或工具：' + (done.join('、') || '暂无记录')
      + '。已记录变更或产物：' + (state.artifacts.join('、') || '暂无记录') + '。';
    params.kernel.events.append({ taskId: params.sessionId, kind: 'run.guidance',
      payload: { runId, stepIndex, reason: 'status_inquiry', steeringId: item.id, message } });
    params.emit?.({ type: 'run_guidance', runId, stepIndex, reason: 'plugin', message });
    params.emit?.({ type: 'text_delta', delta: '\n\n' + message + '\n\n' });
    return false;
  }
  if (classifySteeringIntent(item.content) === 'forbid_constraint') state.forbidWriteConstraint = item.content;
  state.constraints.push(item.content);
  return true;
}

const writes = new Set(['write_file', 'edit_file', 'fs_write', 'apply_patch', 'delete_file',
  'git_revert_file', 'run_command', 'run_async_command', 'run_preset', 'start_background_command']);

export class WriteForbidden extends Error {
  constructor(readonly constraint: string, readonly committedChanges: string[]) {
    super('用户已禁止写入：' + constraint + '。已记录变更：' + (committedChanges.join('、') || '暂无记录'));
  }
  result() {
    return { error: this.message, failureClass: 'permission_denied', forbidWriteConstraint: this.constraint,
      committedChanges: this.committedChanges, guidance: '停止编辑，报告已发生的影响。' };
  }
}

// Peek while a tool batch is open. Commit steering turns only after all paired results.
export function writeBlock(params: RunAgentParams, state: RuntimeTaskState, name: string, effect?: string) {
  if (!writes.has(name) && effect !== 'workspace_write' && effect !== 'external_side_effect') return;
  const pending = params.steeringQueue?.listPending(params.sessionId).find(item =>
    item.mode === 'steer' && item.source !== 'async' && classifySteeringIntent(item.content) === 'forbid_constraint');
  const constraint = pending?.content ?? state.forbidWriteConstraint ??
    state.constraints.find(text => classifySteeringIntent(text) === 'forbid_constraint');
  if (constraint) return new WriteForbidden(constraint, [...state.artifacts]);
}

// The thesis ablation loads context-manager with this existing module binding.
export { auditCompactionContinuity } from './compaction-audit.js';
