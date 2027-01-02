import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { Crop, Download, FileText, RotateCw, Square, Undo2, X, ZoomIn, ZoomOut } from 'lucide-react';
import type { MessageAttachment } from '../api';
import { authFetch } from '../services/httpClient';

type Props = {
  attachment: MessageAttachment;
  sessionId?: string | null;
  history?: boolean;
  onAddFiles?: (files: File[], replaceId?: string) => Promise<boolean>;
};

async function readAttachment(att: MessageAttachment, sessionId: string, signal: AbortSignal) {
  const path = '/api/v2/sessions/' + encodeURIComponent(sessionId) + '/attachments/' + encodeURIComponent(att.id);
  const res = await authFetch(path, { signal, redirect: 'error' });
  return res.blob();
}

export function AttachmentPreview(props: Props) {
  const { attachment: att, sessionId, history } = props;
  const image = att.kind === 'image';
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState('');
  const [text, setText] = useState<string>();
  const [error, setError] = useState('');
  const source = att.dataUrl || url;
  const load = !att.dataUrl && (image || open);
  useEffect(() => {
    if (!load || !sessionId) return;
    const controller = new AbortController();
    let objectURL = '';
    setError('');
    readAttachment(att, sessionId, controller.signal).then(async blob => {
      if (controller.signal.aborted) return;
      objectURL = URL.createObjectURL(blob);
      setUrl(objectURL);
      if (/^text\/|^application\/(json|xml)|\.(txt|md|csv|json|log)$/i.test(att.mimeType + ' ' + att.name)) {
        const content = await blob.text();
        if (!controller.signal.aborted) setText(content);
      }
    }).catch(err => { if (!controller.signal.aborted) setError(String(err)); });
    return () => {
      controller.abort();
      if (objectURL) URL.revokeObjectURL(objectURL);
      setUrl('');
      setText(undefined);
    };
  }, [att, sessionId, load]);

  return <>
    <button type="button" className="inline-flex items-center gap-2 text-left min-w-0 hover:opacity-80"
      aria-label={'预览 ' + att.name} onClick={() => setOpen(true)}>
      {image && source ? <img src={source} alt={att.name}
        className={history ? 'max-h-36 rounded-xl object-contain' : 'w-10 h-10 rounded-lg object-cover'} />
        : <FileText size={16} />}
      {(!history || !image || !source) && <span className="max-w-[150px] truncate text-xs">{att.name}
        <span className="block text-[10px] text-zinc-500 dark:text-zinc-400 tabular-nums">
          {att.size < 1024 ? att.size + ' B' : (att.size / 1024).toFixed(1) + ' KB'}
        </span>
      </span>}
    </button>
    {open && createPortal(<Viewer {...props} text={text} source={source} failure={error} close={() => setOpen(false)} />, document.body)}
  </>;
}

type Box = { x: number; y: number; w: number; h: number };
type Edit = { type: 'rotate' } | { type: 'crop' | 'mark'; box: Box };

function render(canvas: HTMLCanvasElement, image: HTMLImageElement, edits: Edit[]) {
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const ctx = canvas.getContext('2d')!;
  ctx.drawImage(image, 0, 0);
  for (const edit of edits) {
    if (edit.type === 'mark') {
      const { x, y, w, h } = edit.box;
      ctx.strokeStyle = '#ff4747';
      ctx.lineWidth = Math.max(2, Math.min(canvas.width, canvas.height) / 220);
      ctx.strokeRect(x, y, w, h);
    } else {
      const copy = document.createElement('canvas');
      copy.width = canvas.width;
      copy.height = canvas.height;
      copy.getContext('2d')!.drawImage(canvas, 0, 0);
      if (edit.type === 'rotate') {
        canvas.width = copy.height;
        canvas.height = copy.width;
        ctx.save();
        ctx.translate(canvas.width, 0);
        ctx.rotate(Math.PI / 2);
        ctx.drawImage(copy, 0, 0);
        ctx.restore();
      } else {
        canvas.width = edit.box.w;
        canvas.height = edit.box.h;
        ctx.drawImage(copy, -edit.box.x, -edit.box.y);
      }
    }
  }
}

function Viewer({ attachment: att, history, text, source, failure, close, onAddFiles }: Props & {
  text?: string; source: string; failure: string; close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [image, setImage] = useState<HTMLImageElement>();
  const [zoom, setZoom] = useState(false);
  const [tool, setTool] = useState<'crop' | 'mark'>();
  const [edits, setEdits] = useState<Edit[]>([]);
  const [box, setBox] = useState<Box>();
  const start = useRef<{ x: number; y: number } | undefined>(undefined);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  useEffect(() => {
    if (!source || att.kind !== 'image') return;
    const img = new Image();
    img.onload = () => setImage(img);
    img.onerror = () => setError('此图片无法解码，可下载原件查看');
    img.src = source;
    return () => { img.onload = img.onerror = null; };
  }, [source, att.kind]);
  useEffect(() => {
    if (image && canvas.current && (edits.length || tool)) render(canvas.current, image, edits);
  }, [image, edits, tool]);

  function point(e: PointerEvent<HTMLCanvasElement>) {
    const c = e.currentTarget;
    const rect = c.getBoundingClientRect();
    return {
      x: Math.round(Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)) * c.width),
      y: Math.round(Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)) * c.height),
    };
  }
  function drag(e: PointerEvent<HTMLCanvasElement>, finish: boolean) {
    if (!start.current || !tool) return;
    const a = start.current, b = point(e);
    const rect = { x: Math.min(a.x,b.x), y: Math.min(a.y,b.y), w: Math.abs(a.x-b.x), h: Math.abs(a.y-b.y) };
    if (!finish) return setBox(rect);
    start.current = undefined;
    setBox(undefined);
    if (rect.w && rect.h) {
      setEdits([...edits, { type: tool, box: rect }]);
      if (tool === 'crop') setTool(undefined);
    }
  }
  async function save() {
    if (!onAddFiles || !canvas.current) return;
    setSaving(true);
    setError('');
    try {
      const blob = await new Promise<Blob | null>(resolve => canvas.current!.toBlob(resolve, 'image/png'));
      if (!blob) throw new Error('无法导出图片');
      const file = new File([blob], att.name.replace(/\.[^.]+$/, '') + '-edited.png', { type: 'image/png' });
      if (await onAddFiles([file], history ? undefined : att.id)) close();
      else setError('保存失败，原图未更改');
    } catch (err) { setError(String(err)); }
    finally { setSaving(false); }
  }

  const fit = zoom ? 'max-w-none' : 'max-w-[85vw] max-h-[66vh]';
  return <dialog ref={dialog} aria-label="附件预览" onCancel={e => { e.preventDefault(); if (!saving) close(); }}
    className="m-auto rounded-2xl bg-white dark:bg-zinc-900 text-zinc-900 dark:text-zinc-100 shadow-2xl backdrop:bg-black/65"
    onClick={e => { if (e.target === e.currentTarget && !saving) close(); }}>
    <div className="flex flex-col w-[min(90vw,1100px)] max-h-[90vh]">
      <div className="flex items-center px-4 py-3 gap-3 text-sm">
        <span className="truncate mr-auto">{att.name}</span>
        {source && <a download={att.name} href={source} aria-label="下载原件"><Download size={17}/></a>}
        <button data-oa-tip="" type="button" disabled={saving} onClick={close} aria-label="关闭预览"><X size={19}/></button>
      </div>
      <div className="overflow-auto bg-zinc-100 dark:bg-black/50 p-3 flex min-h-32">
        {image ? <div className="relative m-auto shrink-0">
          {!edits.length && !tool && <img alt={att.name} src={source} className={fit} />}
          <canvas ref={canvas} className={fit + (tool ? ' cursor-crosshair touch-none' : edits.length ? '' : ' hidden')}
            onPointerDown={e => {
              if (!tool || saving || !e.isPrimary) return;
              e.currentTarget.setPointerCapture(e.pointerId);
              start.current = point(e);
            }} onPointerMove={e => drag(e, false)} onPointerUp={e => drag(e, true)}
            onPointerCancel={() => { start.current = undefined; setBox(undefined); }} />
          {box && canvas.current && <div className="absolute pointer-events-none border-2 border-red-500 bg-red-500/10"
            style={{ left: box.x / canvas.current.width * 100 + '%', top: box.y / canvas.current.height * 100 + '%',
              width: box.w / canvas.current.width * 100 + '%', height: box.h / canvas.current.height * 100 + '%' }}/>}
        </div> : text !== undefined ? <pre className="whitespace-pre-wrap break-all text-sm">{text}</pre>
          : <span className="m-auto text-sm">{failure || error || (source ? '可下载原件查看' : '正在加载…')}</span>}
      </div>
      {image && <fieldset disabled={saving} className="flex flex-wrap items-center gap-2 p-3 text-xs
        [&>button]:flex [&>button]:items-center [&>button]:gap-1.5 [&>button]:px-3 [&>button]:py-2 [&>button]:rounded-lg
        [&>button:hover:not(:last-child)]:bg-zinc-500/15 [&>button[aria-pressed=true]]:bg-zinc-500/25 [&>button:disabled]:opacity-40">
        <button type="button" onClick={() => setZoom(!zoom)}>{zoom ? <ZoomOut size={16}/> : <ZoomIn size={16}/>}{zoom ? '适应窗口' : '原始大小'}</button>
        {onAddFiles && <>
          <button type="button" aria-pressed={tool === 'crop'} onClick={() => setTool(tool === 'crop' ? undefined : 'crop')}><Crop size={16}/>裁剪</button>
          <button type="button" aria-pressed={tool === 'mark'} onClick={() => setTool(tool === 'mark' ? undefined : 'mark')}><Square size={16}/>框选标注</button>
          <button type="button" onClick={() => setEdits([...edits, { type: 'rotate' }])}><RotateCw size={16}/>旋转</button>
          <button type="button" disabled={!edits.length} onClick={() => setEdits(edits.slice(0,-1))}><Undo2 size={16}/>撤销</button>
          <span className="mr-auto text-zinc-500">{error || (tool ? '在图上拖动框选' : '编辑后保存为静态 PNG')}</span>
          <button type="button" disabled={!edits.length} className="bg-zinc-900 text-white dark:bg-white dark:text-zinc-900"
            onClick={() => void save()}>{saving ? '保存中…' : history ? '添加到输入框' : '应用修改'}</button>
        </>}
      </fieldset>}
    </div>
  </dialog>;
}
