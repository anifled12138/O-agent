/** Shared by the native handler and its editable sandbox source. */
export function renderUiOutput(args: Record<string, unknown>) {
  const title = String(args.title ?? '交互式视图').trim() || '交互式视图';
  const html = String(args.html ?? '').trim();
  if (!html) throw new Error('render_ui 需要提供 html 内容');
  // Preserve the existing render_ui payload and presentation contracts during migration.
  if (html.length > 200_000) throw new Error('render_ui HTML 大小不能超过 200 KB');
  const height = Math.min(Math.max(Number(args.height ?? 340), 160), 720);
  return { ok: true, uiArtifact: { title, html, height } };
}
