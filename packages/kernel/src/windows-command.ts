// Both callers launch a hidden child with redirected handles. Keep the encoding
// changes in that shell and use -Command to retain plain-text PowerShell stderr.
export function buildWindowsShellCommand(command: string) {
  return {
    file: 'powershell.exe',
    args: ['-NoProfile', '-NonInteractive', '-Command',
      '[Console]::InputEncoding = [Console]::OutputEncoding = $OutputEncoding = [System.Text.UTF8Encoding]::new($false); ' +
      // PS 5.1 otherwise reads BOM-less sources using the system ANSI code page.
      // Explicit -Encoding (including Byte and Default) still takes precedence.
      "$PSDefaultParameterValues['Get-Content:Encoding']='UTF8'; " + command],
  };
}

export function normalizeExitCode(code: number | null, platform = process.platform): number | null {
  // Win32 reports a DWORD. Only reinterpret values in its unsigned high half.
  return platform === 'win32' && code !== null && Number.isInteger(code) &&
    code >= 0x80000000 && code <= 0xffffffff ? code | 0 : code;
}

const replacements = new Map([
  ['grep', 'Select-String'],
  ['head', 'Select-Object -First'],
  ['tail', 'Select-Object -Last'],
  ['sed', 'ForEach-Object 配合 -replace'],
  ['awk', 'ForEach-Object 配合 -split'],
  ['which', 'Get-Command'],
  ['touch', 'New-Item -ItemType File'],
  ['wc', 'Measure-Object -Line -Word -Character'],
  ['export', "$env:NAME = 'VALUE'"],
]);

const aliasHints = [
  { alias: 'mkdir', flags: ['p'], source: /^(?:mkdir|New-Item|NewItemCommand)$/i,
    hint: 'PowerShell 请用 New-Item -ItemType Directory -Force 代替 mkdir -p' },
  { alias: 'ls', flags: ['la', 'al', 'l', 'a'], source: /^(?:Get-ChildItem|GetChildItemCommand)$/i,
    hint: 'PowerShell 请用 Get-ChildItem -Force 代替 ls -la/-a' },
  { alias: 'cp', flags: ['r', 'rf'], source: /^(?:Copy-Item|CopyItemCommand)$/i,
    hint: 'PowerShell 请用 Copy-Item -Recurse -Force 代替 cp -rf' },
  { alias: 'cat', flags: ['n'], source: /^(?:Get-Content|GetContentCommand)$/i,
    hint: 'PowerShell 请用 Get-Content 代替 cat -n' },
];

/** Match shell diagnostics, never infer a failure from command syntax alone. */
export function commandRecoveryHint(command: string, diagnostic: string, platform = process.platform) {
  const windows = platform === 'win32';
  const removeRecursive = windows && /(?:^|[;|\n])\s*rm\s+-rf\b/i.test(command);
  const removeHint = 'PowerShell 请用 Remove-Item -Recurse -Force 代替 rm -rf';
  if (windows) {
    const token = /(?:token|标记)\s*['"“‘](&&|\|\|)['"”’].*(?:not a valid statement separator|不是有效的语句分隔符)/i.exec(diagnostic);
    if ((token && command.includes(token[1])) ||
        (/&&|\|\|/.test(command) && /FullyQualifiedErrorId\s*:\s*InvalidEndOfLine\b/i.test(diagnostic)))
      return 'PowerShell 5.1 不支持 &&/||，请改用 ; 并检查 $LASTEXITCODE';

    if (removeRecursive &&
        /NamedParameterNotFound,Microsoft\.PowerShell\.Commands\.RemoveItemCommand|Remove-Item\s*:.*(?:parameter|参数).*['"“‘]rf['"”’]/i.test(diagnostic))
      return removeHint;

    // Prefer the rejected parameter when available. The error ID alone only identifies the cmdlet.
    const rejected = /(?:^\s*([\w-]+)\s*:\s*)?(?:A parameter cannot be found that matches parameter name|找不到与参数名称?)\s*['"“‘]([\w-]+)['"”’]/im.exec(diagnostic);
    const source = /\bNamedParameterNotFound,(?:Microsoft\.PowerShell\.Commands\.)?([\w-]+)\b/i.exec(diagnostic)?.[1]
      ?? rejected?.[1];
    if (source) {
      for (const [, alias, flag] of command.toLowerCase().matchAll(/(?:^|[;|\n])\s*(\w+)\s+-(\w+)(?=\s|[;|]|$)/g)) {
        if (rejected && rejected[2].toLowerCase() !== flag) continue;
        const rule = aliasHints.find(item => item.alias === alias && item.flags.includes(flag) && item.source.test(source));
        if (rule) return rule.hint;
      }
    }
  }
  const missing = /(?:^|:\s+|The term\s+|无法将\s*)['"“‘]?([\w.-]+)['"”’]?\s*(?:is not recognized as (?:the name of a cmdlet|an internal or external command)|项?识别为\s*cmdlet|:\s*command not found\b)/im.exec(diagnostic);
  if (windows && missing) {
    const tool = missing[1].toLowerCase();
    if (tool === 'rm' && removeRecursive) return removeHint;
    const replacement = replacements.get(tool);
    if (replacement) return `PowerShell 请用 ${replacement} 代替 ${tool}`;
  }
  // ENOENT from opening a data file says nothing about the toolchain.
  if (missing || /\bCommandNotFoundException\b|\bspawn(?:Sync)?\s+[^\r\n]+\s+ENOENT\b|^(?:\/\S*\/)?(?:ba|da|z)?sh: (?:\d+: )?\S+: not found\s*$/im.test(diagnostic))
    return '请检查所需工具链是否已安装，并确认可执行文件所在目录已加入 PATH';
}

/** One instance per pipe. A legacy Windows CLI can split a character across writes. */
export function createCommandOutputDecoder(platform = process.platform) {
  let encoding: 'utf-8' | 'gb18030' = 'utf-8';
  // Preserve BOM bytes so re-encoding the emitted prefix gives its exact length.
  let decoder = new TextDecoder(encoding, { fatal: platform === 'win32', ignoreBOM: true });
  let pending: Buffer = Buffer.alloc(0);
  function decode(chunk: Buffer, stream: boolean) {
    if (platform !== 'win32' || encoding === 'gb18030') return decoder.decode(chunk, { stream });
    let text: string;
    try {
      text = decoder.decode(chunk, { stream });
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      encoding = 'gb18030';
      decoder = new TextDecoder(encoding, { fatal: false });
      return decoder.decode(Buffer.concat([pending, chunk]), { stream });
    }
    // A fatal decode discards its internal state. Retain only the bytes of
    // an unfinished UTF-8 character for replay if the next chunk rejects it.
    const remaining = pending.length + chunk.length - Buffer.byteLength(text);
    pending = remaining ? Buffer.from(Buffer.concat([pending, chunk]).subarray(-remaining)) : Buffer.alloc(0);
    return text;
  }
  return {
    get encoding() { return encoding; },
    write: (chunk: Buffer) => decode(chunk, true),
    end: (buffer = Buffer.alloc(0) as Buffer) => decode(buffer, false),
  };
}

export function decodeCommandOutput(buffer: Buffer, platform = process.platform) {
  const decoder = createCommandOutputDecoder(platform);
  const text = decoder.end(buffer);
  return { text, encoding: decoder.encoding };
}
