import { Outline } from './outline.js';

// Mask comments and literals without moving line numbers. Keep Go import
// paths separately so punctuation inside strings cannot change scope.
function mask(text:string, pattern:RegExp, strings?:string[]) {
  return text.replace(pattern,token=>{
    if (strings && (token[0] === '"' || token[0] === '`') && !token.includes('\n')) {
      return '"'+(strings.push(token.slice(1,-1))-1)+'"';
    }
    return token.replace(/[^\n]/g,' ');
  });
}

export function pythonOutline(text:string) {
  const out = new Outline();
  const code = mask(text,/"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|#[^\n]*/g);
  const scopes:{indent:number; name:string}[] = [];
  let depth = 0, line = 0, header = '';
  for (const [i,raw] of code.split('\n').entries()) {
    if (!raw.trim()) continue;
    if (!header) line = i+1;
    header += raw.replace(/\\\s*$/,'') + ' ';
    for (const ch of raw) {
      if ('([{'.includes(ch)) depth++;
      if (')]}'.includes(ch)) depth--;
    }
    if (depth > 0 || /\\\s*$/.test(raw)) continue;
    const indent = header.search(/\S/);
    const stmt = header.trim();
    header = '';
    while (scopes.length && scopes.at(-1)!.indent >= indent) scopes.pop();
    const decl = /^(?:async\s+)?(def|class)\s+([\p{L}_][\p{L}\p{N}_]*)/u.exec(stmt);
    if (decl) {
      const [,kind,name] = decl;
      let nesting = 0, end = -1;
      for (let j = decl[0].length; j < stmt.length; j++) {
        if ('([{'.includes(stmt[j])) nesting++;
        if (')]}'.includes(stmt[j])) nesting--;
        if (stmt[j] === ':' && nesting === 0) { end = j; break; }
      }
      out.add(kind,name,line,end < 0 ? stmt : stmt.slice(0,end),scopes.at(-1)?.name);
      scopes.push({indent,name});
      continue;
    }
    const from = /^from\s+([\w.]+)\s+import\s+(.+)/.exec(stmt);
    if (from) out.imports.add(from[1]);
    const names = from?.[2] ?? /^import\s+(.+)/.exec(stmt)?.[1];
    for (const item of names?.replace(/[()]/g,'').split(',') ?? []) {
      const name = item.trim().split(/\s/)[0];
      if (name) out.imports.add(from ? from[1] + (from[1].endsWith('.') ? '' : '.') + name : name);
    }
  }
  return out;
}

// Split on structural boundaries, keeping parenthesized lists intact.
// A stack distinguishes declarations inside impl/trait bodies from function locals.
function *headers(code:string, rust:boolean) {
  let line = 1, start = 1, header = '', depth = 0;
  for (const ch of code) {
    if (ch === '(' || ch === '[') depth++;
    if (ch === ')' || ch === ']') depth--;
    if (!header && !ch.trim()) {
      if (ch === '\n') line++;
      continue;
    }
    if (!header) start = line;
    const boundary = ch === ';' || (!rust && ch === '\n') || ch === '{' || ch === '}';
    const groupedUse = rust && (ch === '{' || ch === '}') && /^(?:pub(?:\s*\([^)]*\))?\s+)?use\s/.test(header);
    if (depth === 0 && boundary && !groupedUse) {
      yield {stmt:header.trim(),line:start,delimiter:ch};
      header = '';
    } else header += ch === '\n' ? ' ' : ch;
    if (ch === '\n') line++;
  }
  if (header.trim()) yield {stmt:header.trim(),line:start,delimiter:''};
}

export function goOutline(text:string) {
  const out = new Outline();
  const strings:string[] = [];
  const code = mask(text,/\/\/[^\n]*|\/\*[\s\S]*?\*\/|`[^`]*`|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g,strings);
  let depth = 0;
  for (const {stmt,line,delimiter} of headers(code,false)) {
    if (depth === 0) {
      if (/^import\b/.test(stmt)) {
        for (const match of stmt.matchAll(/"(\d+)"/g)) out.imports.add(strings[Number(match[1])]);
      }
      const type = /^type\s+(\w+)(?:\s*\[[^\]]+\])?\s+(struct|interface)\b/.exec(stmt);
      if (type) out.add(type[2],type[1],line,stmt);
      const func = /^func\b\s*(?:\(([^)]*)\)\s*)?(\w+)/.exec(stmt);
      if (func) {
        const receiver = func[1]?.split('[')[0].trim().split(/[\s*]+/).at(-1);
        out.add('func',func[2],line,stmt,receiver);
      }
    }
    if (delimiter === '{') depth++;
    if (delimiter === '}') depth--;
  }
  return out;
}

function rustUses(out:Outline, spec:string) {
  const prefixes:string[] = [];
  let item = '';
  for (const token of spec.replace(/\s+as\s+\w+/g,'').split(/([{},])/)) {
    if (token === '{') { prefixes.push(item); item = ''; }
    else if (token === ',' || token === '}') {
      if (item) out.imports.add(prefixes.join('') + item);
      if (token === '}') prefixes.pop();
      item = '';
    } else item += token.replace(/\s/g,'');
  }
  if (item) out.imports.add(item);
}

export function rustOutline(text:string) {
  const out = new Outline();
  // Match one character or escape so adjacent lifetimes stay in the header.
  const code = mask(text,/\/\/[^\n]*|\/\*[\s\S]*?\*\/|r(#*)"[\s\S]*?"\1|"(?:\\.|[^"\\])*"|b?'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|.)|[^'\\\n])'|#!?\[[^\]]*\]/gu);
  const scopes:(string|undefined)[] = [];
  for (const {stmt,line,delimiter} of headers(code,true)) {
    let container:string|undefined;
    const parent = scopes.at(-1);
    if (!scopes.length || parent) {
      const body = stmt.replace(/^pub(?:\s*\([^)]*\))?\s+/,'');
      if (body.startsWith('use ')) rustUses(out,body.slice(4));
      const decl = /^(?:(?:async|unsafe|const|extern)\s+)*(struct|enum|trait|fn|mod)\s+(\w+)/.exec(body);
      if (decl) {
        const [,kind,name] = decl;
        if (kind === 'mod') out.imports.add('self::'+name);
        else out.add(kind,name,line,stmt,parent);
        if (kind === 'trait' || kind === 'mod') container = name;
      }
      const impl = /^impl(?:\s*<[^>]+>)?\s+(.+)/.exec(body);
      if (impl) {
        const target = impl[1].split(/\s+where\s+/)[0].split(/\s+for\s+/).at(-1)!;
        container = /^[\w:]+/.exec(target)?.[0].split('::').at(-1);
        if (container) out.add('impl',container,line,stmt,parent);
      }
    }
    if (delimiter === '{') scopes.push(container);
    if (delimiter === '}') scopes.pop();
  }
  return out;
}
