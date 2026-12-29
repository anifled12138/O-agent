import { inflateSync } from 'node:zlib';

export interface PdfSelection { page?: number; startPage?: number; endPage?: number }
export interface PdfTable { headers: string[]; rows: string[][] }
export interface PdfExtraction {
  pageCount: number;
  pages: Array<{ pageNumber: number; text: string; tables: PdfTable[] }>;
  truncated: boolean;
  scannedWarning?: string;
}

const pageLimit = 50;
const textLimit = 16_000;
const byteLimit = 20 * 1024 * 1024;
class Ref { constructor(readonly key: string) {} }
type Value = string | number | Ref | Buffer | Value[] | Map<string, Value>;
type Dict = Map<string, Value>;
interface PdfObject { value: Value; stream?: Buffer }

// PDF strings are byte strings. Keep one code unit per input byte until a font
// or Unicode BOM is known. In particular, never decode compressed data as UTF-8.
class Lexer {
  constructor(readonly source: string, public pos = 0, private readonly references = false) {}

  skip() {
    while (this.pos < this.source.length) {
      const char = this.source[this.pos];
      if (char === '%') {
        while (this.pos < this.source.length && !/[\r\n]/.test(this.source[this.pos])) this.pos++;
      } else if (/[\0\t\n\f\r ]/.test(char)) this.pos++;
      else break;
    }
  }

  private literal() {
    const escapes: Record<string,string> = { n:'\n', r:'\r', t:'\t', b:'\b', f:'\f' };
    let depth = 1, text = '';
    while (this.pos < this.source.length) {
      let ch = this.source[this.pos++];
      if (ch === '(') depth++;
      if (ch === ')' && --depth === 0) return Buffer.from(text,'latin1');
      if (ch === '\\') {
        ch = this.source[this.pos++];
        if (ch === '\r' || ch === '\n') {
          if (ch === '\r' && this.source[this.pos] === '\n') this.pos++;
          continue;
        }
        if (/[0-7]/.test(ch)) {
          let octal = ch;
          while (octal.length < 3 && /[0-7]/.test(this.source[this.pos])) octal += this.source[this.pos++];
          ch = String.fromCharCode(parseInt(octal,8) & 255);
        } else ch = escapes[ch] ?? ch;
      } else if (ch === '\r') {
        if (this.source[this.pos] === '\n') this.pos++;
        ch = '\n';
      }
      text += ch;
      if (text.length > 1024 * 1024) throw new Error('PDF string too large');
    }
    throw new Error('Unterminated PDF string');
  }

  next(depth = 0): Value {
    if (depth > 48) throw new Error('PDF nesting limit exceeded');
    this.skip();
    const start = this.pos, ch = this.source[this.pos++];
    if (!ch) throw new Error('Unexpected end of PDF');
    if (ch === '(') return this.literal();
    if (ch === '[') {
      const items: Value[] = [];
      for (;;) {
        this.skip();
        if (this.source[this.pos] === ']') { this.pos++; return items; }
        if (items.length >= 100_000) throw new Error('PDF array too large');
        items.push(this.next(depth+1));
      }
    }
    if (ch === '<') {
      if (this.source[this.pos] === '<') {
        this.pos++;
        const dict: Dict = new Map();
        for (;;) {
          this.skip();
          if (this.source.startsWith('>>',this.pos)) { this.pos += 2; return dict; }
          const key = this.next(depth+1);
          if (typeof key !== 'string' || !key.startsWith('/')) throw new Error('Invalid PDF dictionary');
          dict.set(key, this.next(depth+1));
        }
      }
      const end = this.source.indexOf('>',this.pos);
      if (end < 0) throw new Error('Unterminated PDF hex string');
      const hex = this.source.slice(this.pos,end).replace(/\s/g,'');
      this.pos = end+1;
      if (/[^a-f0-9]/i.test(hex)) throw new Error('Invalid PDF hex');
      return Buffer.from(hex.length % 2 ? hex+'0' : hex, 'hex');
    }
    while (this.pos < this.source.length && !/[\0\t\n\f\r ()<>\[\]{}\/%]/.test(this.source[this.pos])) this.pos++;
    const word = this.source.slice(start,this.pos);
    if (this.references && /^\d+$/.test(word)) {
      const ref = /\s+(\d+)\s+R\b/y;
      ref.lastIndex = this.pos;
      const match = ref.exec(this.source);
      if (match) { this.pos = ref.lastIndex; return new Ref(word+' '+match[1]); }
    }
    return /^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(word) ? Number(word) : word;
  }
}

function indexObjects(bytes: Buffer) {
  const source = bytes.toString('latin1');
  const objects = new Map<string,PdfObject>();
  const header = /\b(\d{1,10})\s+(\d{1,5})\s+obj\b/g;
  for (let match; (match = header.exec(source));) {
    if (objects.size >= 100_000) throw new Error('Too many PDF objects');
    const lex = new Lexer(source,header.lastIndex,true);
    const value = lex.next();
    lex.skip();
    const obj: PdfObject = { value };
    if (value instanceof Map && source.startsWith('stream',lex.pos)) {
      const prefix = /^stream[ \t]*(?:\r\n?|\n)/.exec(source.slice(lex.pos,lex.pos+64));
      if (!prefix) throw new Error('Invalid PDF stream header');
      const start = lex.pos + prefix[0].length;
      const length = value.get('/Length');
      // Indirect lengths may be defined later in the file.
      const end = typeof length === 'number' ? start + length : source.indexOf('endstream',start);
      if (!Number.isSafeInteger(end) || end < start || end > bytes.length) throw new Error('Invalid PDF stream size');
      obj.stream = bytes.subarray(start,end);
      lex.pos = end;
      lex.skip();
      if (!source.startsWith('endstream',lex.pos)) throw new Error('Invalid PDF stream length');
      lex.pos += 9;
      lex.skip();
    }
    if (!source.startsWith('endobj',lex.pos)) throw new Error('Invalid PDF object');
    objects.set(match[1]+' '+match[2],obj);
    header.lastIndex = lex.pos+6;
  }
  return objects;
}

class PdfDocument {
  private readonly objects: Map<string,PdfObject>;
  private remaining = 32 * 1024 * 1024;
  readonly pages: Array<{ contents?: Value; resources?: Value }> = [];

  constructor(bytes: Buffer) {
    this.objects = indexObjects(bytes);
    let catalog: Dict | undefined;
    for (const {value} of this.objects.values()) {
      if (value instanceof Map && value.get('/Type') === '/Catalog') catalog = value;
    }
    if (!catalog) throw new Error('PDF catalog missing or unsupported object stream');
    const seen = new Set<Dict>();
    const walk = (ref: Value | undefined, inherited?: Value, depth = 0) => {
      const node = this.resolve(ref);
      if (!(node instanceof Map) || seen.has(node) || depth > 64) throw new Error('Invalid PDF page tree');
      seen.add(node);
      const resources = node.get('/Resources') ?? inherited;
      if (node.get('/Type') === '/Page') {
        this.pages.push({contents:node.get('/Contents'), resources});
        return;
      }
      const children = this.resolve(node.get('/Kids'));
      if (!Array.isArray(children)) throw new Error('Missing PDF pages');
      for (const child of children) walk(child,resources,depth+1);
    };
    walk(catalog.get('/Pages'));
  }

  resolve(value?: Value) {
    if (!(value instanceof Ref)) return value;
    const obj = this.objects.get(value.key);
    if (!obj) throw new Error('Missing PDF object: '+value.key);
    return obj.value;
  }

  stream(ref: Value) {
    const obj = ref instanceof Ref && this.objects.get(ref.key);
    if (!obj || !obj.stream || !(obj.value instanceof Map)) throw new Error('Missing PDF stream');
    const filter = this.resolve(obj.value.get('/Filter'));
    let data = obj.stream;
    if (this.remaining <= 0) throw new Error('PDF stream budget exceeded');
    const filters = Array.isArray(filter) ? filter : filter ? [filter] : [];
    if (filters.length > 1) throw new Error('Unsupported PDF filter chain');
    for (const name of filters) {
      if (name !== '/FlateDecode' && name !== '/Fl') throw new Error('Unsupported PDF stream filter: '+String(name));
      data = inflateSync(data,{maxOutputLength:this.remaining});
    }
    this.remaining -= data.length;
    if (this.remaining < 0) throw new Error('PDF stream budget exceeded');
    return data.toString('latin1');
  }

  content(ref?: Value) {
    if (!ref || ref === 'null') return '';
    const value = this.resolve(ref);
    return Array.isArray(value) ? value.map(item => this.stream(item)).join('\n') : this.stream(ref);
  }
}

function utf16be(bytes: Buffer) {
  return Buffer.from(bytes).swap16().toString('utf16le');
}

// Common embedded subset fonts use a ToUnicode map instead of literal character codes.
function unicodeMap(source: string, budget: { remaining: number }) {
  const codes = new Map<string,string>();
  const lex = new Lexer(source);
  while (lex.pos < source.length) {
    lex.skip();
    if (lex.pos === source.length) break;
    const op = lex.next();
    if (op !== 'beginbfchar' && op !== 'beginbfrange') continue;
    for (;;) {
      const start = lex.next();
      if (start === 'endbfchar' || start === 'endbfrange') break;
      const end = op === 'beginbfrange' ? lex.next() : start;
      const dest = lex.next();
      if (!Buffer.isBuffer(start) || !Buffer.isBuffer(end) || !start.length || start.length > 4 || start.length !== end.length)
        throw new Error('Invalid PDF character range');
      const count = end.readUIntBE(0,end.length) - start.readUIntBE(0,start.length) + 1;
      if (count < 1 || (budget.remaining -= count) < 0) throw new Error('PDF character map budget exceeded');
      for (let offset = 0; offset < count; offset++) {
        const mapped = Array.isArray(dest) ? dest[offset] : dest;
        if (!Buffer.isBuffer(mapped) || mapped.length < 2 || mapped.length > 64) throw new Error('Invalid PDF character map');
        const bytes = Buffer.from(mapped);
        if (!Array.isArray(dest)) bytes.writeUInt16BE((bytes.readUInt16BE(bytes.length-2)+offset)&65535,bytes.length-2);
        const key = (start.readUIntBE(0,start.length)+offset).toString(16).padStart(start.length*2,'0');
        codes.set(key,utf16be(bytes));
      }
    }
  }
  return codes;
}

function decode(bytes: Buffer, codes?: Map<string,string>) {
  if (bytes[0] === 254 && bytes[1] === 255) return utf16be(bytes.subarray(2));
  if (bytes[0] === 255 && bytes[1] === 254) return bytes.subarray(2).toString('utf16le');
  if (!codes?.size) {
    if (bytes.length >= 2 && bytes[0] === 0 && bytes.length % 2 === 0) return utf16be(bytes);
    return new TextDecoder('windows-1252').decode(bytes);
  }
  const hex = bytes.toString('hex');
  let result = '';
  for (let i = 0; i < hex.length && result.length <= textLimit;) {
    let mapped: string | undefined;
    for (let length = 2; length <= 8 && i+length <= hex.length; length += 2) {
      mapped = codes.get(hex.slice(i,i+length));
      if (mapped !== undefined) { i += length; break; }
    }
    if (mapped === undefined) { i += 2; result += '\uFFFD'; }
    else result += mapped;
  }
  return result;
}

function pageText(source: string, fontMap: (name: string) => Map<string,string> | undefined) {
  const lex = new Lexer(source);
  let text = '', inText = false, gap = '', font = '', y: number | undefined;
  let x = 0, fontSize = 12, runLength = 0;
  // Small horizontal offsets are often kerning within a word, especially
  // in Chromium PDFs. Only treat a clear gap after the last run as a column.
  function position(dx: number, sameLine: boolean) {
    if (!sameLine) gap = '\n';
    else if (runLength) gap = dx > fontSize * (runLength * 0.55 + 0.65) ? '  ' : '';
    runLength = 0;
  }
  let args: Value[] = [];
  function show(value?: Value) {
    if (Buffer.isBuffer(value) && value.length) {
      const part = decode(value, fontMap(font));
      text += gap + part;
      runLength += part.length;
      gap = '';
    }
  }
  while (lex.pos < source.length && text.length <= textLimit) {
    lex.skip();
    if (lex.pos === source.length) break;
    const token = lex.next();
    if (typeof token !== 'string' || token.startsWith('/')) {
      if (args.length > 1024) throw new Error('Too many PDF operands');
      args.push(token);
      continue;
    }
    if (token === 'BI') {
      // Inline pixel data is not a text program.
      const end = /\sEI(?=\s|$)/g;
      end.lastIndex = lex.pos;
      if (!end.exec(source)) throw new Error('Unterminated PDF inline image');
      lex.pos = end.lastIndex;
    }
    if (token === 'BT') { inText = true; gap = '\n'; }
    if (token === 'ET') inText = false;
    if (inText) {
      const last = args.at(-1);
      switch (token) {
        case 'Tf': font = String(args[0]); fontSize = Math.abs(Number(last)) || 12; break;
        case 'Tm':
          if (typeof last === 'number') {
            position(Number(args[4]) - x, y === last);
            x = Number(args[4]);
            y = last;
          }
          break;
        case 'Td': case 'TD':
          position(Number(args[0]), last === 0);
          x += Number(args[0]);
          if (y !== undefined) y += Number(last);
          break;
        case 'T*': gap = '\n'; runLength = 0; y = undefined; break;
        case "'": case '"': gap = '\n'; runLength = 0; y = undefined; show(last); break;
        case 'Tj': show(last); break;
        case 'TJ':
          if (Array.isArray(last)) for (const item of last) {
            if (typeof item === 'number' && item <= -120) gap = item <= -750 ? '  ' : ' ';
            else show(item);
            if (text.length > textLimit) break;
          }
          break;
      }
    }
    args = [];
  }
  return text.trim();
}

export function renderMarkdownTable(table: PdfTable) {
  const line = (cells: string[]) => '| ' + cells.map(c => c.replace(/\\/g,'\\\\').replace(/\|/g,'\\|')).join(' | ') + ' |';
  return [line(table.headers),line(table.headers.map(() => '---')),...table.rows.map(line)].join('\n');
}

function extractTables(text: string) {
  const tables: PdfTable[] = [];
  let group: string[][] = [], truncated = false;
  function flush() {
    if (group.length > 1) {
      if (tables.length < 8) {
        const [headers,...rows] = group.slice(0,101);
        tables.push({headers,rows});
      } else truncated = true;
      if (group.length > 101) truncated = true;
    }
    group = [];
  }
  for (const line of text.split(/\r\n?|\n/)) {
    const row = line.trim();
    const cells = (row.includes('|') ? row.replace(/^\||\|$/g,'').split('|') : row.split(/\t+| {2,}/)).map(c => c.trim());
    if (cells.length < 2) { flush(); continue; }
    if (cells.every(cell => /^:?-{3,}:?$/.test(cell))) continue;
    if (group.length && group[0].length !== cells.length) flush();
    group.push(cells);
  }
  flush();
  return {tables,truncated};
}

export function extractPdf(bytes: Buffer, options: PdfSelection = {}): PdfExtraction {
  if (bytes.length > byteLimit || bytes.toString('latin1',0,5) !== '%PDF-') throw new Error('无效 PDF 或超过 20 MB');
  const {page, startPage, endPage} = options;
  if (page !== undefined && (startPage !== undefined || endPage !== undefined))
    throw new Error('page 与 startPage/endPage 不能同时使用');
  for (const value of [page,startPage,endPage])
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) throw new Error('请指定从 1 开始的页码');
  const doc = new PdfDocument(bytes);
  const pageCount = doc.pages.length;
  const first = page ?? startPage ?? 1, last = page ?? endPage ?? pageCount;
  if (first > last || last > pageCount) throw new Error('页码超出 PDF 范围');
  const result: PdfExtraction = {pageCount,pages:[],truncated:last-first+1 > pageLimit};
  const maps = new Map<string,Map<string,string>>();
  const budget = {remaining:262_144};
  for (let number = first; number <= last && number < first+pageLimit; number++) {
    const {contents, resources} = doc.pages[number-1];
    const dict = doc.resolve(resources);
    const fonts = dict instanceof Map ? doc.resolve(dict.get('/Font')) : undefined;
    const raw = pageText(doc.content(contents), name => {
      if (!(fonts instanceof Map)) return;
      const font = doc.resolve(fonts.get(name));
      if (!(font instanceof Map)) return;
      const cmap = font.get('/ToUnicode');
      if (!(cmap instanceof Ref)) return;
      if (!maps.has(cmap.key)) maps.set(cmap.key,unicodeMap(doc.stream(cmap),budget));
      return maps.get(cmap.key);
    });
    const text = raw.slice(0,textLimit);
    const {tables,truncated} = extractTables(text);
    result.truncated ||= raw.length > textLimit || truncated;
    result.pages.push({pageNumber:number,text,tables});
  }
  if (!result.pages.some(p => p.text))
    result.scannedWarning = 'No extractable text on the selected pages. This may be a scanned PDF. Use OCR or vision.';
  return result;
}
