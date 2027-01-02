// Run after npm run build. No live desktop, external model calls or executable skill files.
import { mkdtemp, mkdir, rm, writeFile, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockModelClient } from '@harness/provider';
import { HarnessServerApp } from '../../apps/server/dist/app.js';
import { bindPresetForApproval } from '../../apps/server/dist/plugins/trace-crystallizer.js';
import { skillFiles, stageSkill } from '../../apps/server/dist/skill-resources.js';
import { readSkill } from '../../apps/server/dist/workspace-context.js';
import { executeBootstrapMetaTool } from '../../apps/server/dist/bootstrap-tools.js';
import assert from 'node:assert/strict';

const dir = await mkdtemp(join(tmpdir(), 'oa-skill-audit-'));
process.env.O_AGENT_CAS_DIR = join(dir,'cas');
const app = new HarnessServerApp({ dataDir: dir, runtimeId: 'audit', runtimeName: 'audit',
  runtimeKind: 'local', masterSecret: 'local-test-fixture-only' });
const reports = [];
const check = (name, ok, observed) => reports.push({ name, ok: !!ok, observed });
const input = async (url, data) => {
  const res = await app.app.request('/api/v2/' + url, data === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  const body = await res.json();
  assert.ok(res.ok, url + ': ' + JSON.stringify(body));
  return body;
};
const save = async (name, text) => {
  const folder = join(dir, 'skills', name);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'SKILL.md'), text);
};
const markdown = (name, extra = '') => '---\nname: ' + name + '\ndescription: Inspect fixture\n' + extra + '---\nBODY_' + name;
let requests = [], calls = [], plan;
const client = new MockModelClient(req => {
  const routing = req.purpose === 'distillation';
  if (!routing) requests.push(req);
  const next = routing ? null : calls.shift();
  return { model: 'mock', content: routing ? JSON.stringify(plan) : next ? '' : 'fixture reply',
    finishReason: next ? 'tool_calls' : 'stop',
    toolCalls: next ? [{id:'fixture-' + requests.length,name:next[0],arguments:next[1]}] : [],
    latencyMs: 1, usage: { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0, totalTokens: 2 } };
});
app.resolveModelClient = () => client;
try {
  await app.init();
  const plugins = app.pluginCenter.listPlugins();
  const mounted = plugins.filter(p => p.enabled);
  const tools = app.kernel.listActiveCapabilities();
  // Contracts have no owner field. Compare the two complete name sets, not optional tags.
  const live = new Set(tools.map(t => t.name));
  const listed = new Set(mounted.flatMap(p => p.tools));
  const omitted = [...live].filter(t => !listed.has(t));
  const missing = [...listed].filter(t => !live.has(t));
  const mismatches = [...omitted,...missing];
  const inventory = { registered: plugins.length, mounted: mounted.length, tools: tools.length, listed: listed.size, omitted, missing };
  const chat = async (content, session, budget) => {
    session ??= (await input('sessions', {title: 'isolated audit'})).session;
    requests = [];
    const r = await app.app.request('/api/v2/sessions/' + session.id + '/chat', {method:'POST',
      headers:{'Content-Type':'application/json'},body:JSON.stringify({content,budget,effort:plan?'adaptive':undefined})});
    const stream = await r.text();
    assert.ok(r.ok && requests.length, stream.slice(-500));
    return requests[0].messages.map(m => m.content).join('\n');
  };
  await save('alpha',markdown('alpha'));
  await save('broken','---\nname: broken\ndescription: [oops\n---\nBODY_broken');
  await save('manual',markdown('manual','disable-model-invocation: true\n'));
  await save('bom','\uFEFF'+markdown('bom','disable-model-invocation: true\n'));
  await save('other',markdown('other'));
  await save('alias','---\nname: alias\ndescription: "Read CSV" # short hint\n---\nBODY_alias');
  await save('crlf',markdown('crlf','disable-model-invocation: true\n').replaceAll('\n','\r\n'));
  await save('multi','---\nname: multi\ndescription: >-\n  Trace input\n  to output\n---\nBODY_multi');
  for (const [folder, name, data] of [['scripts','example.py','# fixture only'],['references','guide.md','REF_FIXTURE'],['assets','sample.png',Buffer.from([137,80,78,71])]]) {
    const path = join(dir,'skills','alpha',folder);
    await mkdir(path,{recursive:true});
    await writeFile(join(path,name),data);
  }
  const { session } = await input('sessions', {title: 'context'});
  const catalog = async () => (await input('sessions/'+session.id+'/workspace-context')).skills;
  const skills = await catalog();
  check('invalid metadata cannot auto-run', skills.find(s=>s.name==='broken')?.manualOnly);
  const resource = key => readSkill(skills,'alpha',session.workspaceDir,dir,[],key);
  check('read one reference', (await resource('references/guide.md'))==='REF_FIXTURE');
  check('binary is metadata, not broken UTF8', JSON.parse(await resource('assets/sample.png')).size===4);
  await assert.rejects(resource('../other/SKILL.md'));
  check('only skill-local paths resolve', true);
  const files=await skillFiles(skills.find(s=>s.name==='alpha'),session.workspaceDir,dir);
  const staged=join(session.workspaceDir,await stageSkill(files,session.workspaceDir));
  check('staged resource preserves bytes and layout',
    (await readFile(join(staged,'assets/sample.png'))).equals(Buffer.from([137,80,78,71])) &&
    (await readFile(join(staged,'scripts/example.py'),'utf8'))==='# fixture only');
  const ordinary = await chat('hello');
  check('catalog: no body on ordinary prompt', !ordinary.includes('BODY_'));
  check('manual opt-out', !ordinary.includes('"name":"manual"'));
  check('CRLF manual opt-out', skills.find(s=>s.name==='crlf')?.manualOnly);
  check('BOM manual opt-out', skills.find(s=>s.name==='bom')?.manualOnly);
  const desc = name => skills.find(s=>s.name===name)?.description;
  check('folded description', desc('multi')==='Trace input to output', desc('multi'));
  check('YAML quoted scalar with comment', desc('alias')==='Read CSV', desc('alias'));
  check('slash invocation', (await chat('/manual inspect')).includes('BODY_manual'));
  check('composer mention', (await chat('inspect @skill:manual ')).includes('BODY_manual'));
  const multi = await chat('use @skill:alpha @skill:other ');
  check('two composer mentions',multi.includes('BODY_alpha') && multi.includes('BODY_other'));
  const body = await readSkill(skills,'alpha',session.workspaceDir,dir);
  check('global paths hidden and resources lazy',!body.includes('REF_FIXTURE')&&!body.includes(JSON.stringify(dir).slice(1,-1)));
  const loader = tools.find(t=>t.name==='load_skill');
  const fields = Object.keys(loader.inputSchema.properties);
  check('companion resource addressing', fields.includes('path') || body.includes('guide.md'),fields);
  calls = [['tool_search',{query:'load_skill'}],['load_skill',{name:'alpha'}]];
  await chat('inspect fixture',session);
  const lastTools = () => requests.at(-1).messages.filter(m=>m.role==='tool').map(m=>m.content).join(' ');
  check('deferred discovery and loader tool',lastTools().includes('BODY_alpha'));
  plan = {depth:'medium',tools:'external',authority:'read',acceptance:'evidence'};
  calls = [['tool_search',{query:'save_skill'}]];
  await chat('read documentation');
  const catalogMismatch = lastTools().includes('save_skill') && !requests[1].tools.some(t=>t.name==='save_skill');
  const activated = lastTools().includes('save_skill') && /"activated"\s*:\s*(?:true|\[\s*"save_skill")/.test(lastTools());
  check('discovered tools match read-only request',!(catalogMismatch && activated),{activated});
  check('external-only request omits workspace search', !requests[0].tools.some(t=>t.name==='glob_files'));
  plan = {depth:'medium',tools:'workspace',authority:'read',acceptance:'outcome'};
  calls = [['glob_files',{pattern:'*.txt'}]];
  await chat('只验收浏览器页面的标题是否正确，必须用浏览器验证。不要修改。');
  check('unrelated file listing does not satisfy browser evidence reminder',
    requests.some(r=>r.messages.some(m=>m.content.includes('尚未观察到与目标相关的证据'))),requests.length);
  plan = {depth:'medium',tools:'workspace',authority:'read',acceptance:'evidence'};
  calls = [['glob_files',{pattern:'*.txt'}]];
  await chat('列出文本文件',undefined,{maxModelRequests:3});
  check('last model request reserved for evidence summary',requests.length===2 && !requests[1].tools?.length &&
    requests[1].messages.some(m=>m.content.includes('仅剩这一次模型请求')));
  plan = undefined;
  await save('alpha',markdown('alpha').replace('BODY_alpha','CHANGED_BODY'));
  check('new invocation sees changed skill', (await chat('/alpha inspect')).includes('CHANGED_BODY'));
  const followUp = await chat('hello',session);
  check('obsolete skill body absent from later unrelated turns',!followUp.includes('BODY_alpha'));
  const bundle = { format:'o-agent-plugin-bundle/v1', exportedAt:new Date().toISOString(),
    manifest:{id:'custom:audit-fixture', name:'audit', description:'fixtures', version:'1.0.0',
      presetsFile:'presets.json',skills:['skills/packonly.md','skills/one/SKILL.md','skills/two/SKILL.md'],
      tools:[{name:'audit_fixture',description:'identity',entry:'tools/id.js',tier:'L1_FRAGMENT'}]},
    files:{'presets.json':JSON.stringify({presets:[{name:'audit_preset',command:'echo fixture'}]}),
      'skills/packonly.md':markdown('packonly'),'skills/one/SKILL.md':markdown('one'),
      'skills/two/SKILL.md':markdown('two'),'tools/id.js':'(input) => ({value: input.value})'} };
  const {bundle: view} = await input('plugin-bundles/import',{bundle});
  assert.equal(view.lifecycleState,'mounted');
  const names = view.skills.map(s=>s.name);
  check('bundle names unique',new Set(names).size===names.length,names);
  check('mounted skill appears in workspace catalog',(await catalog()).some(s=>s.name==='packonly'));
  check('mounted skill arrives in model request',(await chat('/packonly inspect')).includes('BODY_packonly'));
  const mountedPreset = () => app.pluginBundleManager.listActiveBundlePresets().some(p=>p.name==='audit_preset');
  assert.ok(mountedPreset());
  check('bundle preset reaches workspace preset list',
    (await app.crystallizer.listPresets(session.workspaceDir)).some(p=>p.name==='audit_preset'));
  const bound={name:'audit_preset'};
  check('bundle preset bound for approval',await bindPresetForApproval(session.workspaceDir,bound,app.kernel)
    && bound.command==='echo fixture' && !!bound.sourceRevision);
  await assert.rejects(app.crystallizer.runPreset({sessionId:session.id,workspaceDir:session.workspaceDir,
    name:bound.name,approved:{...bound,sourceRevision:'outdated'}}),/审批/);
  check('stale preset approval rejected',true);
  const mountedTool = () => app.kernel.listActiveCapabilities().some(t=>t.name==='audit_fixture');
  check('bundle tool reaches kernel',mountedTool());
  const toggle = enabled => input('plugin-bundles/custom%3Aaudit-fixture/toggle',{enabled});
  await toggle(false);
  check('unmounted bundle leaves skill catalog',!(await catalog()).some(s=>s.name==='packonly'));
  check('disable removes tool and active preset',!mountedTool() && !mountedPreset());
  await toggle(true);
  check('re-enable restores tool and active preset',mountedTool() && mountedPreset());
  const publish = (name,instructions,expectedDigest) => executeBootstrapMetaTool({
    toolName:'save_skill',args:{name,description:'fixture',instructions,scope:'global',expectedDigest},
    session,toolManager:app.toolManager,globalDataDir:dir});
  const first = await publish('shared_name','FIRST_VERSION');
  assert.equal(first.output.ok,true);
  let replaced;
  try { replaced = await publish('shared_name','SECOND_VERSION'); }
  catch (error) { if (!/exists|存在|冲突/.test(String(error))) throw error; }
  const shared = await readSkill(await catalog(),'shared_name',session.workspaceDir,dir);
  check('same-name save requires explicit replacement',!(replaced?.output.ok && shared.includes('SECOND_VERSION')));
  const upgraded = await publish('shared_name','SECOND_VERSION',first.output.digest);
  await assert.rejects(publish('shared_name','STALE',first.output.digest),/变更/);
  const folder=join(dir,'skills','shared_name');
  const snapshot=(await readdir(folder)).find(f=>f.endsWith('.snapshot'));
  check('version checked and old bytes preserved',upgraded.output.digest!==first.output.digest &&
    (await readFile(join(folder,snapshot),'utf8')).includes('FIRST_VERSION') &&
    (await readFile(join(folder,'SKILL.md'),'utf8')).includes('SECOND_VERSION'));
  await input('plugins/core%3Abootstrap/toggle',{enabled:false});
  const canLoad = app.kernel.listActiveCapabilities().some(t=>t.name==='load_skill');
  check('no unavailable loader instructions after disabling bootstrap',canLoad || !(await chat('hello')).includes('load_skill'));
  const passed = reports.filter(r => r.ok).length;
  console.log(JSON.stringify({inventory,summary:{checks:reports.length,passed,unmet:reports.length-passed},reports},null,2));
  if (process.argv.includes('--strict') && (mismatches.length || reports.some(r=>!r.ok))) process.exitCode = 1;
} finally {
  await app.shutdown();
  await rm(dir,{recursive:true,force:true});
}
