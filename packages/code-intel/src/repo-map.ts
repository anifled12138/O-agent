import { promises as fs } from 'node:fs';
import { posix as path } from 'node:path';
import { filePath, readText } from './paths.js';
import { family, language, sourceFiles } from './sources.js';
import { scriptOutline, type Outline } from './outline.js';
import { goOutline, pythonOutline, rustOutline } from './structured.js';

function outline(rel:string, text:string) {
  switch (language(rel)) {
    case 'python': return pythonOutline(text);
    case 'rust': return rustOutline(text);
    case 'go': return goOutline(text);
    default: return scriptOutline(rel,text);
  }
}

const scriptExts = ['.ts','.tsx','.mts','.js','.jsx','.mjs'];
function scriptTarget(files:Map<string,Outline>, base:string) {
  const stem = base.replace(/\.(?:js|jsx|mjs)$/,'');
  const extensions = base.endsWith('.mjs') ? ['.mts','.mjs'] : scriptExts;
  return [base,...extensions.map(ext=>stem+ext),...scriptExts.map(ext=>base+'/index'+ext)]
    .find(file=>files.has(file));
}

function pythonTarget(files:Map<string,Outline>, dir:string, spec:string) {
  const dots = spec.match(/^\.+/)?.[0].length ?? 0;
  const module = spec.slice(dots).replaceAll('.','/');
  const roots = dots ? [path.join(dir,'../'.repeat(dots-1))] : ['', 'src', dir];
  for (const root of roots) {
    const base = path.join(root,module);
    for (const file of [base+'.py',path.join(base,'__init__.py')]) {
      if (files.has(file)) return file;
    }
  }
}

function rustTarget(files:Map<string,Outline>, rel:string, spec:string) {
  const parts = spec.split('::');
  const dir = path.dirname(rel);
  const root = rel.match(/^(.*?\bsrc)\//)?.[1] ?? '.';
  let base = root;
  if (parts[0] === 'crate') parts.shift();
  else if (parts[0] === 'self' || parts[0] === 'super') {
    base = /^(?:main|lib|mod)\.rs$/.test(path.basename(rel)) ? dir : rel.slice(0,-3);
    if (parts[0] === 'self') parts.shift();
    while (parts[0] === 'super') { base = path.dirname(base); parts.shift(); }
  }
  // The remaining tail may be an imported item rather than a module.
  let found:string|undefined;
  for (const part of parts) {
    base = path.join(base,part);
    for (const file of [base+'.rs',base+'/mod.rs']) {
      if (files.has(file)) found = file;
    }
  }
  return found;
}

function goPackages(files:Map<string,Outline>) {
  const groups = new Map<string,string[]>();
  for (const file of files.keys()) {
    if (!file.endsWith('.go') || file.endsWith('_test.go')) continue;
    const dir = path.dirname(file);
    const group = groups.get(dir) ?? [];
    group.push(file);
    groups.set(dir,group);
  }
  return [...groups].sort(([a],[b])=>b.length-a.length);
}

function targets(files:Map<string,Outline>, packages:ReturnType<typeof goPackages>, rel:string, imports:Set<string>) {
  const result = new Set<string>();
  const dir = path.dirname(rel);
  for (const spec of imports) {
    let target:string|undefined;
    switch (family(language(rel))) {
      case 'typescript':
        if (spec.startsWith('.')) target = scriptTarget(files,path.join(dir,spec));
        break;
      case 'python':
        target = pythonTarget(files,dir,spec);
        break;
      case 'rust':
        target = rustTarget(files,rel,spec);
        break;
      case 'go': {
        // Go imports address a package, not a file. Prefer the longest matching directory.
        const pkg = packages.find(([d])=>spec===d || spec.endsWith('/'+d));
        if (pkg) for (const file of pkg[1]) result.add(file);
        break;
      }
    }
    if (target) result.add(target);
  }
  result.delete(rel);
  return result;
}

export async function repoMap(root:string, read?:(rel:string)=>void) {
  const scan = await sourceFiles(root,200);
  const outlines = new Map<string,Outline>();
  let truncated = scan.truncated;
  for (const rel of scan.files) {
    const full = await filePath(root,rel);
    if ((await fs.stat(full)).size > 512_000) { truncated = true; continue; }
    read?.(rel);
    const extracted = outline(rel,await readText(root,rel));
    outlines.set(rel,extracted);
    truncated ||= extracted.truncated;
  }

  const incoming = new Map<string,string[]>();
  const packages = goPackages(outlines);
  for (const [rel,entry] of outlines) {
    for (const target of targets(outlines,packages,rel,entry.imports)) {
      const sources = incoming.get(target) ?? [];
      sources.push(rel);
      incoming.set(target,sources);
    }
  }
  const files = [...outlines].map(([relPath,{symbols}])=>{
    const sources = incoming.get(relPath) ?? [];
    // Direct fan-in dominates. Use the importers' own reach to break ties.
    const indirect = sources.reduce((sum,f)=>sum+(incoming.get(f)?.length ?? 0),0);
    const rank = sources.length + indirect/(1+indirect);
    return {relPath,symbols,referencedByCount:sources.length,rank};
  });
  files.sort((a,b)=>b.rank-a.rank || a.relPath.localeCompare(b.relPath));
  return {files,truncated};
}
