import { promises as fs } from 'node:fs';
import path from 'node:path';
import { safeResolveReal } from '@harness/kernel';

export interface DiscoveredSkill {
  name: string;
  description: string;
  relPath: string;
  scope: 'workspace' | 'global';
}

export interface WorkspaceProjectContext {
  rulesFile?: string;
  rulesContent?: string;
  rulesTruncated: boolean;
  rulesPath?: string;
  rulesBytes: number;
  skills: DiscoveredSkill[];
}

const RULE_CANDIDATES = ['AGENTS.md', '.oagent/rules.md', 'CLAUDE.md'];

function parseSkillFrontmatter(raw: string, fallbackName: string): { name: string; description: string } {
  const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fm) {
    const firstLine = raw
      .split(/\r?\n/)
      .map((l) => l.replace(/^#+\s*/, '').trim())
      .find(Boolean);
    return { name: fallbackName, description: (firstLine ?? fallbackName).slice(0, 140) };
  }
  const block = fm[1];
  const nameMatch = block.match(/^name:\s*(.+)$/m);
  const descMatch = block.match(/^description:\s*(.+)$/m);
  return {
    name: (nameMatch?.[1] ?? fallbackName).replace(/^['"]|['"]$/g, '').trim(),
    description: (descMatch?.[1] ?? fallbackName).replace(/^['"]|['"]$/g, '').trim().slice(0, 180),
  };
}

async function scanSkillsDir(
  skillsRoot: string,
  baseDir: string,
  scope: 'workspace' | 'global',
): Promise<DiscoveredSkill[]> {
  const found: DiscoveredSkill[] = [];
  const entries = await fs.readdir(skillsRoot, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const skillMd = path.join(skillsRoot, e.name, 'SKILL.md');
    const content = await fs.readFile(skillMd, 'utf8').catch(() => null);
    if (!content) continue;
    const meta = parseSkillFrontmatter(content, e.name);
    found.push({
      name: meta.name,
      description: meta.description,
      relPath:
        scope === 'workspace'
          ? path.relative(baseDir, skillMd).split(path.sep).join('/')
          : skillMd,
      scope,
    });
  }
  return found;
}

/**
 * Discovers project-level instruction files (AGENTS.md / .oagent/rules.md / CLAUDE.md)
 * and lazy-loaded Skills (.oagent/skills/STAR/SKILL.md + global dataDir/skills/STAR/SKILL.md).
 */
export async function loadWorkspaceProjectContext(
  workspaceDir: string,
  globalDataDir?: string,
  options: { contextWindow?: number } = {},
): Promise<WorkspaceProjectContext> {
  let rulesFile: string | undefined;
  let rulesContent: string | undefined;
  let rulesBytes = 0;
  let rulesTruncated = false;
  const window = options.contextWindow || 128_000;
  const quota = Math.max(8_000, Math.min(200_000, Math.floor(window * 0.45)));

  for (const candidate of RULE_CANDIDATES) {
    const full = await safeResolveReal(workspaceDir, candidate);
    const content = await fs.readFile(full, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (content && content.trim()) {
      rulesFile = candidate;
      rulesBytes = Buffer.byteLength(content);
      rulesTruncated = content.length > quota;
      const hint = '\n[规则文件过长，已转为文件指针：完整路径 ' + candidate + '（共 ' + rulesBytes + ' 字节），请使用 read_file 分段读取全文]';
      rulesContent = rulesTruncated ? content.slice(0, quota - hint.length) + hint : content;
      break;
    }
  }

  const wsSkills = await scanSkillsDir(path.join(workspaceDir, '.oagent', 'skills'), workspaceDir, 'workspace');
  const globalSkills =
    globalDataDir && globalDataDir !== ':memory:'
      ? await scanSkillsDir(path.join(globalDataDir, 'skills'), globalDataDir, 'global')
      : [];

  const seen = new Set<string>();
  const skills: DiscoveredSkill[] = [];
  for (const sk of [...wsSkills, ...globalSkills]) {
    if (seen.has(sk.name)) continue;
    seen.add(sk.name);
    skills.push(sk);
  }

  return { rulesFile, rulesContent, rulesTruncated, rulesPath: rulesFile, rulesBytes, skills };
}

export function formatProjectContextForPrompt(ctx: WorkspaceProjectContext): string {
  const parts: string[] = [];
  if (ctx.rulesContent && ctx.rulesFile) {
    parts.push(`## 当前项目规范（自动加载自 ${ctx.rulesFile}）\n${ctx.rulesContent}`);
  }
  if (ctx.skills.length > 0) {
    const lines = ctx.skills.map(
      (s) => `- **${s.name}**（${s.relPath}）：${s.description}`,
    );
    parts.push(
      `## 可用项目技能（按需用 read_file 读取对应 SKILL.md 后执行）\n${lines.join('\n')}`,
    );
  }
  return parts.length > 0 ? `\n\n${parts.join('\n\n')}` : '';
}
