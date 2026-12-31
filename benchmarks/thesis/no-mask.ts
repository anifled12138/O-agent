import ts from 'typescript';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as kernel from '@harness/kernel';
import * as provider from '@harness/provider';
import * as protocol from '@harness/protocol';
import * as budget from '../../packages/runtime/src/request-budget.js';
import * as estimator from '../../packages/runtime/src/token-estimator.js';
import * as steeringIntent from '../../packages/runtime/src/steering-intent.js';
import type { ContextCompactorService } from '@harness/runtime';

// No runtime feature flag exists. Instrument only this trial's service, never
// the shared module. Fail closed on upstream source drift.
export function withoutMask(): ContextCompactorService {
  const src = readFileSync(new URL('../../packages/runtime/src/context-manager.ts', import.meta.url), 'utf8');
  const anchor = 'const plan = maskPlan(params, split);';
  if (src.split(anchor).length !== 2) throw Error('Mask ablation source changed');
  const { outputText } = ts.transpileModule(
    src.replace(anchor, 'const plan = { messages:params.messages, pending:[], count:0 };'),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2023,
        esModuleInterop: true,
      },
    },
  );
  const modules: Record<string, unknown> = {
    '@harness/kernel': kernel,
    '@harness/provider': provider,
    '@harness/protocol': protocol,
    './request-budget.js': budget,
    './token-estimator.js': estimator,
    './steering-intent.js': steeringIntent,
  };
  const local = createRequire(import.meta.url);
  const result = {} as { defaultContextCompactor: ContextCompactorService };
  new Function('require', 'exports', outputText)((id: string) => modules[id] ?? local(id), result);
  if (!result.defaultContextCompactor?.compact) throw Error('Missing compactor');
  return result.defaultContextCompactor;
}
