export interface CapabilityCandidate {
  name: string;
  description?: string;
  tags?: string[];
  allowedHosts?: string[];
}

type Existing = CapabilityCandidate & {
  id: string;
  status: string;
  permissions?: { netHttpsHosts: string[] };
};

function tokens(text: string) {
  const words = text.normalize('NFKC').replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2').toLowerCase()
    .match(/\p{Script=Han}+|(?:(?!\p{Script=Han})[\p{L}\p{N}])+/gu) ?? [];
  return words.filter(word => !/^(a|an|the|to|for|of|and|with|tool|bootstrapped|l1|v\d+)$/.test(word))
    .flatMap(word => {
      if (/^\p{Script=Han}/u.test(word)) {
        const chars = Array.from(word);
        if (chars.length === 1) return chars;
        const bigrams = [];
        for (let i = 1; i < chars.length; i++) bigrams.push(chars[i - 1] + chars[i]);
        return bigrams;
      }
      return word.replace(/([a-z])ies$/, '$1y').replace(/([a-z])(?:ing|ed)$/, '$1')
        .replace(/([a-rt-z])s$/, '$1');
    });
}

function hostKey(host: string) {
  const value = host.trim().toLowerCase();
  const authority = value.replace(/^https?:\/\//, '').split(/[/?#]/)[0];
  // Bare hosts may use either HTTP default. Explicit schemes have only one default.
  const defaultPort = value.startsWith('https://') ? /:443$/
    : value.startsWith('http://') ? /:80$/ : /:(?:80|443)$/;
  return authority.replace(defaultPort, '').replace(/\.$/, '');
}

function features(c: CapabilityCandidate, hosts = c.allowedHosts ?? []) {
  const name = new Set(tokens(c.name));
  const terms = new Set([...name, ...tokens(c.description ?? ''), ...(c.tags ?? []).flatMap(tokens)]);
  const all = new Set(terms);
  for (const host of hosts) {
    const key = hostKey(host);
    if (key) all.add('host:' + key);
  }
  return { name, terms, all };
}

function jaccard(a: Set<string>, b: Set<string>) {
  let common = 0;
  for (const term of a) if (b.has(term)) common++;
  return common ? common / (a.size + b.size - common) : 0;
}

/** Advisory only. A shared endpoint alone conveys no evidence of the operation. */
export function findSimilarCapabilities(candidate: CapabilityCandidate, active: Iterable<Existing>) {
  const a = features(candidate);
  const matches = [];
  for (const c of active) {
    if (c.status !== 'active') continue;
    const b = features(c, c.allowedHosts ?? c.permissions?.netHttpsHosts);
    if (!jaccard(a.terms, b.terms)) continue;
    const score = Math.max(jaccard(a.name, b.name), jaccard(a.all, b.all));
    // Require at least as many shared features as unmatched features.
    if (score >= 0.5) matches.push({ capabilityId: c.id, name: c.name, score });
  }
  return matches.sort((a, b) => b.score - a.score ||
    (a.capabilityId < b.capabilityId ? -1 : a.capabilityId > b.capabilityId ? 1 : 0));
}

export function capabilityGuidance(candidate: CapabilityCandidate, active: Iterable<Existing>) {
  const similarCapabilities = findSimilarCapabilities(candidate, active);
  return {
    similarCapabilities,
    recommendation: similarCapabilities.length ? 'upgrade_or_repair_existing' as const : 'create_new' as const,
  };
}
