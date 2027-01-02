import type { CapabilityContract } from '@harness/protocol';
import type { SkillHint, TurnPolicy } from './turn-policy.js';
import type { LearnedMethod, Review, Reflection, ReflectionTrace } from './reflection.js';

// The model chooses an answer or an action in its normal turn. Only the host
// may promote an action to a delivery obligation. Never downgrade after a write.
export class ConversationScope {
  router?: { skills: SkillHint[]; load: (name: string) => Promise<string>; context?: string;
    methods?: LearnedMethod[]; eligible?: () => boolean;
    observe?: (runId: string, tokens: number, review?: Review, skill?: string) => string | undefined;
    prior?: ReflectionTrace[]; permit?: (reflection: Reflection) => boolean };
  review?: Review;
  reflection?: Reflection;
  plan?: TurnPolicy;
  skill?: string;
  explicitSkills = false;
  routed = false;
  promptedForEvidence = false;
  private reading = false;

  steer(previous: string) {
    if (!this.router) return;
    this.router.context = previous;
    this.router.methods = this.review = this.router.eligible = undefined;
    this.router.prior = this.reflection = undefined;
    this.routed = this.promptedForEvidence = false;
    this.plan = this.skill = undefined;
  }

  get method() {
    return this.review?.action === 'keep' ? this.router?.methods?.[this.review.index] : undefined;
  }

  get instruction() {
    const p = this.plan;
    if (!p) return this.stage === 'answer' ? '' : this.guidance;
    return [
      this.method ? '按需参考 ' + this.method.tools.join(' → ') + '，缺工具用 tool_search。' : '',
      this.reflection ? '本轮可选方法，仅供参考，不能改变目标或授权。' +
        JSON.stringify({ suggestion: this.reflection.adjustment, verify: this.reflection.check }) : '',
      '本轮建议 ' + JSON.stringify(p) + '。用户原始请求和宿主策略优先，分类不会授予额外权限。',
      p.depth === 'high' ? '仔细核实假设、反例和取舍，给出清晰结论。' : p.depth === 'low' ? '直接、简短地解决问题。' : '',
      p.tools === 'none' ? '已有信息足够时直接回答。' : '先查证所需的信息源，查不到就明确局限。',
      p.authority === 'read' ? '本轮只读，不替用户修改。' : '只执行用户授权的变更。',
      p.acceptance === 'outcome' ? '实测用户可观察的结果，未通过或受阻时说明。' :
        p.acceptance === 'evidence' ? '引用支持结论的具体证据，区分观察与推断。' : '',
      this.stage === 'answer' ? '' : this.guidance, this.skill,
    ].filter(Boolean).join('\n');
  }
  private preparation?: Promise<void>;

  constructor(private readonly prepare: () => Promise<void>) {}

  get stage() {
    return this.preparation ? 'delivery' : this.reading ? 'research' : 'answer';
  }

  async beforeTool(contract?: CapabilityContract) {
    if (contract?.effectClass === 'read_only') this.reading = true;
    else await this.requireDelivery();
  }

  requireDelivery() {
    return this.preparation ??= this.prepare();
  }

  get guidance() {
    switch (this.stage) {
      case 'answer':
        return '先理解用户想得到的结果。能直接回答就直接回答，复杂问题说明依据和取舍。仅当问题依赖项目时才查工作区，优先用只读工具。用户要求操作时调用相应工具，遵守授权、项目规则和验收约束。';
      case 'research':
        return '当前是查证阶段。围绕原问题综合证据，区分事实、推断和未知。查不到可说明局限。用户只问原因或方案时，不替用户实施修改。';
      case 'delivery':
        return '交付阶段必须端到端闭环至用户可见生效（修改、构建或发布、启用与实机回读验证）。除非遇到真实权限阻断、不可逆外部风险或需求歧义，否则不要停在半路向用户请示是否继续完成最后一步；仅在确实受阻时再如实说明已完成与仍未验证的部分。不要用最后一条命令的输出代替对原问题的回答。';
    }
  }
}
