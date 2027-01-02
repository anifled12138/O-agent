import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  Film,
  FolderOpen,
  Image as ImageIcon,
  Moon,
  RefreshCw,
  Sun,
  Upload,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type {
  AppearanceLibraryItem,
  AppearanceSettings,
  AppearanceStateResponse,
} from '../../state/useAppearance';

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

export function AppearancePane({
  dark,
  onToggleDark,
  appearance,
  saving,
  onUpdateAppearance,
  onRefreshAppearance,
  onUploadWallpaper,
  onLoadLibrary,
  onToast,
}: {
  dark: boolean;
  onToggleDark: () => void;
  appearance: AppearanceStateResponse;
  saving: boolean;
  onUpdateAppearance: (patch: Partial<AppearanceSettings>) => Promise<AppearanceStateResponse>;
  onRefreshAppearance: () => Promise<void>;
  onUploadWallpaper: (file: File) => Promise<{ path: string; name: string }>;
  onLoadLibrary: () => Promise<{ items: AppearanceLibraryItem[]; libraryDir: string; uploadedDir: string }>;
  onToast: (msg: string, err?: boolean) => void;
}) {
  const { settings } = appearance;
  const [libraryItems, setLibraryItems] = useState<AppearanceLibraryItem[]>([]);
  const [loadingLib, setLoadingLib] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [pathDraft, setPathDraft] = useState(settings.wallpaperPath);
  const [libraryDirDraft, setLibraryDirDraft] = useState(settings.wallpaperLibraryDir);
  const [surfaceAlphaDraft, setSurfaceAlphaDraft] = useState(Math.round(settings.surfaceOpacity * 100));
  const [blurDraft, setBlurDraft] = useState(settings.wallpaperBlur);
  const [dimDraft, setDimDraft] = useState(Math.round(settings.wallpaperDim * 100));
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setPathDraft(settings.wallpaperPath);
    setLibraryDirDraft(settings.wallpaperLibraryDir);
    setSurfaceAlphaDraft(Math.round(settings.surfaceOpacity * 100));
    setBlurDraft(settings.wallpaperBlur);
    setDimDraft(Math.round(settings.wallpaperDim * 100));
  }, [
    settings.wallpaperPath,
    settings.wallpaperLibraryDir,
    settings.surfaceOpacity,
    settings.wallpaperBlur,
    settings.wallpaperDim,
  ]);

  const fetchLibrary = useCallback(async () => {
    setLoadingLib(true);
    try {
      const res = await onLoadLibrary();
      setLibraryItems(res.items);
    } catch (err) {
      onToast(err instanceof Error ? err.message : '读取素材目录失败', true);
    } finally {
      setLoadingLib(false);
    }
  }, [onLoadLibrary, onToast]);

  useEffect(() => {
    void fetchLibrary();
  }, [fetchLibrary, settings.wallpaperLibraryDir]);

  async function savePatch(patch: Partial<AppearanceSettings>, successMsg?: string) {
    try {
      await onUpdateAppearance(patch);
      if (successMsg) onToast(successMsg);
    } catch (err) {
      onToast(err instanceof Error ? err.message : '保存外观设置失败', true);
    }
  }

  async function handlePickLocalFile() {
    if (window.oDesktop?.isDesktop && window.oDesktop.pickFile) {
      const picked = await window.oDesktop.pickFile({
        title: '选择图片或视频壁纸',
        filters: [
          {
            name: '图片与视频',
            extensions: ['mp4', 'webm', 'mov', 'm4v', 'jpg', 'jpeg', 'png', 'webp', 'gif', 'avif'],
          },
        ],
      });
      if (!picked) return;
      await savePatch({ wallpaperPath: picked, wallpaperEnabled: true }, '已应用本地壁纸（零拷贝引用）');
      return;
    }
    fileInputRef.current?.click();
  }

  async function handlePickLibraryDir() {
    if (window.oDesktop?.isDesktop) {
      const picked = await window.oDesktop.pickDirectory();
      if (!picked) return;
      setLibraryDirDraft(picked);
      await savePatch({ wallpaperLibraryDir: picked }, '已绑定本地壁纸素材目录');
      await fetchLibrary();
    }
  }

  async function handleUploadFile(file: File) {
    setUploading(true);
    try {
      const uploaded = await onUploadWallpaper(file);
      await savePatch(
        { wallpaperPath: uploaded.path, wallpaperEnabled: true },
        `已上传并应用壁纸：${uploaded.name}`,
      );
      await fetchLibrary();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '上传壁纸失败', true);
    } finally {
      setUploading(false);
    }
  }

  const isDesktop = Boolean(window.oDesktop?.isDesktop);

  return (
    <div className="space-y-5">
      {/* Theme Mode */}
      <section className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white/95 dark:bg-[#16161a]/95 p-5 space-y-3">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">主题模式</h2>
            <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
              切换浅色与深色工作台配色，消息气泡与终端输出自动保持统一柔和色调
            </p>
          </div>
          <div className="inline-flex items-center gap-1 p-1 rounded-xl bg-zinc-100 dark:bg-zinc-900 border border-zinc-200/80 dark:border-zinc-800 text-xs">
            <button
              type="button"
              onClick={() => dark && onToggleDark()}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg font-medium transition ${
                !dark
                  ? 'bg-white text-zinc-900 shadow-2xs'
                  : 'text-zinc-500 hover:text-zinc-200'
              }`}
            >
              <Sun className="w-3.5 h-3.5" />
              浅色
            </button>
            <button
              type="button"
              onClick={() => !dark && onToggleDark()}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg font-medium transition ${
                dark
                  ? 'bg-zinc-800 text-zinc-100 shadow-2xs'
                  : 'text-zinc-500 hover:text-zinc-800'
              }`}
            >
              <Moon className="w-3.5 h-3.5" />
              深色
            </button>
          </div>
        </div>
      </section>

      {/* Native Upgrade-Proof Chat Window Wallpaper */}
      <section className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white/95 dark:bg-[#16161a]/95 p-5 space-y-5">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">对话背景壁纸</h2>
            <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
              原生支持 MP4/WebM 动态视频与高清图片背景，配置保存在数据目录中，应用升级永不丢失
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={settings.wallpaperEnabled}
            disabled={saving}
            onClick={() => void savePatch({ wallpaperEnabled: !settings.wallpaperEnabled })}
            className={`inline-flex items-center p-[3px] w-10 h-5.5 rounded-full transition-colors relative shrink-0 ${
              settings.wallpaperEnabled ? 'bg-zinc-900 dark:bg-zinc-100' : 'bg-zinc-300 dark:bg-zinc-700'
            }`}
          >
            <span
              className={`block w-4 h-4 rounded-full bg-white dark:bg-zinc-900 transition-transform ${
                settings.wallpaperEnabled ? 'translate-x-[18px]' : 'translate-x-0'
              }`}
            />
          </button>
        </div>

        {/* File Picker & Path Input */}
        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*,video/mp4,video/webm,video/quicktime"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void handleUploadFile(file);
                e.target.value = '';
              }}
            />
            <button
              type="button"
              disabled={saving || uploading}
              onClick={() => void handlePickLocalFile()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium hover:opacity-90 disabled:opacity-40 transition"
            >
              <ImageIcon className="w-3.5 h-3.5" />
              {isDesktop ? '选择本地图片 / 视频' : '上传图片 / 视频'}
            </button>
            {isDesktop && (
              <button
                type="button"
                disabled={saving || uploading}
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 text-xs text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition"
              >
                <Upload className="w-3.5 h-3.5" />
                {uploading ? '上传中...' : '复制到数据目录'}
              </button>
            )}
            {settings.wallpaperPath && (
              <button
                type="button"
                disabled={saving}
                onClick={() => void savePatch({ wallpaperEnabled: false, wallpaperPath: '' }, '已清除背景壁纸')}
                className="px-2.5 py-1.5 rounded-xl text-xs text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition"
              >
                清除
              </button>
            )}
          </div>

          <div className="flex items-center gap-2">
            <input
              type="text"
              value={pathDraft}
              onChange={(e) => setPathDraft(e.target.value)}
              placeholder="输入本地图片或视频绝对路径（如 D:\O-AgentWallpaper\materials\xxx.mp4）"
              className="flex-1 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 px-3 py-1.5 text-xs font-mono text-zinc-800 dark:text-zinc-200 focus:outline-none focus:border-zinc-400"
            />
            <button
              type="button"
              disabled={saving || pathDraft.trim() === settings.wallpaperPath}
              onClick={() =>
                void savePatch(
                  { wallpaperPath: pathDraft.trim(), wallpaperEnabled: Boolean(pathDraft.trim()) },
                  '已更新壁纸路径',
                )
              }
              className="px-3 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 text-xs font-medium text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40 transition"
            >
              应用
            </button>
          </div>
          {settings.wallpaperPath && !appearance.fileExists && (
            <p className="text-[11px] text-amber-600 dark:text-amber-400">
              未找到该路径对应的本地文件，请确认文件存在或重新选择。
            </p>
          )}
        </div>

        {/* Sliders & Fit Controls */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 pt-2 border-t border-zinc-100 dark:border-zinc-800/80">
          <label className="space-y-1.5 text-xs">
            <div className="flex items-center justify-between">
              <span className="text-zinc-600 dark:text-zinc-300">界面不透明度</span>
              <span className="font-mono tabular-nums text-zinc-500">{surfaceAlphaDraft}%</span>
            </div>
            <input
              type="range"
              min={35}
              max={100}
              step={1}
              value={surfaceAlphaDraft}
              onChange={(e) => setSurfaceAlphaDraft(Number(e.target.value))}
              onPointerUp={() => void savePatch({ surfaceOpacity: surfaceAlphaDraft / 100 })}
              onKeyUp={() => void savePatch({ surfaceOpacity: surfaceAlphaDraft / 100 })}
              className="w-full accent-zinc-900 dark:accent-zinc-100 cursor-pointer"
            />
          </label>

          <label className="space-y-1.5 text-xs">
            <div className="flex items-center justify-between">
              <span className="text-zinc-600 dark:text-zinc-300">背景模糊</span>
              <span className="font-mono tabular-nums text-zinc-500">{blurDraft}px</span>
            </div>
            <input
              type="range"
              min={0}
              max={24}
              step={1}
              value={blurDraft}
              onChange={(e) => setBlurDraft(Number(e.target.value))}
              onPointerUp={() => void savePatch({ wallpaperBlur: blurDraft })}
              onKeyUp={() => void savePatch({ wallpaperBlur: blurDraft })}
              className="w-full accent-zinc-900 dark:accent-zinc-100 cursor-pointer"
            />
          </label>

          <label className="space-y-1.5 text-xs">
            <div className="flex items-center justify-between">
              <span className="text-zinc-600 dark:text-zinc-300">护眼柔化层</span>
              <span className="font-mono tabular-nums text-zinc-500">{dimDraft}%</span>
            </div>
            <input
              type="range"
              min={0}
              max={85}
              step={1}
              value={dimDraft}
              onChange={(e) => setDimDraft(Number(e.target.value))}
              onPointerUp={() => void savePatch({ wallpaperDim: dimDraft / 100 })}
              onKeyUp={() => void savePatch({ wallpaperDim: dimDraft / 100 })}
              className="w-full accent-zinc-900 dark:accent-zinc-100 cursor-pointer"
            />
          </label>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
          <div className="inline-flex items-center gap-1.5 text-xs">
            <span className="text-zinc-500">画面适配</span>
            {(['cover', 'contain'] as const).map((fit) => (
              <button
                key={fit}
                type="button"
                onClick={() => void savePatch({ wallpaperFit: fit })}
                className={`px-2.5 py-1 rounded-lg border transition ${
                  settings.wallpaperFit === fit
                    ? 'bg-zinc-900 text-white border-zinc-900 dark:bg-zinc-100 dark:text-zinc-900 dark:border-zinc-100'
                    : 'border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800'
                }`}
              >
                {fit === 'cover' ? '铺满裁剪' : '完整显示'}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => void savePatch({ wallpaperMuted: !settings.wallpaperMuted })}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 text-xs text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition"
          >
            {settings.wallpaperMuted ? <VolumeX className="w-3.5 h-3.5" /> : <Volume2 className="w-3.5 h-3.5" />}
            {settings.wallpaperMuted ? '视频静音' : '开启声音'}
          </button>
        </div>

        {/* Local Wallpaper Library Folder (Zero-Copy Switching) */}
        <div className="space-y-3 pt-4 border-t border-zinc-100 dark:border-zinc-800/80">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-xs font-semibold text-zinc-800 dark:text-zinc-200">本地素材库（零拷贝直连）</div>
              <div className="text-[11px] text-zinc-500 dark:text-zinc-400">
                可直接指向 Steam 壁纸目录或自建素材文件夹（如 D:\O-AgentWallpaper\materials），点选即切
              </div>
            </div>
            <button
              type="button"
              disabled={loadingLib}
              onClick={() => void fetchLibrary()}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 text-xs text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition"
            >
              <RefreshCw className={`w-3 h-3 ${loadingLib ? 'animate-spin' : ''}`} />
              刷新列表
            </button>
          </div>

          <div className="flex items-center gap-2">
            {isDesktop && (
              <button
                type="button"
                onClick={() => void handlePickLibraryDir()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 text-xs text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition shrink-0"
              >
                <FolderOpen className="w-3.5 h-3.5" />
                选择目录
              </button>
            )}
            <input
              type="text"
              value={libraryDirDraft}
              onChange={(e) => setLibraryDirDraft(e.target.value)}
              placeholder="输入素材文件夹路径，如 D:\O-AgentWallpaper\materials"
              className="flex-1 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 px-3 py-1.5 text-xs font-mono text-zinc-800 dark:text-zinc-200 focus:outline-none focus:border-zinc-400"
            />
            <button
              type="button"
              disabled={saving || libraryDirDraft.trim() === settings.wallpaperLibraryDir}
              onClick={() => void savePatch({ wallpaperLibraryDir: libraryDirDraft.trim() }, '已绑定素材目录')}
              className="px-3 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 text-xs font-medium text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40 transition"
            >
              保存目录
            </button>
          </div>

          {libraryItems.length > 0 ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2 max-h-64 overflow-y-auto pr-1">
              {libraryItems.map((item) => {
                const active =
                  settings.wallpaperEnabled &&
                  settings.wallpaperPath.toLowerCase() === item.path.toLowerCase();
                return (
                  <button
                    key={item.path}
                    type="button"
                    onClick={() =>
                      void savePatch(
                        { wallpaperPath: item.path, wallpaperEnabled: true },
                        `已切换壁纸：${item.projectTitle || item.name}`,
                      )
                    }
                    className={`flex items-center gap-2.5 p-2 rounded-xl border text-left transition ${
                      active
                        ? 'border-zinc-900 dark:border-zinc-100 bg-zinc-100 dark:bg-zinc-800'
                        : 'border-zinc-200/80 dark:border-zinc-800 hover:bg-zinc-50 dark:hover:bg-zinc-800/60'
                    }`}
                  >
                    <div className="w-10 h-10 rounded-lg bg-zinc-100 dark:bg-zinc-900 overflow-hidden shrink-0 flex items-center justify-center border border-zinc-200/70 dark:border-zinc-800">
                      {item.mediaKind === 'image' ? (
                        <img src={item.previewUrl} alt="" className="w-full h-full object-cover" loading="lazy" />
                      ) : (
                        <Film className="w-4 h-4 text-zinc-500" />
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-medium text-zinc-800 dark:text-zinc-200 truncate">
                        {item.projectTitle || item.name}
                      </div>
                      <div className="text-[10px] text-zinc-400 font-mono flex items-center gap-1.5 mt-0.5">
                        <span>{item.mediaKind === 'video' ? '视频' : '图片'}</span>
                        <span>{formatSize(item.size)}</span>
                      </div>
                    </div>
                    {active && <Check className="w-4 h-4 text-zinc-900 dark:text-zinc-100 shrink-0" />}
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="text-xs text-zinc-400 py-3 text-center rounded-xl border border-dashed border-zinc-200 dark:border-zinc-800">
              暂未发现本地素材，可选择上方文件或绑定素材目录
            </div>
          )}
        </div>
      </section>

      {/* Persistent User Theme CSS Extension Directory */}
      <section className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white/95 dark:bg-[#16161a]/95 p-5 space-y-2.5">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">自定义样式扩展目录</h2>
            <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
              将自定义 CSS 放入此目录后应用会自动按名称加载，升级或重装时不会被覆盖
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() =>
                void onRefreshAppearance().then(() => onToast('已重新加载自定义样式'))
              }
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 text-xs text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              重载样式
            </button>
            {isDesktop && appearance.themesDir && (
              <button
                type="button"
                onClick={() => void window.oDesktop?.openPath(appearance.themesDir)}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 text-xs text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition"
              >
                <FolderOpen className="w-3.5 h-3.5" />
                打开目录
              </button>
            )}
          </div>
        </div>
        <div className="rounded-xl bg-zinc-50 dark:bg-zinc-900 border border-zinc-200/80 dark:border-zinc-800 px-3 py-2 font-mono text-[11px] text-zinc-600 dark:text-zinc-300 break-all">
          {appearance.themesDir || 'data/themes'}
        </div>
        <div className="text-[11px] text-zinc-400">
          {appearance.customCssFiles.length > 0
            ? `已加载 ${appearance.customCssFiles.length} 个样式文件：${appearance.customCssFiles.map((f) => f.name).join(', ')}`
            : '当前目录尚无 .css 文件'}
        </div>
      </section>
    </div>
  );
}
