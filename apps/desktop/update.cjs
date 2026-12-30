const { createHash } = require('node:crypto');
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { createWriteStream, createReadStream } = require('node:fs');

const releases = 'https://github.com/anifled12138/O-agent/releases/latest/download/';
function newer(candidate, current) {
  if (![candidate, current].every((v) => typeof v === 'string' && /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(v)))
    throw Error('版本号无效');
  const a = candidate.split('.').map(BigInt);
  const b = current.split('.').map(BigInt);
  const i = a.findIndex((n, i) => n !== b[i]);
  return i >= 0 && a[i] > b[i];
}


async function verifyDigest(file, expected) {
  if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/i.test(expected)) throw Error('SHA-256 格式无效');
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  if (hash.digest('hex') !== expected.toLowerCase()) throw Error('安装包 SHA-256 校验失败');
}

async function verifyUpdateBundle(file, manifest, currentVersion) {
  const { version, sha256 } = manifest ?? {};
  if (!newer(version, currentVersion)) throw Error('更新版本必须高于当前版本');
  await verifyDigest(file, sha256);
  return version;
}

async function checkOfflineUpdate(app, dialog) {
  const { canceled, filePaths } = await dialog.showOpenDialog({
    title: '选择与 windows-update.json 放在同一目录的安装包',
    properties: ['openFile'],
    filters: [{ name: 'O-Agent 安装包', extensions: ['exe'] }],
  });
  if (canceled || !filePaths.length) return;
  const file = filePaths[0];
  const manifest = JSON.parse(await fs.readFile(path.join(path.dirname(file), 'windows-update.json'), 'utf8'));
  const version = await verifyUpdateBundle(file, manifest, app.getVersion());
  await dialog.showMessageBox({
    message: '版本 ' + version + ' 的安装包与清单 SHA-256 一致',
    detail: '仅校验版本和文件完整性，未验证发布者身份，未执行安装。',
  });
}

async function download(response, file, expected) {
  if (!response.ok || !response.body || !/^[a-f0-9]{64}$/i.test(expected)) throw Error('安装包信息无效');
  await pipeline(response.body, createWriteStream(file, { flags: 'wx' }));
  await verifyDigest(file, expected);
}

async function checkForUpdate(app, dialog, idle, prepareQuit) {
  const manifest = await fetch(releases + 'windows-update.json', { signal: AbortSignal.timeout(12000) });
  if (!manifest.ok) throw Error('版本清单不可用 HTTP ' + manifest.status);
  const { version, sha256 } = await manifest.json();
  if (!newer(version, app.getVersion()))
    return dialog.showMessageBox({ message: '当前已是最新版本 ' + app.getVersion() });
  const { response } = await dialog.showMessageBox({
    message: '发现 O-Agent ' + version,
    buttons: ['稍后', '下载并安装'],
    defaultId: 0,
    cancelId: 0,
    detail:
      '将从 GitHub Release 下载安装程序并校验 SHA-256。安装包未签名。安装时会退出应用，保留数据目录。便携版将转为安装版。',
  });
  if (response !== 1) return;
  const tmp = await fs.mkdtemp(path.join(app.getPath('temp'), 'oagent-update-'));
  const file = path.join(tmp, 'O-Agent-Setup-x64.exe');
  try {
    await download(
      await fetch(releases + 'O-Agent-Setup-x64.exe', { signal: AbortSignal.timeout(300000) }),
      file,
      sha256,
    );
    if (!(await idle())) throw Error('仍有运行中的任务，请在完成后重试。');
    if (typeof prepareQuit === 'function') await prepareQuit();
    const child = spawn(file, [], { detached: true, stdio: 'ignore' });
    await new Promise((resolve, reject) => child.once('spawn', resolve).once('error', reject));
    child.unref();
    app.quit();
  } catch (err) {
    await fs.rm(tmp, { recursive: true, force: true });
    throw err;
  }
}
module.exports = { checkForUpdate, checkOfflineUpdate, verifyUpdateBundle, newer, download };
