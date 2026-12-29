import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { safeResolveReal, type KernelPlugin } from '@harness/kernel';

export type VisionBridge = (workspace: string, relPath: string, signal?: AbortSignal) => Promise<string>;

// Fixed script. Image bytes arrive via stdin, never interpolate paths or user text.
const windowsOCR = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 -and
  $_.GetParameters()[0].ParameterType.Name -like 'IAsyncOperation*'
} | Select-Object -First 1
function Wait-OcrResult($operation, $type) {
  $task = $asTask.MakeGenericMethod($type).Invoke($null, @($operation))
  $task.GetAwaiter().GetResult()
}
$memory = [IO.MemoryStream]::new()
[Console]::OpenStandardInput().CopyTo($memory)
$memory.Position = 0
$stream = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($memory)
$type = [Windows.Graphics.Imaging.BitmapDecoder,Windows.Foundation,ContentType=WindowsRuntime]
$decoder = Wait-OcrResult ($type::CreateAsync($stream)) $type
if ($decoder.PixelWidth * $decoder.PixelHeight -gt 20000000) { throw 'Image too large' }
$bitmap = Wait-OcrResult ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap,Windows.Foundation,ContentType=WindowsRuntime])
$engine = [Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime]::TryCreateFromUserProfileLanguages()
$result = Wait-OcrResult ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult,Windows.Foundation,ContentType=WindowsRuntime])
$result.Lines | ForEach-Object { $_.Text }
`;

export function recognizeLocal(image: Buffer, signal?: AbortSignal): Promise<string> {
  const win = process.platform === 'win32';
  const args = win ? ['-NoProfile','-NonInteractive','-Command', windowsOCR]
    : ['stdin','stdout','-l', process.env.O_AGENT_OCR_LANG || 'eng'];
  return new Promise((resolve, reject) => {
    const proc = execFile(win ? 'powershell.exe' : 'tesseract', args,
      { windowsHide: true, timeout: 15000, maxBuffer: 256 * 1024, signal },
      (err, stdout) => {
        if (err) reject(new Error(win ? '请检查 Windows OCR 语言包和图片格式' : '请检查 Tesseract 和语言包'));
        else resolve(stdout.trim().slice(0, 6000));
      });
    proc.stdin?.on('error', reject);
    proc.stdin?.end(image);
  });
}

export function visionBridgePlugin(recognize = recognizeLocal): KernelPlugin {
  return {
    id: 'core:vision-bridge', name: '本地 OCR 视觉桥接', provides: ['vision.ocr', 'vision.bytes'],
    setup(kernel, scope) {
      const cache = new Map<string, string>();
      const read: VisionBridge = async (workspace, relPath, signal) => {
        const path = await safeResolveReal(workspace, relPath);
        const info = await stat(path);
        if (!info.isFile() || info.size > 10 * 1024 * 1024) throw new Error('图片超过 10 MB 或不可读');
        const bytes = await readFile(path, { signal });
        return recognizeCached(bytes, signal);
      };
      const recognizeCached = async (bytes:Buffer, signal?:AbortSignal) => {
        const key = createHash('sha256').update(bytes).digest('hex');
        if (cache.has(key)) return cache.get(key)!;
        const result = await recognize(bytes, signal);
        if (cache.size >= 64) cache.delete(cache.keys().next().value!);
        cache.set(key, result);
        return result;
      };
      kernel.provideService(scope, 'vision.ocr', read);
      kernel.provideService(scope, 'vision.bytes', recognizeCached);
    },
  };
}
