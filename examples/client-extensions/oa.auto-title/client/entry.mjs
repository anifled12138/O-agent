import { clampInt } from './topic.mjs';

export async function activate(ctx) {
  const { host } = ctx;
  if (!host.runWorkflow) {
    host.toast('请重启至支持后台工作流的 O-Agent 版本。', true);
    return;
  }
  const saved = await host.workflowSettings();
  const previous = Object.keys(saved).length ? saved : (await host.kv.get('config') ?? {});
  let settings = {
    enabled: previous.enabled !== false,
    rewriteAfterMessages: previous.rewriteAfterMessages ?? 20,
    rewriteAfterUserTurns: previous.rewriteAfterUserTurns ?? 5,
    minIntervalSec: previous.minIntervalSec ?? 180,
    maxTopicChars: previous.maxTopicChars ?? 0,
    notify: previous.notify === true,
    llm: { enabled:previous.llm?.enabled !== false },
  };
  if (!Object.keys(saved).length) settings = await host.workflowSettings(settings);
  async function run() {
    const sessionId = host.getActiveSession()?.id;
    if (!sessionId) return '请先选择会话';
    try {
      const job = await host.runWorkflow('retitle',sessionId);
      if (job.status === 'completed') return '会话标题：' + job.output.title;
      return job.detail || (job.status === 'skipped' ? '没有可总结的对话' : job.status);
    } catch (e) { return '未更新标题：' + e.message; }
  }
  ctx.registerSlashCommand({ id:'retitle', command:'/retitle', label:'重写会话标题',
    description:'根据当前对话生成事件标题',run:async () => host.toast(await run()) });
  ctx.registerSettingsTab({ id:'auto-title',title:'会话标题',icon:'type',render(container) {
    const panel = document.createElement('section');
    panel.className = 'oa-st-panel';
    function add(tag,text,cls) {
      const el = document.createElement(tag);
      el.className = cls;
      el.textContent = text;
      panel.append(el);
      return el;
    }
    add('h3','会话标题自动命名','oa-st-title');
    add('p','请在设置的扩展页授权读取会话、调用模型和条件改名。任务完成后由后台执行，手动修改的标题保持不变。','oa-st-hint');
    const status = document.createElement('p');
    status.className = 'oa-st-status';
    // Numeric settings use JavaScript's exact integer range; zero disables title truncation.
    for (const [name,key,min] of [
      ['启用自动命名','enabled'],['用模型生成标题','llm'],
      ['新增消息数达到后重写','rewriteAfterMessages',1],
      ['新增用户提问轮数达到后重写','rewriteAfterUserTurns',1],
      ['两次重写最小间隔（秒）','minIntervalSec',0],
      ['本地规则主题最长字数（0 为不限）','maxTopicChars',0],
    ]) {
      const row = add('label',name,'oa-st-row');
      const field = document.createElement('input');
      const value = () => key === 'llm' ? settings.llm.enabled : settings[key];
      if (min === undefined) { field.type='checkbox';field.checked=value(); }
      else { field.type='number';field.min=min;field.max=Number.MAX_SAFE_INTEGER;field.value=value();field.className='oa-st-input'; }
      field.onchange = async () => {
        const next = key === 'llm' ? {enabled:field.checked} : min === undefined ? field.checked : clampInt(field.value,min,Number.MAX_SAFE_INTEGER,value());
        const controls = panel.querySelectorAll('input');
        controls.forEach(el => el.disabled=true);
        try {
          settings = await host.workflowSettings({...settings,[key]:next});
          status.textContent = '已保存到后台';
        } catch (e) { status.textContent=e.message; }
        finally {
          if (min === undefined) field.checked=value(); else field.value=value();
          controls.forEach(el => el.disabled=false);
        }
      };
      row.append(field);
    }
    const button=add('button','立即重写当前会话标题','oa-st-button');
    button.onclick=async () => {
      button.disabled=true;
      status.textContent='正在生成…';
      try { status.textContent=await run(); } finally { button.disabled=false; }
    };
    panel.append(status);
    container.append(panel);
    return () => panel.remove();
  } });
}
