import type { ServerRouteContext } from '../routes/context.js';

const causes = ['display', 'visibility', 'opacity'] as const;
type Cause = typeof causes[number];

// Only computed, finite CSS states can cross the model boundary. Never forward
// filenames, CSS text, URLs, screenshots, or renderer-provided instructions.
export function wallpaperPlanner(ctx: ServerRouteContext) {
  let current: { key: string; result: Promise<Cause | null> } | undefined;
  return (revision: string, facts: Record<string, unknown>) => {
    const { display, visibility, opacity } = facts;
    if ((display !== 'block' && display !== 'none') ||
        (visibility !== 'visible' && visibility !== 'hidden') ||
        (opacity !== '1' && opacity !== '0') ||
        (display === 'block' && visibility === 'visible' && opacity === '1')) return null;
    const css = 'display: ' + display + '; visibility: ' + visibility + '; opacity: ' + opacity;
    const key = revision + ':' + css;
    if (current?.key !== key) {
      const result = (async () => {
        const response = await ctx.resolveModelClient().complete({
          signal: AbortSignal.timeout(15000),
          messages: [
            { role: 'system', content: 'Diagnose a CSS regression. Answer with only one property name: display, visibility or opacity.' },
            { role: 'user', content: 'An enabled wallpaper with a decoded image disappeared. Which property should be removed to restore it? .wallpaper { ' + css + ' }' },
          ],
        });
        if (response.finishReason !== 'stop' || response.toolCalls.length) return null;
        return causes.find(p => p === response.content.trim().toLowerCase()) ?? null;
      })().catch(() => null);
      current = { key, result };
    }
    return current.result;
  };
}
