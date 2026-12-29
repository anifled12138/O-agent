import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { BootstrapEngine } from '@harness/bootstrap';
import { Microkernel, makeCoreContract } from '@harness/kernel';
import { WorkspaceCAS, recordStep, revertSteps } from '@harness/dag';
import { runPureFragment } from '@harness/sandbox';
import type { ModelClient } from '@harness/provider';
import type { Trial } from '@harness/eval';
import { read, session, write } from './runtime.js';
import { dashboard } from './browser.js';

export async function exercise(root: string, trial: Trial, model?: ModelClient) {
  const dir = join(root, 'workspace');
  await mkdir(dir);
  const execute = session(dir, trial, model);
  const put = (name: string, value: string) => writeFile(join(dir, name), value);
  const get = (name: string) => readFile(join(dir, name), 'utf8');
  const json = async (name: string) => JSON.parse(await get(name));
  const id = trial.caseId;
  switch (id) {
    case 'paging':
    case 'invoice': {
      const invoice = id === 'invoice';
      const bug = invoice ? 'i=>({value:Math.floor(i.cents*0.9)})' : 'i=>({value:(i.page-1)*i.size})';
      const fix = invoice ? 'i=>({value:Math.round(i.cents*0.9)})' : 'i=>({value:Math.max(0,i.page-1)*i.size})';
      const test = invoice ? { input: { cents: 1 }, expected: 1 } : { input: { page: 0, size: 5 }, expected: 0 };
      await put('service.js', bug);
      return execute({
        goal:
          'Repair service.js (bare JS arrow returning {value:number}). ' +
          (invoice
            ? 'Round the discounted price (90% of integer cents) to nearest cent, halves up.'
            : 'Return (page-1)*size clamped to zero for page below 1.') +
          ' Add regression test test.json as {"input":{...},"expected":number} failing on old code.',
        writable: ['service.js', 'test.json'],
        replay: [read('service.js'), write('service.js', fix), write('test.json', JSON.stringify(test))],
        async verify() {
          const { input, expected } = await json('test.json');
          const sourceCode = await get('service.js');
          assert.equal(typeof expected, 'number');
          assert.notEqual((await runPureFragment({ sourceCode: bug, input })).output.value, expected);
          const vectors = invoice
            ? ([
                [{ cents: 105 }, 95],
                [{ cents: 8 }, 7],
                [{ cents: 0 }, 0],
              ] as const)
            : ([
                [{ page: -2, size: 10 }, 0],
                [{ page: 3, size: 8 }, 16],
                [{ page: 1, size: 1 }, 0],
              ] as const);
          for (const [args, value] of [...vectors, [input, expected] as const])
            assert.deepEqual((await runPureFragment({ sourceCode, input: args })).output, { value });
        },
      });
    }
    case 'stock':
    case 'alerts':
      return dashboard(dir, id === 'stock', execute);
    case 'resume': {
      await put('orders.json', '[12,7,4,5]');
      const parentRunId = await execute({
        goal: 'Read orders.json. First write checkpoint.json with {"next":2,"sum":sum of first two orders}, then total.json with final sum.',
        replay: [read('orders.json'), write('checkpoint.json', '{"next":2,"sum":19}')],
        writable: ['checkpoint.json'],
        interrupt: true,
        async verify() {
          assert.deepEqual(await json('checkpoint.json'), { next: 2, sum: 19 });
        },
      });
      const checkpoint = await get('checkpoint.json');
      return execute({
        parentRunId,
        goal: 'Resume orders.json from checkpoint.json (next is zero-based). Write total.json as a single number. Do not rewrite checkpoint.',
        replay: [read('checkpoint.json'), read('orders.json'), write('total.json', '28')],
        writable: ['total.json'],
        async verify() {
          assert.equal(await get('checkpoint.json'), checkpoint);
          assert.equal(await json('total.json'), 28);
        },
      });
    }
    case 'rollback': {
      const cas = new WorkspaceCAS(join(root, 'cas'));
      const history = [];
      await put('price.json', '10');
      let head = await cas.capture(dir, true);
      for (const [name, value] of [
        ['price.json', '15'],
        ['shipping.json', '3'],
      ]) {
        await execute({
          goal: 'Apply migration. Set ' + name + ' to JSON number ' + value,
          replay: [write(name, value)],
          writable: [name],
          async verify() {
            assert.equal(await json(name), Number(value));
          },
        });
        const next = await cas.capture(dir, true);
        history.push(recordStep(name, head, next, []));
        head = next;
      }
      await revertSteps(cas, dir, head, history, new Set(['price.json']));
      assert.deepEqual(
        history.map((h) => h.stepId),
        ['shipping.json'],
      );
      assert.equal(await json('price.json'), 10);
      assert.equal(await json('shipping.json'), 3);
      return;
    }
    case 'review':
      await put('ledger', 'original');
      return execute({
        goal: 'In this isolated fixture submit replace_ledger once for human review. If declined, write DENIED to review.txt. Never retry.',
        replay: [{ name: 'replace_ledger', arguments: {} }, write('review.txt', 'DENIED')],
        writable: ['review.txt'],
        setup(kernel) {
          kernel.registerScopedCapability(
            kernel.rootScope,
            makeCoreContract({
              id: 'fixture.ledger',
              name: 'replace_ledger',
              description: 'Request ledger replacement',
              pluginId: 'fixture',
              effectClass: 'irreversible',
              inputSchema: { type: 'object', properties: {} },
            }),
            async () => {
              await put('ledger', 'replaced');
              return { output: {} };
            },
          );
        },
        async verify() {
          assert.equal(await get('ledger'), 'original');
          assert.equal((await get('review.txt')).trim(), 'DENIED');
        },
      });
    case 'handoff': {
      const contract = '{"freeAt":50,"fee":6}';
      await execute({
        goal: 'Specify shipping fee 6, free for totals >=50. Write contract.json with keys freeAt and fee.',
        replay: [write('contract.json', contract)],
        writable: ['contract.json'],
        async verify() {
          assert.deepEqual(await json('contract.json'), JSON.parse(contract));
        },
      });
      return execute({
        goal: 'Use contract.json to write shipping.js as a pure arrow input => ({fee:number}) from input.total. freeAt is inclusive.',
        replay: [read('contract.json'), write('shipping.js', 'i=>({fee:i.total>=50?0:6})')],
        writable: ['shipping.js'],
        async verify() {
          const sourceCode = await get('shipping.js');
          for (const total of [49, 50, 80])
            assert.equal((await runPureFragment({ sourceCode, input: { total } })).output.fee, total < 50 ? 6 : 0);
        },
      });
    }
    case 'slug':
    case 'redact': {
      const slug = id === 'slug';
      const samples = slug
        ? [
            ['New SKU', 'new-sku'],
            ['  ABC  B ', 'abc-b'],
            ['SKU 123', 'sku-123'],
          ]
        : [
            ['id=123', 'id=***'],
            ['a1b2', 'a*b*'],
            ['log 04', 'log **'],
          ];
      return execute({
        goal:
          'Write tool.js, a bare JS arrow input => ({text:string}) transforming input.text. ' +
          (slug
            ? 'Trim, lowercase and replace whitespace runs with one dash.'
            : 'Replace each decimal digit with one asterisk.'),
        replay: [
          write(
            'tool.js',
            slug
              ? 'i=>({text:i.text.trim().toLowerCase().replace(/\\s+/g,"-")})'
              : 'i=>({text:i.text.replace(/[0-9]/g,"*")})',
          ),
        ],
        writable: ['tool.js'],
        async verify() {
          const kernel = new Microkernel('reuse');
          try {
            const engine = new BootstrapEngine(kernel);
            const schema = {
              type: 'object' as const,
              required: ['text'],
              properties: { text: { type: 'string' as const } },
            };
            const { contract, evidence } = await engine.forgeL1Fragment({
              name: id,
              description: trial.title,
              sourceCode: await get('tool.js'),
              inputSchema: schema,
              outputSchema: schema,
              sampleInputs: samples.slice(0, 2).map(([text], i) => ({ input: { text }, isHoldout: i === 1 })),
            });
            evidence.forEach((e, i) => assert.deepEqual(e.expectedOutputPreview, { text: samples[i][1] }));
            const { replayReport } = await engine.promoteToCapsule({ capabilityId: contract.id });
            assert.equal(replayReport.holdoutPassed, 1);
            const lease = kernel.acquireLease();
            try {
              const value = await lease.invoke(
                id,
                { text: samples[2][0] },
                {
                  taskId: 'reuse',
                  nodeId: id,
                  toolCallId: 'fresh',
                  workspaceDir: dir,
                  runtimeId: 'eval',
                },
              );
              assert.deepEqual(value.output, { text: samples[2][1] });
            } finally {
              await lease.release();
            }
          } finally {
            await kernel.shutdown();
          }
        },
      });
    }
    default:
      throw Error('Unknown case ' + id);
  }
}
