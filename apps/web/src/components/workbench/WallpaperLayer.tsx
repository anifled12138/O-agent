import { memo } from 'react';
import type { AppearanceStateResponse } from '../../state/useAppearance';

export const WallpaperLayer = memo(function WallpaperLayer({
  appearance,
  dark,
}: {
  appearance: AppearanceStateResponse;
  dark: boolean;
}) {
  const { settings, mediaKind, mediaUrl } = appearance;
  if (!settings.wallpaperEnabled || !mediaUrl || mediaKind === 'none') return null;

  const fitClass = settings.wallpaperFit === 'contain' ? 'object-contain' : 'object-cover';
  const blurStyle = settings.wallpaperBlur > 0 ? `blur(${settings.wallpaperBlur}px)` : undefined;
  const scaleClass = settings.wallpaperBlur > 0 ? 'scale-[1.03]' : '';

  return (
    <div
      aria-hidden="true"
      data-testid="workbench-wallpaper-layer"
      className="fixed inset-0 z-0 pointer-events-none overflow-hidden select-none bg-zinc-950"
    >
      {mediaKind === 'video' ? (
        <video
          key={mediaUrl}
          src={mediaUrl}
          autoPlay
          loop
          muted={settings.wallpaperMuted}
          playsInline
          preload="metadata"
          style={blurStyle ? { filter: blurStyle } : undefined}
          className={`w-full h-full ${fitClass} ${scaleClass}`}
        />
      ) : (
        <img
          key={mediaUrl}
          src={mediaUrl}
          alt=""
          style={blurStyle ? { filter: blurStyle } : undefined}
          className={`w-full h-full ${fitClass} ${scaleClass}`}
        />
      )}
      {settings.wallpaperDim > 0 && (
        <div
          className="absolute inset-0 transition-opacity duration-200"
          style={{
            backgroundColor: dark ? `rgba(10, 10, 14, ${settings.wallpaperDim})` : `rgba(255, 255, 255, ${settings.wallpaperDim})`,
          }}
        />
      )}
    </div>
  );
});
