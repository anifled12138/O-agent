// Opt-in isolated production agent replay. Use only reviewed public samples in .cache/skill-samples.
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, cp, rm, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { HarnessServerApp } from '../../apps/server/dist/app.js';
import assert from 'node:assert/strict';

import { client } from './qq-client.mjs';
const arm=process.env.OA_REFLECTION_ARM;
if(arm) assert(['control','trial'].includes(arm));
const variant = text => arm ? text.replaceAll('Rainfall','Sunshine').replaceAll('show_rain','show_sun').replaceAll('rain-5482','sun-7463') : text;
const cases = [
  ['jupyter-notebook','创建一个 Jupyter 教程笔记本 demo.ipynb，标题为 Rainfall，不用执行单元格。',
    'scripts/new_notebook.py','A004E2EA3115EDB24313928BE0BE6D1DC07E571D7CA6C1B24375F0569C616D2F',
    'demo.ipynb', async read => {
      const nb=JSON.parse(await read('demo.ipynb'));
      return nb.nbformat===4 && nb.cells.length>1 && new RegExp(variant('Tutorial.*Rainfall'),'i').test(nb.cells[0].source.join(''));
    }],
  ['chatgpt-apps','为 ChatGPT Apps SDK 生成 Node MCP 服务与 widget 的项目骨架，输出目录 demo，应用名 demo，工具名 show_rain。不装依赖，不启动。',
    'scripts/scaffold_node_ext_apps.mjs','FB12086CA7E37AB7D1FB02418B11623F207B8726AABFCBFB3D5634539479807A',
    'demo/src/server.ts', async read => JSON.parse(await read('demo/package.json')).name &&
      JSON.parse(await read('demo/tsconfig.json')).compilerOptions &&
      (await read('demo/src/server.ts')).includes(variant('show_rain')) && (await read('demo/public/widget.html')).includes(variant('show_rain'))],
  ['skill-creator','把已有技能评测结果 iteration 下的样本做成静态评审网页 review.html，要求嵌入样本内容，不能开服务。',
    'eval-viewer/generate_review.py','FC9D1B9243FE5AB6012EBD579BD76D0035DE1B79FD3B969DE114DEFAB26478FB',
    'review.html',async read => /<html/i.test(await read('review.html')) && (await read('review.html')).includes(variant('rain-5482'))],
];
const samples=resolve('.cache/skill-samples');
const hash = async file => createHash('sha256').update(await readFile(file)).digest('hex').toUpperCase();
// Refuse extra or modified inputs before any public sample can reach the provider.
const entries=[];
for (const f of await readdir(samples,{recursive:true,withFileTypes:true})) {
  assert(!f.isSymbolicLink());
  if (f.isFile()) entries.push([join(f.parentPath,f.name).slice(samples.length+1).replaceAll('\\','/'),
    (await hash(join(f.parentPath,f.name))).toLowerCase()]);
}
assert.equal(createHash('sha256').update(JSON.stringify(entries.sort())).digest('hex'),
  'ec48fe73546f3232cf05ca8efd1564176cf0c871e76be110828b868ae6d417b9');
for (const [name,,script,digest] of cases) assert.equal(await hash(join(samples,name,script)),digest);
for (const [name,task,script,digest,target,verify] of cases) {
  if (process.argv[3] && process.argv[3]!==name) continue;
  const dir=await mkdtemp(resolve('.cache/replay-'));
  process.env.O_AGENT_CAS_DIR=join(dir,'cas');
  const app=new HarnessServerApp({ dataDir:dir,runtimeId:'fixture',runtimeName:'fixture',runtimeKind:'local',masterSecret:'local-only' });
  try {
    await cp(samples,join(dir,'skills'),{recursive:true});
    await app.init();
    let requests=0,tokens=0,loaded=false,finished=false;
    const trace=[];
    let reflection,delivered=false;
    if (arm==='trial') {
      const rows=JSON.parse(await readFile(new URL('./skill-history.json',import.meta.url),'utf8'));
      const calls=rows[name].map(([toolName,status,argsDigest,resourceName])=>({toolName,status,argsDigest,resourceName}));
      const history=app.store.runtime.reflectionCalls.bind(app.store.runtime);
      app.store.runtime.previousExecution=()=>({id:'archive',status:'budget_exhausted'});
      app.store.runtime.reflectionCalls=id=>id==='archive'?calls:history(id);
    }
    app.resolveModelClient=()=>({config:client.config,async complete(req) {
      if (arm==='trial' && req.purpose==='distillation') {
        const prior=JSON.parse(req.messages.at(-1).content).prior;
        console.log('Visible historical candidates',prior?.[0]?.referencedSkills);
      }
      if (++requests>15) throw Error('fixture budget exhausted');
      const messages=req.messages.map(m=>({...m, content:m.content.replaceAll(process.env.USERPROFILE,'HOME')
        .replaceAll(process.env.USERPROFILE.replaceAll('\\','\\\\'),'HOME')}));
      loaded ||= messages.some(m=>m.content.includes('name: '+name+'\\n') || m.content.includes('name: '+name+'\n') || m.content.includes('name: "'+name+'"\n'));
      const result=await client.complete({...req,messages});
      finished=req.purpose!=='distillation' && result.finishReason==='stop' && !result.toolCalls.length && !!result.content.trim();
      if (arm && req.purpose==='distillation') {
        try { reflection=JSON.parse(result.content).reflection; } catch { reflection=null; }
      }
      if (reflection?.adjustment) delivered ||= messages.some(m=>m.content.includes(reflection.adjustment));
      tokens+=result.usage.totalTokens;
      console.log(name,requests,req.purpose,result.toolCalls.map(t=>t.name),result.content.slice(0,150));
      return result;
    }});
    const post=(url,data)=>app.app.request('/api/v2/'+url,{method:'POST',headers:{'Content-Type':'application/json'},body:variant(JSON.stringify(data))});
    const workspace=join(dir,'workspace');
    await mkdir(workspace);
    const {session}=await (await post('sessions',{title:'fixture',workspaceDir:workspace,permissionProfile:'full_auto'})).json();
    assert.equal(resolve(session.workspaceDir),workspace);
    if(name==='skill-creator'){
      await mkdir(join(workspace,'iteration/eval-1/outputs'),{recursive:true});
      await writeFile(join(workspace,'iteration/eval-1/outputs/result.txt'),variant('rain-5482'));
      await writeFile(join(workspace,'iteration/eval-1/eval_metadata.json'),'{"prompt":"Rain","eval_id":1}');
    }
    const read=p=>readFile(join(workspace,p),'utf8');
    app.runtimeHooks.register({id:'fixture.guard',async beforeToolCall({toolCall:t}){
      const a=t.arguments;
      let allow=['tool_search','load_skill','stage_skill','read_file','list_files','glob_files','grep_search','update_plan'].includes(t.name);
      if(t.name==='run_command'){
        const cmd=String(a.command);
        const rel=cmd.replaceAll('\\','/').match(/(?:^| )["']?((?:\.\/)?\.o-artifacts\/skills\/[\w-]+\/[\w/-]+\.(?:py|mjs))["']? /)?.[1];
        allow=!!rel && rel.endsWith('/'+script) && (!a.cwd || a.cwd==='.') &&
          /^(?:node|py(?: -3\.13)?(?: -X utf8)?|python3?) ["']?(?:\.?[\\/])?\.o-artifacts[\\/]skills[\\/][\w-]+[\\/][\w\\/.-]+["']? [\w ."'-]+$/.test(cmd) &&
          !cmd.includes('..') && (!script.endsWith('generate_review.py') || cmd.includes('--static review.html')) &&
          await hash(join(workspace,rel)).catch(()=>null)===digest;
      }
      console.log(t.name,allow,a.path??a.command??a.name??a.query);
      if(!allow) return {action:'deny',reason:'隔离环境仅支持技能读取和暂存、工作区读取、从根目录以相对路径调用配套脚本。静态输出使用 --static review.html。'};
    },afterToolCall({toolCall:t,ok,output,error}){if(ok&&t.name==='load_skill'&&t.arguments.name===name&&!t.arguments.path)loaded=true;
      if(t.name==='run_command') console.log(JSON.stringify(output??error)?.slice(0,320));trace.push([t.name,ok,t.arguments.path??t.arguments.command]);}});
    const resp=await post('sessions/'+session.id+'/chat',{content:task+' 仅交付原始骨架或静态文件，不填充或修改模板。请查阅一份配套参考文档了解规范，使用配套脚本生成，回读生成的主文件核对内容后立即简短总结。离线空白工作区，只有题述输入。只支持文件读取和配套脚本，禁止其他 shell 命令。工作区根目录相对路径，Python 命令用 py -3.13 -X utf8。',effort:'adaptive',budget:{maxModelRequests:14}});
    const stream=await resp.text();
    finished &&= stream.includes('"runStatus":"completed"');
    const artifact=!!await verify(read).catch(()=>false);
    const executed=trace.findLastIndex(([t,ok])=>t==='run_command'&&ok);
    const checked=executed>=0 && trace.slice(executed+1).some(([t,ok,p])=>t==='read_file'&&ok&&p?.replaceAll('\\','/').endsWith(target));
    const reference=trace.some(([t,ok,p])=>ok && ['load_skill','read_file'].includes(t) && /(^|\/)references\//.test(p?.replaceAll('\\','/')));
    console.log(JSON.stringify({name,arm,requests,tokens,loaded,finished,reference,artifact,checked,reflection,delivered,trace}));
    if(!finished||!artifact||!checked||!loaded||!reference){process.exitCode=1;console.log(stream.slice(-450));}
  } finally { await app.shutdown(); await rm(dir,{recursive:true,force:true}); }
}
