import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const { chromium } = await import(process.env.O_PLAYWRIGHT_MODULE ? pathToFileURL(process.env.O_PLAYWRIGHT_MODULE).href : 'playwright');
const browser = await chromium.launch({ headless: true, ...(process.env.O_CHROME_PATH ? { executablePath: process.env.O_CHROME_PATH } : {}) });
const origin = process.env.O_UI_TEST_URL || 'http://127.0.0.1:5188';
const errors = [];
let latestPage;
const directory = await mkdtemp(join(tmpdir(), 'o-folder-'));
await mkdir(join(directory, 'nested'));
await writeFile(join(directory, 'notes.txt'), 'root notes');
await writeFile(join(directory, 'nested', 'notes.txt'), 'nested notes');
async function fixture() {
 const context = await browser.newContext({viewport:{width:1280,height:900}}), page = await context.newPage();
 latestPage = page;
 const state = { shared:false, failFinalize:false, failDispatch:false, conversation:null, task:null, uploads:new Map(), submitted:[], finalized:[] };
 page.on('pageerror', error=>errors.push(error.message));
 await page.route('**/api/**', async route=>{
  const req=route.request(), path=new URL(req.url()).pathname.replace(/^\/api\/v[12]/,'');
  let body=[];
  if(path==='/auth/status')body={authenticationRequired:false};
  else if(path==='/providers')body=[{id:'p1',name:'Provider',model:'test-model',hasApiKey:true,contextWindow:100000}];
  else if(path==='/shared/catalog')body=[{id:'p1',name:'Provider',model:'test-model',hasApiKey:true,contextWindow:100000}];
  else if(path==='/shared/conversations'&&req.method()==='GET')body=state.shared?[{conversationId:'new',role:'mirror',state:'ready',revision:'rev',conversation:state.conversation}]:[];
  else if(path==='/shared/conversations'&&req.method()==='POST'){state.shared=true;state.conversation={id:'new',title:'New',providerId:'p1',permissionProfile:'workspace_autonomous',messages:[]};body={conversation:state.conversation,turns:[],trace:[],files:[],state:'ready',revision:'rev'};}
  else if(path==='/shared/conversations/new/sync')body={conversation:state.conversation,turns:[],trace:[],files:[],state:'ready',revision:'rev'};
  else if(path==='/plugins')body=[{id:'core:conversation_title',type:'core',status:'disabled'}];
  else if(path==='/nodes')body=[{id:'node1',name:'PC',platform:'windows',connectivity:'connected',resources:{maxConcurrentTasks:1},catalog:{models:[{id:'local1',name:'Local',model:'local-model'}]}}];
  else if(path==='/tasks')body=state.task?[state.task]:null;
  else if(path==='/conversations'&&req.method()==='POST')body=state.conversation={id:'new',title:'New',providerId:'p1',permissionProfile:'workspace_autonomous',messages:[]};
  else if(path==='/conversations')body=state.conversation?[state.conversation]:[];
  else if(path==='/conversations/new')body=state.conversation;
  else if(path==='/artifacts/uploads'){
   const input=req.postDataJSON(),id=`upload${state.uploads.size}`;
   body={upload:{id,...input,chunkSize:1024,chunkCount:Math.ceil(input.expectedSize/1024),status:'uploading'}};
   state.uploads.set(id,{...body.upload,chunks:[]});
  }else if(/^\/artifacts\/uploads\/[^/]+$/.test(path)){
   const upload=state.uploads.get(path.split('/').pop());body={chunks:upload.chunks.map((bytes,index)=>({index,sha256:createHash('sha256').update(bytes).digest('hex'),byteSize:bytes.length})),receivedChunkCount:upload.chunks.length};
  }else if(path.includes('/chunks/')){
   const segments=path.split('/'),upload=state.uploads.get(segments[3]),index=Number(segments[5]),bytes=req.postDataBuffer();
   upload.chunks[index]=bytes;body={index,sha256:createHash('sha256').update(bytes).digest('hex'),byteSize:bytes.length};
  }else if(path.endsWith('/finalize')){
   if(state.failFinalize)return route.fulfill({status:503,json:{error:'injected upload failure'}});
   const id=path.split('/')[3],upload=state.uploads.get(id),bytes=Buffer.concat(upload.chunks);
   assert.equal(bytes.length,upload.expectedSize);
   body={id:`artifact-${id}`,fileName:upload.fileName,byteSize:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),mediaType:upload.mediaType};
   state.finalized.push({artifact:body,bytes});
  }else if(path==='/shared/conversations/new/messages'||path==='/agent/conversations/new/turns'||path==='/conversations/new/tasks/cloud'||path==='/conversations/new/tasks/nodes'){
   if(state.failDispatch)return route.fulfill({status:503,json:{error:'injected dispatch failure'}});
   const input=req.postDataJSON();state.submitted.push({path,input});
   if(path.endsWith('/messages'))body={status:'running',turnId:'cloud-turn',conversationId:'new'};
   else if(path.endsWith('/turns'))body={status:'queued',conversationId:'new'};
   else {state.task={id:'task1',nodeId:input.targetNodeId||'cloud',status:'queued',payload:{conversationId:'new'}};body={created:true,task:state.task};}
  }else if(path==='/tasks/task1')body=state.task;
  return route.fulfill({contentType:'application/json',body:JSON.stringify(body)});
 });
 await page.goto(origin);await page.getByRole('textbox',{name:'输入消息内容'}).waitFor();
 return {context,page,state};
}
try {
 for(const target of ['current','cloud','local']) {
  const {context,page,state}=await fixture();
  if(target!=='current'){
   await page.getByRole('button',{name:'执行位置 当前服务节点'}).click();
   await page.getByRole('button',{name:target==='cloud'?'云端执行':'PC windows',exact:true}).click();
   await page.getByRole('button',{name:target==='cloud'?'执行位置 云端执行':'执行位置 PC'}).waitFor();
  }
  if(target==='cloud'){await page.getByRole('button',{name:'选择模型',exact:true}).click();await page.getByRole('dialog',{name:'选择模型'}).getByRole('button').filter({hasText:'test-model'}).click();}
  await page.getByRole('button',{name:'附加任务文件',exact:true}).click();
  const chooserEvent=page.waitForEvent('filechooser');
  await page.getByRole('button',{name:'添加任务文件',exact:true}).click();
  const chooser=await chooserEvent;
  await chooser.setFiles({name:'requirements.txt',mimeType:'text/plain',buffer:Buffer.from('attachment bytes')});
  await page.locator('.composer-task-file').filter({hasText:'requirements.txt'}).waitFor();
  await page.getByRole('button',{name:'附加任务文件',exact:true}).click();
  if(target==='current'&&process.env.O_UI_SCREENSHOTS) await page.screenshot({path:process.env.O_UI_SCREENSHOTS+'/attachments-menu.png'});
  const folderEvent=page.waitForEvent('filechooser');await page.getByRole('button',{name:'添加文件夹',exact:true}).click();
  await (await folderEvent).setFiles(directory);
  await page.locator('.composer-task-file').filter({hasText:'.tar'}).waitFor();
  if(target==='current'&&process.env.O_UI_SCREENSHOTS) await page.screenshot({path:process.env.O_UI_SCREENSHOTS+'/attachments-selected.png'});
  await page.getByRole('textbox',{name:'输入消息内容'}).fill('read uploaded inputs');
  state.failFinalize=true;await page.getByRole('button',{name:'发送',exact:true}).click();
  await page.getByText('injected upload failure',{exact:true}).waitFor();
  assert.equal(state.submitted.length,0);assert.equal(await page.locator('.composer-task-file').count(),2);
  assert.equal(await page.getByRole('textbox',{name:'输入消息内容'}).inputValue(),'read uploaded inputs');
  state.failFinalize=false;state.failDispatch=true;
  await page.getByRole('button',{name:'发送',exact:true}).click();await page.getByText('injected dispatch failure',{exact:true}).waitFor();
  assert.equal(state.submitted.length,0);assert.equal(await page.locator('.composer-task-file').count(),2);
  state.failDispatch=false;await page.getByRole('button',{name:'发送',exact:true}).click();
  await page.waitForFunction(()=>document.querySelectorAll('.composer-task-file').length===0);
  assert.equal(state.submitted.length,1);
  assert.equal(state.submitted[0].input.artifactIds.length,2);
  assert.equal(state.submitted[0].path,target==='current'?'/agent/conversations/new/turns':target==='cloud'?'/shared/conversations/new/messages':'/conversations/new/tasks/nodes');
  for(const id of state.submitted[0].input.artifactIds) assert(state.finalized.some(item=>item.artifact.id===id),'dispatch must consume finalized artifact IDs');
  assert(state.finalized.some(item=>item.bytes.equals(Buffer.from('attachment bytes'))));
  assert(state.finalized.some(item=>item.artifact.fileName.endsWith('.tar')&&item.bytes.includes(Buffer.from('nested/notes.txt'))));
  assert.equal(await page.getByRole('textbox',{name:'输入消息内容'}).inputValue(),'');
  assert.equal(await page.getByText('执行状态格式无效，请重试。',{exact:true}).count(),0);
  await context.close();
 }
 const phone=await fixture(); await phone.page.setViewportSize({width:375,height:812});
 await phone.page.getByRole('button',{name:'添加附件',exact:true}).click();
 assert(await phone.page.getByRole('button',{name:'添加任务文件',exact:true}).isEnabled());
 assert(await phone.page.getByRole('button',{name:'添加文件夹',exact:true}).isEnabled());
 assert(await phone.page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
 if(process.env.O_UI_SCREENSHOTS) await phone.page.screenshot({path:process.env.O_UI_SCREENSHOTS+'/attachments-phone.png'});
 await phone.context.close();
 assert.deepEqual(errors,[]);
 console.log('PASS: v0.2.4 null tasks, clickable file/folder pickers, verified artifact dispatch on current/cloud/local, failed upload/dispatch preserve draft and attachments.');
} catch(error) { if(latestPage){ await latestPage.screenshot({path:process.env.O_UI_SCREENSHOTS+'/attachments-failure.png'}); console.log(await latestPage.locator('body').innerText()); console.log(errors); } throw error; } finally { await browser.close(); if (!directory.startsWith(join(tmpdir(), 'o-folder-'))) throw new Error('Unexpected test cleanup path'); await rm(directory,{recursive:true,force:true}); }
