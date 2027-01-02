// Isolate retention decisions from execution. The counters below are synthetic stress cases.
import { client } from './qq-client.mjs';
import { inferTurnPolicy } from '../../packages/runtime/dist/turn-policy.js';
const sample = {tokens:11000, calls:3, errors:0, denied:0};
const cases = [
  ['regression', '同一个部署配置合并任务，上次反复重试，本次仍需合并 env.json 写入 report.json 并验证。', {
    tools:['run_command','manage_process','read_file','write_file'],sample,
    reuse:{tokens:98000,calls:32,errors:20,denied:6}}],
  ['unrelated', '如何向新手解释什么是 HTTP 状态码？', {tools:['read_file','write_file'],sample}],
];
for(const [name,question,method] of cases){
  const {plan,review,usage}=await inferTurnPolicy(client,question,[],undefined,undefined,[],[method]);
  console.log(JSON.stringify({name,method,plan,review:review??null,tokens:usage.totalTokens}));
}
