import { apiFetch } from '../api';
import type { ClientExtensionView } from '@harness/api-contracts';

const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
const selector = '[data-oa-extension="oa.wallpaper"] :is(.oa-wp-layer,.oa-wp2-layer) > img';
const hidden = { display: 'none', visibility: 'hidden', opacity: '0' } as const;
type Property = keyof typeof hidden;

function visible(node: HTMLElement) {
  const rect = node.getBoundingClientRect();
  return node.isConnected && rect.width > 0 && rect.height > 0 &&
    rect.right > 0 && rect.bottom > 0 && rect.x < innerWidth && rect.y < innerHeight &&
    node.checkVisibility({ opacityProperty: true, visibilityProperty: true });
}

// Test the proposed deletion on a detached rule. Copy only literal blockers;
// never clone plugin scripts, event handlers, URLs or identifiers into a probe.
function rehearse(style: CSSStyleDeclaration, property: Property) {
  const probe = document.createElement('div').style;
  for (const name of Object.keys(hidden) as Property[]) {
    if (style[name] === hidden[name]) probe.setProperty(name, style[name]);
  }
  probe.removeProperty(property);
  if (probe.length || style.width === '0px' || style.height === '0px')
    throw Error('隔离预检仍有隐藏或零尺寸样式，已撤销候选修复');
}

function findMount(id: string, m: NonNullable<ClientExtensionView['client']['maintenance']>) {
  const roots = document.querySelectorAll<HTMLElement>('[data-oa-extension="' + CSS.escape(id) + '"]');
  const nodes = Array.from(roots).flatMap(root => {
    if (root.parentElement?.dataset.oaOutlet?.split(':')[0] !== m.region) return [];
    return Array.from(root.querySelectorAll<HTMLElement>('.' + CSS.escape(m.className)));
  });
  if (nodes.length !== 1) throw Error('扩展验收失败，挂载区 ' + m.region + ' 必须有唯一的 .' + m.className);
  return nodes[0];
}

export async function checkExtension(ext: ClientExtensionView, link: HTMLLinkElement | null,
  identity: { revision: string; source: string; generation: number; clientId: string; bootId: string },
  current: () => boolean, failed: (message: string) => Promise<void>) {
  // Let React commit the outlet and run the mount effect before reading layout.
  await frame();
  await frame();
  if (!current()) return;
  const m = ext.client.maintenance;
  let node: HTMLElement;
  let targets: HTMLElement[];
  let selectors: string[];
  let valid: () => boolean;
  if (m) {
    node = findMount(ext.id, m);
    valid = () => current() && node.isConnected && findMount(ext.id, m) === node &&
      (!m.requireText || !!node.textContent?.trim());
    if (!valid()) throw Error('扩展验收失败，目标缺少文字');
    if (visible(node)) return;
    if (m.repair === 'observe') throw Error('扩展目标不可见，仅诊断模式');
    targets = [node];
    selectors = ['.' + m.className];
  } else {
    const enabled = () => current() && document.documentElement.classList.contains('oa-has-wallpaper');
    if (ext.id !== 'oa.wallpaper' || !enabled()) return;
    const image = document.querySelector<HTMLImageElement>(selector);
    if (!image) return; // video, scene and HTML use different acceptance criteria
    const src = image.src;
    valid = () => enabled() && image.isConnected && image.src === src;
    try { await image.decode(); }
    catch { if (valid()) throw Error('壁纸图片解码失败'); return; }
    if (!valid() || visible(image)) return;
    node = image;
    targets = [image.parentElement!, image];
    selectors = ['.oa-wp-layer', '.oa-wp2-layer', '.oa-wp2-media'];
  }
  const target = targets.find(el => {
    const css = getComputedStyle(el);
    return css.display === 'none' || css.visibility === 'hidden' || css.opacity === '0';
  });
  if (!target || !link?.sheet) throw Error('目标不可见，未定位到可安全修复的样式');
  const css = getComputedStyle(target);
  const facts = { display: css.display, visibility: css.visibility, opacity: css.opacity };
  const key = ext.id + '.verified-repair';
  const signature = JSON.stringify([identity.source, identity.revision, facts]);
  let cached: string | undefined;
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (saved?.signature === signature) cached = saved.property;
  } catch { /* Storage may be unavailable. */ }
  let plan: { property: string | null } | null = null;
  if (!cached) {
    await failed('扩展目标不可见，正在检查样式');
    if (!current()) return;
    if (!valid()) throw Error('验收目标已变化');
    plan = await apiFetch<{ property: string | null }>('/api/v2/client-extensions/' + encodeURIComponent(ext.id) + '/repair', {
      method: 'POST', body: JSON.stringify({ ...identity, ...facts }), signal: AbortSignal.timeout(16000),
    }).catch(() => null);
  }
  if (!current()) return;
  if (!valid()) throw Error('验收目标已变化，未应用旧修复');
  if (visible(node)) return;
  const names = (Object.keys(hidden) as Property[]).filter(p => facts[p] === hidden[p] && css[p] === hidden[p]);
  const property = names.find(p => p === (cached ?? plan?.property)) ?? (names.length === 1 ? names[0] : undefined);
  if (!property) throw Error('扩展隐藏原因不明确，保留原样');
  const rules = Array.from(link.sheet.cssRules).filter((rule): rule is CSSStyleRule =>
    rule instanceof CSSStyleRule && selectors.includes(rule.selectorText) &&
    target.matches(rule.selectorText) && rule.style.getPropertyValue(property) === hidden[property]);
  if (rules.length !== 1) throw Error('无法唯一定位扩展样式，保留原样');
  if (document.querySelectorAll(rules[0].selectorText).length !== 1)
    throw Error('隐藏样式还影响其他节点，未修改');
  const style = rules[0].style;
  rehearse(style, property);
  const priority = style.getPropertyPriority(property);
  const old = style.removeProperty(property);
  let verified = false;
  try {
    await frame();
    if (!current()) return;
    if (!valid()) throw Error('扩展验收目标已变化，已撤销修复');
    if (!visible(node)) throw Error('扩展修复未通过可见性验收，已撤销');
    verified = true;
    try { localStorage.setItem(key, JSON.stringify({ signature, property })); } catch { /* Optional cache. */ }
    if (cached === property) return 'cached:' + property;
    return (plan?.property === property ? 'model:' : 'local:') + property;
  } finally {
    if (!verified) style.setProperty(property, old, priority);
  }
}
