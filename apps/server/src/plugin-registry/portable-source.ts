import type { PluginBundleManifest } from '../plugin-bundle-types.js';
import type { Files } from '../plugin-bundle-archive.js';
import { wallpaper } from '../plugins/builtin-wallpaper-extension.js';

/** Editable files and sandbox tool declarations, never native factories or renderer trust. */
export interface PortablePluginSource {
  files: Files;
  tools?: PluginBundleManifest['tools'];
}

export const builtinPortableSources: ReadonlyMap<string, PortablePluginSource> = new Map([
  [wallpaper.manifest.id, { files: wallpaper.files }],
]);
