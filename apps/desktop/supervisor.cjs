// Only a verified, continuously healthy minute earns a fresh restart budget.
function createSupervisor({ launch, onFailure, onStatus, maxRestarts = 6 }) {
  let phase = 'idle';
  let failures = 0;
  let healthySince;
  let timer;

  function transition(next) {
    phase = next;
    onStatus(next);
  }

  function failed(error) {
    if (phase !== 'starting' && phase !== 'online') return;
    if (healthySince !== undefined && Date.now() - healthySince >= 60_000) failures = 0;
    healthySince = undefined;
    if (failures >= maxRestarts) {
      transition('failed');
      onFailure(error);
      return;
    }
    const delay = Math.min(1000 * 2 ** failures, 30_000);
    failures += 1;
    transition('restarting');
    timer = setTimeout(start, delay);
  }

  async function start() {
    if (!['idle', 'failed', 'restarting'].includes(phase)) return;
    clearTimeout(timer);
    if (phase === 'failed') failures = 0;
    transition('starting');
    try {
      await launch();
      if (phase !== 'starting') return;
      healthySince = Date.now();
      transition('online');
    } catch (error) {
      failed(error);
    }
  }

  return {
    start,
    // A close during launch is handled by the launch promise's health checks.
    crashed(error) {
      if (phase === 'online') failed(error);
    },
    stop() {
      clearTimeout(timer);
      transition('stopped');
    },
    get phase() { return phase; },
  };
}

async function readRuntime(port) {
  const response = await fetch('http://127.0.0.1:' + port + '/api/v2/health', {
    signal: AbortSignal.timeout(2000),
  });
  if (!response.ok) throw Error('服务状态不可用 HTTP ' + response.status);
  const { ok, runtime } = await response.json();
  if (!ok || runtime?.kind !== 'local' || !Array.isArray(runtime.activeTaskIds)) {
    throw Error('无法确认本地任务状态');
  }
  return runtime;
}

function runtimeStatus(runtime) {
  if (runtime.activeTaskIds.length || runtime.status === 'busy') return 'Running';
  return runtime.status === 'online' ? 'Online' : 'Offline';
}

// The first quit is cancelled synchronously. Only a fresh health check or
// explicit consent permits the second quit to tear down the child process.
function createQuitGuard({ smoke, hasChild, read, confirm, shutdown, quit, report }) {
  let checking = false;
  let approved = false;
  return async (event) => {
    if (approved) return;
    if (smoke || !hasChild()) {
      approved = true;
      shutdown();
      return;
    }
    event.preventDefault();
    if (checking) return;
    checking = true;
    try {
      let warning;
      try {
        const runtime = await read();
        if (runtimeStatus(runtime) !== 'Online') {
          warning = runtime.activeTaskIds.length
            ? '仍有 ' + runtime.activeTaskIds.length + ' 个任务正在执行。退出将中断任务。'
            : '无法确认服务空闲，退出可能中断任务。';
        }
      } catch (error) {
        warning = '无法核实任务状态，退出可能中断任务。' + String(error);
      }
      if (warning && !(await confirm(warning))) return;
      approved = true;
      shutdown();
      quit();
    } catch (error) {
      report(error);
    } finally {
      checking = false;
    }
  };
}

module.exports = { createSupervisor, createQuitGuard, readRuntime, runtimeStatus };
