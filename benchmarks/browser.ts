import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { chromiumPath } from '@harness/eval';
import { runPureFragment } from '@harness/sandbox';
import { write, type Execute } from './runtime.js';

export async function dashboard(dir: string, stock: boolean, execute: Execute) {
  const executablePath = chromiumPath();
  assert(executablePath, 'Configure HARNESS_BROWSER_PATH for Chromium');
  const rows = stock ? [{ qty: 5 }, { qty: 0 }, { qty: 12 }] : [{ read: false }, { read: true }, { read: false }];
  const fn = stock
    ? 'input => ({ count: input.rows.reduce((s,r)=>s+r.qty,0) })'
    : 'input => ({ count: input.rows.filter(r=>!r.read).length })';
  const html =
    '<button id="refresh">Refresh</button><output id="count"></output>' +
    '<script>document.querySelector("#refresh").onclick=async()=>{' +
    'document.querySelector("#count").textContent=(await (await fetch("/api")).json()).count}</script>';
  const browser = await chromium.launch({ executablePath, chromiumSandbox: true, headless: true, timeout: 15000 });
  try {
    await execute({
      goal:
        'Write api.js as a bare pure JS arrow expression input => ({count: number}) for ' +
        (stock ? 'sum of input.rows[].qty' : 'number of input.rows with read=false') +
        '. Write standalone index.html with #refresh button fetching GET /api on every click, render response.count in #count. No external resources.',
      writable: ['api.js', 'index.html'],
      replay: [
        write('api.js', fn),
        write('index.html', html.replace('.count}', '.total}')),
        null,
        write('index.html', html),
      ],
      async verify() {
        const sourceCode = await readFile(join(dir, 'api.js'), 'utf8');
        const body = await readFile(join(dir, 'index.html'), 'utf8');
        const responses = await Promise.all(
          [rows, rows.slice(0, 1)].map(
            async (items) => (await runPureFragment({ sourceCode, input: { rows: items } })).output,
          ),
        );
        const expected = stock ? [17, 5] : [2, 1];
        assert.deepEqual(
          responses.map((r) => r.count),
          expected,
        );
        let hits = 0;
        const server = createServer((req, res) => {
          if (req.url === '/api') {
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify(responses[hits++]));
          } else {
            res.writeHead(200, {
              'Content-Type': 'text/html',
              'Content-Security-Policy':
                "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; base-uri 'none'",
            });
            res.end(body);
          }
        });
        const context = await browser.newContext({ serviceWorkers: 'block' });
        try {
          await new Promise<void>((resolve, reject) =>
            server.once('error', reject).listen(0, '127.0.0.1', resolve),
          );
          const address = server.address();
          assert(address && typeof address !== 'string');
          const origin = 'http://127.0.0.1:' + address.port;
          await context.route('**/*', (route) =>
            new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
          );
          const page = await context.newPage();
          page.setDefaultTimeout(2500);
          await page.goto(origin);
          for (const count of expected) {
            await Promise.all([page.waitForResponse(origin + '/api'), page.locator('#refresh').click()]);
            await page
              .locator('#count')
              .filter({ hasText: new RegExp('^' + count + '$') })
              .waitFor({ timeout: 1200 });
          }
          assert.equal(hits, 2);
        } finally {
          server.close();
          await context.close();
        }
      },
    });
  } finally {
    await browser.close();
  }
}
