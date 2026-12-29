import type { TrackPluginRegistrar } from './types.js';
import { registerTrack2CodeGitPlugins } from './track2-code-git.js';
import { registerTrack3AgentPlugins } from './track3-agents.js';
import { registerTrack5MemoryPlugins } from './track5-memory.js';
import { registerTrack6A2APlugins } from './track6-a2a.js';

export const TRACK_PLUGIN_REGISTRARS: readonly TrackPluginRegistrar[] = [
  registerTrack2CodeGitPlugins,
  registerTrack3AgentPlugins,
  registerTrack5MemoryPlugins,
  registerTrack6A2APlugins,
];

export type { TrackPluginExtensionContext, TrackPluginRegistrar } from './types.js';
