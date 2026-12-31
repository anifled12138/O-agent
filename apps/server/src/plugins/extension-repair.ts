import type { ServerRouteContext } from '../routes/context.js';

const causes = ['display', 'visibility', 'opacity'] as const;
type Cause = typeof causes[number];

// Only computed, finite CSS states can cross the model boundary. Never forward
// filenames, CSS text, URLs, screenshots, or renderer-provided instructions.
export function extensionPlanner(ctx: ServerRouteContext) {
  const plans = new Map<string, { key: string; result: Promise<Cause | null> }>();
  return (id: string, revision: string, facts: Record<string, unknown>) => {
    const { display, visibility, opacity } = facts;
    if ((display !== 'block' && display !== 'none') ||
        (visibility !== 'visible' && visibility !== 'hidden') ||
        (opacity !== '1' && opacity !== '0') ||
        (display === 'block' && visibility === 'visible' && opacity === '1')) return null;
    const css = 'display: ' + display + '; visibility: ' + visibility + '; opacity: ' + opacity;
    const key = revision + ':' + css;
    const current = plans.get(id);
    if (current?.key === key) return current.result;
      const result = (async () => {
        const response = await ctx.resolveModelClient().complete({
          signal: AbortSignal.timeout(15000),
          messages: [
            { role: 'system', content: 'Diagnose a CSS regression. Answer with only one property name: display, visibility or opacity.' },
            { role: 'user', content: 'An always-visible component disappeared. Which property should be removed to restore it? .component { ' + css + ' }' },
          ],
        });
        if (response.finishReason !== 'stop' || response.toolCalls.length) return null;
        return causes.find(p => p === response.content.trim().toLowerCase()) ?? null;
      })().catch(() => null);
    plans.set(id, { key, result });
    return result;
  };
}
