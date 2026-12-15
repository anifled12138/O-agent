// Create a standards-compliant tar without reading whole files into JS memory.
// File slices remain Blob parts; the existing uploader sends bounded chunks.
const encoder = new TextEncoder();
const blockSize = 512;
function octal(value: number, length: number): string {
  const result = value.toString(8);
  if (result.length >= length) throw new Error('归档数值无法表示。');
  return result.padStart(length - 1, '0') + '\0';
}
function header(name: string, size: number, type = '0'): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(blockSize);
  const put = (offset: number, text: string) => bytes.set(encoder.encode(text), offset);
  put(0, name); put(100, octal(0o600, 8)); put(108, octal(0, 8)); put(116, octal(0, 8));
  put(124, octal(size, 12)); put(136, octal(0, 12));
  bytes.fill(32, 148, 156); put(156, type); put(257, 'ustar\0'); put(263, '00');
  const checksum = bytes.reduce((total, byte) => total + byte, 0);
  put(148, checksum.toString(8).padStart(6, '0') + '\0 ');
  return bytes;
}
function paxRecord(key: string, value: string): string {
  const record = `${key}=${value}\n`;
  const byteLength = encoder.encode(record).length;
  let length = byteLength + 2;
  while (length !== byteLength + String(length).length + 1) length = byteLength + String(length).length + 1;
  return `${length} ${record}`;
}
function padding(size: number): Uint8Array<ArrayBuffer> { return new Uint8Array((blockSize - size % blockSize) % blockSize); }

export function archiveFolder(files: File[]): File {
  if (!files.length) throw new Error('文件夹中没有可添加的文件。');
  const entries = files.map((file) => {
    const path = file.webkitRelativePath;
    const parts = path.split('/');
    if (!path || parts.length < 2 || parts.some((part) => !part || part === '.' || part === '..') || /[\\\u0000-\u001f\u007f]/.test(path)) {
      throw new Error('文件夹包含无法安全归档的相对路径，请重新选择。');
    }
    return { file, path, root: parts[0] };
  }).sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
  const root = entries[0].root;
  const paths = new Set<string>();
  const parts: BlobPart[] = [];
  for (const [index, entry] of entries.entries()) {
    if (entry.root !== root || paths.has(entry.path)) throw new Error('文件夹路径重复或来自不同目录，请分别添加。');
    paths.add(entry.path);
    // PAX preserves UTF-8 and long paths. A size record supports files over 8 GiB.
    const large = entry.file.size >= 8 ** 11;
    const pax = encoder.encode(paxRecord('path', entry.path) + (large ? paxRecord('size', String(entry.file.size)) : ''));
    parts.push(header(`PaxHeaders/${index}`, pax.length, 'x'), pax, padding(pax.length));
    parts.push(header(`files/${index}`, large ? 0 : entry.file.size), entry.file.slice(), padding(entry.file.size));
  }
  parts.push(new Uint8Array(blockSize * 2));
  return new File(parts, `${root}.tar`, { type: 'application/x-tar', lastModified: 0 });
}
