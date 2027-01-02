import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MODELS_DEV_API_URL = process.env.MODELS_DEV_API_URL || 'https://models.dev/api.json';

const PREFERRED_PROVIDERS = [
  'openai',
  'anthropic',
  'google',
  'deepseek',
  'xai',
  'mistral',
  'zhipuai',
  'zhipuai-coding-plan',
  'minimax',
  'minimax-cn',
  'moonshotai',
  'moonshotai-cn',
  'alibaba',
  'alibaba-cn',
  'volcengine',
  'bytedance',
  'siliconflow',
  'siliconflow-cn',
  'openrouter',
];

function extractEntry(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const ctx = raw.limit?.context;
  const maxOut = raw.limit?.output;
  const entry = {};
  if (typeof ctx === 'number' && Number.isSafeInteger(ctx) && ctx > 0) entry.c = ctx;
  if (typeof maxOut === 'number' && Number.isSafeInteger(maxOut) && maxOut > 0) entry.o = maxOut;
  const inputs = Array.isArray(raw.modalities?.input) ? raw.modalities.input : [];
  if (inputs.includes('image')) entry.v = 1;
  if (raw.reasoning === true) entry.r = 1;
  if (raw.tool_call === true) entry.t = 1;
  return Object.keys(entry).length > 0 ? entry : undefined;
}

function compactModelsDev(data) {
  const models = {};
  const bareFallbacks = new Map();
  const preferredSet = new Set(PREFERRED_PROVIDERS);

  const ingest = (pKey, pVal) => {
    const map = pVal?.models;
    if (!map || typeof map !== 'object') return;
    for (const [mKey, raw] of Object.entries(map)) {
      const id = (typeof raw?.id === 'string' && raw.id.trim() ? raw.id : mKey).trim().toLowerCase();
      if (!id) continue;
      const entry = extractEntry(raw);
      if (!entry) continue;
      if (!models[id]) models[id] = entry;
      const slash = id.lastIndexOf('/');
      if (slash !== -1) {
        const bare = id.slice(slash + 1).trim();
        if (bare && !bareFallbacks.has(bare)) bareFallbacks.set(bare, entry);
      }
    }
  };

  for (const pKey of PREFERRED_PROVIDERS) {
    if (data[pKey]) ingest(pKey, data[pKey]);
  }
  for (const [pKey, pVal] of Object.entries(data)) {
    if (!preferredSet.has(pKey)) ingest(pKey, pVal);
  }
  for (const [bare, entry] of bareFallbacks.entries()) {
    if (!models[bare]) models[bare] = entry;
  }

  return {
    source: MODELS_DEV_API_URL,
    updatedAt: new Date().toISOString(),
    models,
  };
}

async function main() {
  const res = await fetch(MODELS_DEV_API_URL, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${MODELS_DEV_API_URL}`);
  const raw = await res.json();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Unexpected payload from models.dev');
  }
  const snapshot = compactModelsDev(raw);
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const outPath = resolve(__dirname, '../src/catalog/models-dev-snapshot.json');
  await mkdir(dirname(outPath), { recursive: true });
  const text = JSON.stringify(snapshot);
  await writeFile(outPath, text, 'utf8');
  console.log(
    `Updated ${outPath}: ${Object.keys(snapshot.models).length} models (${(text.length / 1024).toFixed(1)} KB)`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
