import {
  Activity,
  BarChart3,
  Bell,
  Blocks,
  Cpu,
  Database,
  FileCode2,
  Gauge,
  Globe,
  Layers,
  Puzzle,
  ShieldCheck,
  Sparkles,
  Table2,
  Terminal,
  type LucideIcon,
} from 'lucide-react';

const ICON_MAP: Record<string, LucideIcon> = {
  Activity,
  BarChart3,
  Bell,
  Blocks,
  Cpu,
  Database,
  FileCode2,
  Gauge,
  Globe,
  Layers,
  Puzzle,
  ShieldCheck,
  Sparkles,
  Table2,
  Terminal,
};

export function resolvePluginIcon(name?: string): LucideIcon {
  if (!name) return Puzzle;
  return ICON_MAP[name] ?? Puzzle;
}
