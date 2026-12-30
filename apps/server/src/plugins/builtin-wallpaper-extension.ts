import type { PluginBundleManifest } from '../plugin-bundle-types.js';

export function clientManifest(id: string, name: string, description: string): PluginBundleManifest {
  return { id, name, description, version: '1.0.0', apiVersion: 2,
    client: { entry: 'client/entry.mjs', style: 'client/style.css', hostApi: '^1.0.0', execution: 'trusted-main' } };
}

const manifest = clientManifest('oa.wallpaper', '动态壁纸与主题', '选择图片或视频，调整界面透明度与背景效果。');

const entry = String.raw`
export async function activate(ctx) {
  const url = '/api/v2/settings/appearance';
  const ext = '/api/v2/client-extensions/oa.wallpaper';
  const { toast, capabilities } = ctx.host;
  const node = (tag, text = '') => {
    const el = document.createElement(tag);
    el.textContent = text;
    return el;
  };
  const safe = fn => async () => {
    try { await fn(); } catch (err) { toast(String(err), true); }
  };
  const button = (label, fn) => {
    const el = node('button', label);
    el.type = 'button';
    el.onclick = safe(fn);
    return el;
  };
  let current = await ctx.host.apiFetch(url);
  let sync, removeClass, resetTokens, removeAction, media, action;
  const background = node('div');
  background.className = 'oa-wp-layer';
  const shade = node('div');
  ctx.mount('background', background);
  ctx.addStyle('.oa-wp-quick {font:inherit;font-size:12px;opacity:.75;padding:4px 8px;border-radius:8px} .oa-wp-quick:hover{opacity:1}');
  function paint() {
    if (ctx.signal.aborted) return;
    const { settings: s, mediaUrl, mediaKind } = current;
    sync?.();
    resetTokens?.();
    if (!s.wallpaperEnabled || !mediaUrl) {
      if (removeClass) ctx.setTokens({ '--oa-surface-alpha': null, '--oa-sidebar-alpha': null });
      removeClass?.();
      removeClass = undefined;
      if (action) action.hidden = true;
      removeAction?.();
      removeAction = undefined;
      background.replaceChildren();
      media = undefined;
      return;
    }
    removeClass ??= ctx.addRootClass('oa-has-wallpaper');
    resetTokens = ctx.setTokens({ '--oa-surface-alpha': String(s.surfaceOpacity),
      '--oa-sidebar-alpha': String(s.surfaceOpacity) });
    const video = mediaKind === 'video';
    if (!media || media.dataset.path !== s.wallpaperPath || media.error) {
      media = node(video ? 'video' : 'img');
      media.dataset.path = s.wallpaperPath;
      if (video) {
        media.autoplay = media.loop = media.playsInline = true;
        media.muted = s.wallpaperMuted;
      } else media.alt = '';
      media.onerror = () => toast('壁纸加载失败，请检查文件', true);
      media.src = mediaUrl;
      background.replaceChildren(media, shade);
    }
    if (video) media.muted = s.wallpaperMuted;
    media.style.objectFit = s.wallpaperFit;
    media.style.filter = 'blur(' + s.wallpaperBlur + 'px)';
    shade.style.background = 'rgba(0,0,0,' + s.wallpaperDim + ')';
    if (!removeAction) {
      action = button('', () => current.mediaKind === 'video'
        ? save({ wallpaperMuted: !current.settings.wallpaperMuted }) : toggle());
      action.className = 'oa-wp-quick';
      removeAction = ctx.mount('topbar-actions', action);
    }
    action.hidden = false;
    action.textContent = video ? (s.wallpaperMuted ? '取消静音' : '静音') : '关闭壁纸';
  }
  async function save(patch) {
    current = await ctx.host.apiFetch(url, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch) });
    paint();
    if (current.settings.wallpaperEnabled && !current.mediaUrl) toast('请在壁纸设置中选择可用的图片或视频', true);
  }
  const toggle = () => save({ wallpaperEnabled: !current.settings.wallpaperEnabled });
  ctx.registerSlashCommand({ id: 'wallpaper', command: '/wallpaper', label: '壁纸切换',
    description: '快速开关对话背景壁纸', run: toggle });
  ctx.registerSettingsTab({ id: 'wallpaper', title: '壁纸', icon: 'image', render(container, signal) {
    const panel = node('section');
    panel.className = 'oa-wp-panel';
    container.append(panel);
    const tools = node('div');
    tools.className = 'oa-wp-row';
    const library = node('div');
    library.className = 'oa-wp-grid';
    const choose = path => path && save({ wallpaperEnabled: true, wallpaperPath: path });
    const refresh = async () => {
      const { items } = await ctx.host.apiFetch(url + '/library');
      if (signal.aborted) return;
      library.replaceChildren(...items.map(item => {
        const tile = button(item.name, () => choose(item.path));
        const preview = node(item.mediaKind === 'video' ? 'video' : 'img');
        preview.muted = true;
        preview.preload = 'metadata';
        preview.loading = 'lazy';
        preview.src = item.previewUrl;
        tile.title = item.path;
        tile.prepend(preview);
        return tile;
      }));
    };
    const enabled = button('', toggle);
    tools.append(enabled);
    if (capabilities.canPickLocalFile) tools.append(button('选择本地文件', async () => choose(await ctx.host.media.pickFile())));
    const file = node('input');
    file.type = 'file';
    file.accept = 'image/*,video/*';
    file.hidden = true;
    file.onchange = safe(async () => {
      if (!file.files.length) return;
      const uploaded = await ctx.host.media.upload(file.files[0]);
      file.value = '';
      await choose(uploaded.path);
      await refresh();
    });
    tools.append(file, button('上传图片或视频', () => file.click()));
    const folder = node('input');
    folder.placeholder = 'Steam 创意工坊或本地壁纸目录';
    folder.value = current.settings.wallpaperLibraryDir;
    const setFolder = async path => {
      await save({ wallpaperLibraryDir: path });
      folder.value = current.settings.wallpaperLibraryDir;
      await refresh();
    };
    const dirs = node('div');
    dirs.className = 'oa-wp-row';
    dirs.append(folder, button('设置目录', () => setFolder(folder.value)));
    if (capabilities.canPickLocalDirectory) dirs.append(button('选择目录', async () => {
      const dir = await ctx.host.media.pickDirectory();
      if (dir) await setFolder(dir);
    }));
    const controls = node('div');
    const updates = [];
    // Match the appearance API's validated ranges and precision.
    for (const [key, label, min, max, step] of [
      ['surfaceOpacity','界面不透明度',.35,1,.01], ['wallpaperBlur','模糊度',0,24,1], ['wallpaperDim','暗度',0,.85,.01]
    ]) {
      const row = node('label', label);
      const range = node('input'), value = node('output');
      Object.assign(range, { type: 'range', min, max, step });
      range.oninput = () => value.textContent = range.value;
      range.onchange = safe(() => save({ [key]: Number(range.value) }));
      updates.push(s => value.textContent = range.value = String(s[key]));
      row.append(range, value);
      controls.append(row);
    }
    const fit = button('', () => save({ wallpaperFit: current.settings.wallpaperFit === 'cover' ? 'contain' : 'cover' }));
    const mute = button('', () => save({ wallpaperMuted: !current.settings.wallpaperMuted }));
    tools.append(fit, mute);
    sync = () => {
      const s = current.settings;
      enabled.textContent = s.wallpaperEnabled ? '关闭壁纸' : '开启壁纸';
      fit.textContent = s.wallpaperFit === 'cover' ? '填充' : '适应';
      mute.textContent = s.wallpaperMuted ? '取消静音' : '静音';
      updates.forEach(fn => fn(s));
    };
    sync();
    const dev = node('div');
    dev.className = 'oa-wp-row';
    if (ctx.source === 'dev') {
      dev.append(button('退出开发态', () => ctx.host.apiFetch(ext + '/dev',
        { method: 'PUT', body: JSON.stringify({ devEnabled: false }) })),
        button('发布为正式版', async () => {
          const result = await ctx.host.apiFetch(ext + '/publish-dev', { method: 'POST' });
          toast('已发布 ' + result.version + '，请在扩展管理中确认信任');
        }));
    } else dev.append(button('自定义此扩展', async () => {
      const result = await ctx.host.apiFetch(ext + '/fork-dev', { method: 'POST' });
      toast('开发目录 ' + result.devDir);
    }));
    panel.append(tools, controls, dirs, dev, library);
    safe(refresh)();
    return () => { sync = undefined; panel.remove(); };
  } });
  ctx.onDispose(() => { if (media?.pause) media.pause(); background.replaceChildren(); });
  paint();
}
`;

const style = `
.oa-wp-layer,.oa-wp-layer>*{position:absolute;inset:0;width:100%;height:100%;pointer-events:none}
.oa-wp-layer{overflow:hidden;isolation:isolate}
.oa-wp-panel{display:grid;gap:18px;padding:16px;font-size:14px}
.oa-wp-row{display:flex;align-items:center;flex-wrap:wrap;gap:8px}
.oa-wp-row input:not([hidden]){flex:1;min-width:12em;background:transparent}
.oa-wp-panel button,.oa-wp-row input{border-radius:9px;border:1px solid color-mix(in srgb,currentColor 18%,transparent);padding:8px 12px}
.oa-wp-panel button{cursor:pointer;overflow-wrap:anywhere}
.oa-wp-panel button:hover{background:color-mix(in srgb,currentColor 8%,transparent)}
.oa-wp-row button:first-child{background:var(--oa-fg-primary,#18181b);color:var(--oa-bg-app,#ffffff);border-color:transparent}
.oa-wp-panel label{display:grid;grid-template-columns:8em 1fr 4em;gap:12px;padding:8px 0;font-variant-numeric:tabular-nums}
.oa-wp-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(145px,1fr));gap:12px}
.oa-wp-grid :is(img,video){width:100%;aspect-ratio:16/9;object-fit:cover;border-radius:6px;margin-bottom:6px}
`;

export const wallpaper = { manifest, files: {
  'plugin.json': JSON.stringify(manifest, null, 2), 'client/entry.mjs': entry, 'client/style.css': style,
} };
