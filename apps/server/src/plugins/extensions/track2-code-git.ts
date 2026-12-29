import type { TrackPluginExtensionContext } from './types.js';

/**
 * Reserved Track 2 plugin extension slot (`feat/t2-code-intel-git`).
 * Register `core:git`, `core:lsp`, and `core:patch` specs here without touching `plugin-center.ts`.
 */
export function registerTrack2CodeGitPlugins(_ctx: TrackPluginExtensionContext): void {
  // Owned exclusively by Track 2.
}
