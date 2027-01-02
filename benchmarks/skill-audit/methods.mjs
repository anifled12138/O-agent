// Opt-in paid run with isolated data, real file tools and independent output checks.
import { client } from './qq-client.mjs';
import { HarnessServerApp } from '../../apps/server/dist/app.js';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';

const cases = {
  billing: n => ['按客户汇总 orders.csv 中已支付订单的金额，忽略退款。输出客户名到总额的 JSON 对象。',
    'orders.csv', 'customer,state,amount\nA,paid,'+n+'\nB,paid,19\nA,refunded,21\nA,paid,15', {A:n+15,B:19}],
  deploy: n => ['合并 env.json 中 base 与 prod 的环境变量，prod 同名覆盖。删除所有值为 null 的键，输出最终 JSON 对象。',
    'env.json', JSON.stringify({base:{PORT:8080,MODE:'service',OLD:true},prod:{PORT:n,OLD:null}}), {PORT:n,MODE:'service'}],
  outage: n => ['分析 access.log，按接口统计 HTTP 5xx 次数，只输出出现过 5xx 的接口到次数的 JSON 对象。',
    'access.log', '/v'+n+' 502\n/api 404\n/api 503\n/v'+n+' 500\n/ok 200', {['/v'+n]:2,'/api':1}],
};
const name=process.argv[3];
assert(Object.hasOwn(cases,name));
const dir=await mkdtemp(resolve('.cache/method-'));
process.env.O_AGENT_CAS_DIR=join(dir,'cas');
const app=new HarnessServerApp({dataDir:dir,runtimeId:'fixture',runtimeName:'fixture',runtimeKind:'local',masterSecret:'local-only'});
try {
  await app.init();
  const post=(url,data)=>app.app.request('/api/v2/'+url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
  const inputs=new Set(['report.json',cases[name](73)[1]]);
  app.runtimeHooks.register({id:'fixture.guard',async beforeToolCall({toolCall:t}){
    if (t.name==='tool_search') return;
    if (t.name==='read_file' && inputs.has(t.arguments.path)) return;
    if (t.name==='write_file' && t.arguments.path==='report.json') return;
    return {action:'deny',reason:'仅允许读取题述文件和写入 report.json'};
  }});
  for(const arm of ['source','control','reuse']){
    const warm=arm==='source';
    const [task,file,data,answer]=cases[name](warm?41:73);
    const workspace=join(dir,arm==='control'?'independent':'work');
    const target=join(workspace,'report.json');
    await mkdir(workspace,{recursive:true});
    if(arm==='reuse') await rm(target,{force:true});
    await writeFile(join(workspace,file),data);
    const {session}=await (await post('sessions',{title:'fixture',workspaceDir:workspace,permissionProfile:'full_auto'})).json();
    assert.equal(resolve(session.workspaceDir),workspace);
    const summary={name,arm,requests:0,tokens:0,cached:0,router:0,methods:0,decision:null};
    app.resolveModelClient=()=>({config:client.config,async complete(req){
      const messages=req.messages.map(m=>({...m,content:m.content.replaceAll(process.env.USERPROFILE,'HOME')
        .replaceAll(process.env.USERPROFILE.replaceAll('\\','\\\\'),'HOME')}));
      if(req.tools?.length && !summary.schemas) summary.schemas=req.tools.map(t=>t.name);
      const response=await client.complete({...req,messages});
      summary.requests++;
      summary.tokens+=response.usage.totalTokens;
      summary.cached+=response.usage.cachedPromptTokens??0;
      if(req.purpose==='distillation'){
        summary.router+=response.usage.totalTokens;
        summary.methods=JSON.parse(req.messages.at(-1).content).methods?.length??0;
        try {summary.decision=JSON.parse(response.content).review?.action??null;} catch {summary.decision='invalid';}
      }
      return response;
    }});
    const stream=await (await post('sessions/'+session.id+'/chat',{content:task+' 写入 report.json，回读确认后简短答复。只使用 read_file 和 write_file，不运行命令。',effort:'adaptive',budget:{maxModelRequests:14}})).text();
    summary.complete=stream.includes('"runStatus":"completed"');
    try{assert.deepEqual(JSON.parse(await readFile(target,'utf8')),answer);summary.correct=true;}
    catch {summary.correct=false;}
    const rows=app.store.runtime.reflectionMethods(workspace);
    summary.saved=rows.map(r=>r.method);
    console.log(JSON.stringify(summary));
    if(!summary.complete||!summary.correct) process.exitCode=1;
    if(warm && (!summary.correct||!summary.complete)) break;
  }
} finally {await app.shutdown();await rm(dir,{recursive:true,force:true});}
