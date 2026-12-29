import type { TrackPluginRegistrar } from './types.js';
import { registerTrack2CodeGitPlugins } from './track2-code-git.js';
import { registerTrack3AgentPlugins } from './track3-agents.js';
import { registerTrack5MemoryPlugins } from './track5-memory.js';
import { registerTrack6A2APlugins } from './track6-a2a.js';
import { registerTrack8UiPlugins } from './track8-ui-plugins.js';
import { registerTrack9PluginLifecycle } from './track9-plugin-lifecycle.js';
import { registerTrack10OpsPlugins } from './track10-ops.js';

export const TRACK_PLUGIN_REGISTRARS: readonly TrackPluginRegistrar[] = [
  registerTrack2CodeGitPlugins,
  registerTrack3AgentPlugins,
  registerTrack5MemoryPlugins,
  registerTrack6A2APlugins,
  registerTrack8UiPlugins,
  registerTrack9PluginLifecycle,
  registerTrack10OpsPlugins,
];

export type { TrackPluginExtensionContext, TrackPluginRegistrar } from './types.js';
