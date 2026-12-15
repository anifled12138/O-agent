import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
const { chromium }=await import(pathToFileURL(process.env.O_PLAYWRIGHT_MODULE).href);
const browser=await chromium.launch({headless:true,executablePath:process.env.O_CHROME_PATH});
const output=process.env.O_UI_SCREENSHOTS;await mkdir(output,{recursive:true});
const local={id:'local-provider',name:'PC model',model:'local-only',hasApiKey:true};
const cloud={id:'cloud-provider',name:'Cloud model',model:'cloud-only',hasApiKey:true};
const conversation={id:'shared-source',title:'同一条会话',providerId:local.id,permissionProfile:'workspace_autonomous',executionPaused:false,updatedAt:new Date().toISOString(),messages:[{id:'u1',role:'user',content:'之前的任务'},{id:'a1',role:'assistant',content:'之前的结果'}]};
const state={published:false,failPublish:true,blocked:false,failSend:true,models:[cloud],snapshot:null,keys:[],executions:0};
const errors=[];
async function open(viewport={width:1280,height:900}){
 const context=await browser.newContext({viewport}),page=await context.newPage();page.on('pageerror',e=>errors.push(e.message));
 await page.route('**/api/**',async route=>{
  const req=route.request(),path=new URL(req.url()).pathname.replace(/^\/api\/v[12]/,'');let body=[];
  if(path==='/auth/status')body={authenticationRequired:false};
  else if(path==='/providers')body=[local];
  else if(path==='/plugins')body=[{id:'core:conversation_title',type:'core',status:'disabled'}];
  else if(path==='/conversations')body=[conversation];
  else if(path==='/conversations/shared-source')body=state.snapshot?.conversation||conversation;
  else if(path==='/tasks'||path==='/nodes')body=[];
  else if(path==='/shared/catalog')body=state.models;
  else if(path==='/shared/conversations')body=state.published?[{conversationId:conversation.id,role:'mirror',state:state.blocked?'syncing':'ready',revision:state.snapshot.revision,conversation:state.snapshot.conversation}]:[];
  else if(path==='/shared/conversations/shared-source/publish'){
   assert.equal(req.postDataJSON().providerId,cloud.id);
   if(state.failPublish)return route.fulfill({status:503,json:{error:'上传暂时失败'}});
   state.published=true;state.snapshot={conversation:{...conversation,providerId:cloud.id},turns:[],trace:[],files:[{path:'nested/result.md',artifactId:'cloud-file',localArtifactId:'cached-file',sha256:'a'.repeat(64),byteSize:7}],state:'ready',revision:'revision-1'};body=state.snapshot;
  }else if(path==='/shared/conversations/shared-source/sync')body={...state.snapshot,state:state.blocked?'syncing':'ready'};
  else if(path==='/shared/conversations/shared-source/messages'){
   const input=req.postDataJSON();assert.equal(input.content,'请在云端继续');state.keys.push(req.headers()['idempotency-key']);
   if(state.keys.length===1){state.executions++;state.snapshot={...state.snapshot,revision:'revision-2',conversation:{...state.snapshot.conversation,messages:[...conversation.messages,{id:'u2',role:'user',content:input.content},{id:'a2',role:'assistant',content:'云端完成的新结果'}]}};}
   if(state.failSend)return route.fulfill({status:503,json:{error:'返回响应丢失'}});
   body={conversationId:conversation.id,turnId:'cloud-turn',status:'running'};
  }else if(path==='/shared/conversations/shared-source/approvals')body=[];
  else if(path.endsWith('/trace'))body=state.snapshot?.trace||[];
  else if(path.endsWith('/turns'))body=state.snapshot?.turns||[];
  return route.fulfill({json:body});
 });
 await page.goto(process.env.O_UI_TEST_URL);await page.getByRole('textbox',{name:'输入消息内容'}).waitFor();return {context,page};
}
let latest;
try{
 const desktop=await open();latest=desktop.page;const page=desktop.page;
 await page.locator('.sidebar-convo-btn').filter({hasText:'同一条会话'}).click();
 await page.getByRole('button',{name:'更多对话操作',exact:true}).click();await page.getByRole('button',{name:'在云端继续',exact:true}).click();
 const dialog=page.getByRole('dialog',{name:'在云端继续'});await dialog.waitFor();
 assert.equal(await dialog.getByRole('combobox').inputValue(),'');assert.equal(await dialog.getByRole('option',{name:/local-only/}).count(),0);
 await dialog.getByRole('combobox').selectOption(cloud.id);await dialog.getByRole('button',{name:'同步并在云端继续'}).click();
 await dialog.getByRole('alert').filter({hasText:'上传暂时失败'}).waitFor();assert(await dialog.isVisible());
 state.failPublish=false;await dialog.getByRole('button',{name:'同步并在云端继续'}).click();await dialog.waitFor({state:'hidden'});
 await page.getByRole('button',{name:'选择模型，当前 cloud-only'}).waitFor();
 await page.getByRole('button',{name:'选择模型，当前 cloud-only'}).click();const models=page.getByRole('dialog',{name:'选择模型'});
 assert.equal(await models.getByText('local-only',{exact:true}).count(),0);await page.keyboard.press('Escape');
 const input=page.getByRole('textbox',{name:'输入消息内容'});await input.fill('等待同步时可以写草稿');state.blocked=true;
 await page.waitForFunction(()=>document.querySelector('button[aria-label="发送"]')?.disabled===true);
 assert(await input.isEnabled());await input.fill('请在云端继续');await input.press('Enter');assert.equal(state.keys.length,0);assert.equal(await input.inputValue(),'请在云端继续');
 state.blocked=false;await page.waitForFunction(()=>!document.querySelector('button[aria-label="发送"]')?.disabled);
 await page.getByRole('button',{name:'发送',exact:true}).click();await page.getByText('返回响应丢失',{exact:true}).waitFor();assert.equal(await input.inputValue(),'请在云端继续');
 await page.getByText('云端完成的新结果',{exact:true}).waitFor();state.failSend=false;
 await page.waitForFunction(()=>!document.querySelector('button[aria-label="发送"]')?.disabled);await page.getByRole('button',{name:'发送',exact:true}).click();
 await page.waitForFunction(()=>document.querySelector('textarea[aria-label="输入消息内容"]')?.value==='');
 assert.equal(state.executions,1);assert.equal(state.keys.length,2);assert.equal(state.keys[0],state.keys[1]);
 await page.getByText('共享产物 · 1',{exact:true}).click();
 assert.equal(new URL(await page.getByRole('link',{name:'nested/result.md'}).getAttribute('href')).pathname,'/api/v1/shared/conversations/shared-source/files/cloud-file');
 await page.screenshot({path:output+'/shared-desktop.png'});
 const phone=await open({width:390,height:844});latest=phone.page;
 await phone.page.getByRole('button',{name:'展开侧边栏'}).click();await phone.page.locator('.sidebar-convo-btn').filter({hasText:'同一条会话'}).click();
 await phone.page.getByText('云端完成的新结果',{exact:true}).waitFor();await phone.page.getByRole('button',{name:'选择模型，当前 cloud-only'}).waitFor();
 assert(await phone.page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));await phone.page.screenshot({path:output+'/shared-phone.png'});
 state.models=[];await page.reload();await page.locator('.sidebar-convo-btn').filter({hasText:'同一条会话'}).click();await page.getByRole('textbox',{name:'输入消息内容'}).fill('云端模型已删除');
 await page.waitForFunction(()=>document.querySelector('button[aria-label="发送"]')?.disabled===true);assert.equal(await page.getByRole('button',{name:'选择模型，当前 local-only'}).count(),0);
 assert.deepEqual(errors,[]);await phone.context.close();await desktop.context.close();
 console.log('PASS: explicit cloud-only model, publish failure retains dialog, send gate keeps drafts editable, response loss retry reuses key, two clients share history/artifact, missing model never falls back locally.');
}catch(error){if(latest){await latest.screenshot({path:output+'/shared-failure.png'});console.log(await latest.locator('body').innerText());}throw error;}finally{await browser.close();}
