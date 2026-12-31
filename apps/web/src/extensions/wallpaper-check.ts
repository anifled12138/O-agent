import { apiFetch } from '../api';

const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
const selector = '[data-oa-extension="oa.wallpaper"] :is(.oa-wp-layer,.oa-wp2-layer) > img';
const hidden = { display: 'none', visibility: 'hidden', opacity: '0' } as const;
type Property = keyof typeof hidden;

function visible(image: HTMLImageElement) {
  const rect = image.getBoundingClientRect();
  return image.isConnected && image.naturalWidth > 0 && rect.width > 0 && rect.height > 0 &&
    rect.right > 0 && rect.bottom > 0 && rect.x < innerWidth && rect.y < innerHeight &&
    image.checkVisibility({ opacityProperty: true, visibilityProperty: true });
}

// One probe per activation, no polling. Limit automatic changes to a decoded
// static wallpaper and a literal hiding declaration on its own layer/media.
export async function checkWallpaper(link: HTMLLinkElement | null,
  identity: { revision: string; source: string; generation: number; clientId: string; bootId: string },
  current: () => boolean, failed: (message: string) => Promise<void>) {
  await frame();
  await frame();
  const enabled = () => current() && document.documentElement.classList.contains('oa-has-wallpaper');
  if (!enabled()) return;
  const image = document.querySelector<HTMLImageElement>(selector);
  if (!image) return; // video, scene and HTML use different acceptance criteria
  const src = image.src;
  const valid = () => enabled() && image.isConnected && image.src === src;
  try { await image.decode(); }
  catch { if (valid()) throw Error('壁纸图片解码失败'); return; }
  if (!valid() || visible(image)) return;
  const layer = image.parentElement!;
  const target = [layer, image].find(el => {
    const css = getComputedStyle(el);
    return css.display === 'none' || css.visibility === 'hidden' || css.opacity === '0';
  });
  if (!target || !link?.sheet) throw Error('壁纸不可见，未定位到可安全修复的样式');
  const css = getComputedStyle(target);
  const facts = { display: css.display, visibility: css.visibility, opacity: css.opacity };
  const key = 'oa.wallpaper.verified-repair';
  const signature = JSON.stringify([identity.source, identity.revision, facts]);
  let cached: string | undefined;
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (saved?.signature === signature) cached = saved.property;
  } catch { /* Storage may be unavailable. */ }
  let plan: { property: string | null } | null = null;
  if (!cached) {
    await failed('壁纸已解码但不可见，正在检查新样式');
    if (!valid()) return;
    plan = await apiFetch<{ property: string | null }>('/api/v2/client-extensions/oa.wallpaper/repair', {
      method: 'POST', body: JSON.stringify({ ...identity, ...facts }), signal: AbortSignal.timeout(16000),
    }).catch(() => null);
  }
  if (!valid() || visible(image)) return;
  const names = (Object.keys(hidden) as Property[]).filter(p => facts[p] === hidden[p] && css[p] === hidden[p]);
  const property = names.find(p => p === (cached ?? plan?.property)) ?? (names.length === 1 ? names[0] : undefined);
  if (!property) throw Error('壁纸隐藏原因不明确，保留原样');
  const rules = Array.from(link.sheet.cssRules).filter((rule): rule is CSSStyleRule =>
    rule instanceof CSSStyleRule && ['.oa-wp-layer', '.oa-wp2-layer', '.oa-wp2-media'].includes(rule.selectorText) &&
    target.matches(rule.selectorText) && rule.style.getPropertyValue(property) === hidden[property]);
  if (rules.length !== 1) throw Error('无法唯一定位壁纸样式，保留原样');
  const style = rules[0].style;
  const priority = style.getPropertyPriority(property);
  const old = style.removeProperty(property);
  let verified = false;
  try {
    await frame();
    if (!valid()) return;
    if (!visible(image)) throw Error('壁纸修复未通过可见性验收，已撤销');
    verified = true;
    try { localStorage.setItem(key, JSON.stringify({ signature, property })); } catch { /* Optional cache. */ }
    if (cached === property) return 'cached:' + property;
    return (plan?.property === property ? 'model:' : 'local:') + property;
  } finally {
    if (!verified) style.setProperty(property, old, priority);
  }
}
