import assert from 'node:assert/strict';
import { probeBwrap } from '@harness/eval';
import { chromium } from 'playwright-core';

const env = process.env;
const mode = process.argv[2] || 'smoke';
const base = 'http://127.0.0.1:' + (env.HARNESS_PORT || '8787');
const token = env.HARNESS_AUTH_TOKEN;
const get = (url, auth = false) =>
  fetch(base + url, {
    headers: auth ? { Authorization: 'Bearer ' + token } : {},
    signal: AbortSignal.timeout(7000),
  });
if (mode !== 'preflight') {
  const reply = await get('/api/v2/health');
  assert.equal(reply.status, 200);
  const health = await reply.json();
  assert(
    health.ok && health.authRequired && health.runtime?.kind === 'cloud',
    'Expected authenticated cloud runtime',
  );
  if (mode === 'health') process.exit(0);
  assert.equal((await get('/api/v2/eval/health')).status, 401);
  const diagnostics = await (await get('/api/v2/eval/health', true)).json();
  assert(diagnostics.eventChainValid && diagnostics.authEnabled && diagnostics.chromiumAvailable);
  assert.equal(diagnostics.runtimeKind, 'cloud');
  if (process.platform === 'linux') assert(diagnostics.bwrapAvailable);
  console.log(diagnostics);
}
assert(process.getuid?.() !== 0, 'Run the service as an unprivileged user');
assert(
  token?.length >= 32 && env.HARNESS_MASTER_SECRET?.length >= 32 && token !== env.HARNESS_MASTER_SECRET,
  'Configure distinct HARNESS_AUTH_TOKEN and HARNESS_MASTER_SECRET (32+ characters)',
);
if (process.platform === 'linux') {
  assert(await probeBwrap(), 'Bubblewrap isolation failed');
  console.log('Bubblewrap isolated process verified');
}
const browser = await chromium.launch({
  executablePath: env.HARNESS_BROWSER_PATH,
  chromiumSandbox: true,
  headless: true,
  timeout: 20000,
});
try {
  const page = await browser.newPage();
  if (mode === 'preflight') {
    await page.goto('chrome://sandbox');
    await page.waitForFunction(() => /Seccomp-BPF sandbox\s+Yes/i.test(document.body.innerText), undefined, {
      timeout: 8000,
    });
    const text = await page.locator('body').innerText();
    assert.match(text, /Seccomp-BPF sandbox\s+Yes/i, 'Chromium seccomp sandbox unavailable');
  } else {
    await page.goto(base);
    await page.locator('#root > *').first().waitFor({ timeout: 15000 });
    assert.match(await page.title(), /O-Agent/i);
  }
  console.log('Chromium ' + mode + ' passed');
} finally {
  await browser.close();
}
