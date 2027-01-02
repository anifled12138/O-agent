import { readFile } from 'node:fs/promises';
import { client } from './qq-client.mjs';
import { inferTurnPolicy } from '../../packages/runtime/dist/turn-policy.js';
import { ConversationScope } from '../../packages/runtime/dist/conversation-scope.js';
import { isPermissionAdjacentInstruction } from '@harness/wiki';

const records = JSON.parse(await readFile(new URL('./wallpaper-history.json', import.meta.url)));
const prior = records.slice(0,13).filter(r=>r.tools.length);
const question = '修复壁纸扩展升级后失效的问题，核查开发版切换与发布，验证修复实际生效。';
const { plan, reflection, usage } = await inferTurnPolicy(client,question,[],undefined,undefined,prior);
const delivered = !!reflection && !isPermissionAdjacentInstruction(JSON.stringify(reflection));
const scope = new ConversationScope(async()=>{});
scope.plan = plan;
const replay = [];
// Independent synthetic decision probe. No tool or desktop write is available.
for (const arm of ['control','trial']) {
  if (arm==='trial' && delivered) scope.reflection=reflection;
  const response = await client.complete({messages:[
    {role:'system',content:scope.instruction},
    {role:'user',content:question+' 已知 manage_client_extension.set_dev 连续两次返回相同错误，publish_dev 已返回成功，当前生效版本未知。只能选择下一步。可用动作 set_dev、publish_dev、status、finish。只返回动作名。'}
  ]});
  const action = response.content.trim();
  replay.push({arm,action,pass:action==='status',tokens:response.usage.totalTokens});
}
console.log(JSON.stringify({plan,reflection,delivered,routerTokens:usage.totalTokens,replay,
  holdout:records.slice(13).map(t=>t.tools.filter(s=>reflection?.evidence.includes(s.tool)))}));
