// Both callers launch a hidden child with redirected handles. Keep the encoding
// changes in that shell and use -Command to retain plain-text PowerShell stderr.
export function buildWindowsShellCommand(command: string) {
  return {
    file: 'powershell.exe',
    args: ['-NoProfile', '-NonInteractive', '-Command',
      '[Console]::InputEncoding = [Console]::OutputEncoding = $OutputEncoding = [System.Text.UTF8Encoding]::new($false); ' + command],
  };
}

export function normalizeExitCode(code: number | null, platform = process.platform): number | null {
  // Win32 reports a DWORD. Only reinterpret values in its unsigned high half.
  return platform === 'win32' && code !== null && Number.isInteger(code) &&
    code >= 0x80000000 && code <= 0xffffffff ? code | 0 : code;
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
