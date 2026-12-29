// Serialize one checked-in example for the portable import API.
import { readFile } from 'node:fs/promises';

const name = process.argv[2];
if (!name || !/^[a-z][a-z0-9.-]*$/.test(name)) throw Error('Pass an example directory name');
const root = new URL('./' + name + '/', import.meta.url);
const read = entry => readFile(new URL(entry, root), 'utf8');
const manifest = JSON.parse(await read('plugin.json'));
const files = {};
for (const entry of [
  ...manifest.tools.map(tool => tool.entry),
  ...(manifest.skills ?? []),
  ...(manifest.uiPanels ?? []).map(panel => panel.entry),
]) {
  if (!/^(tools|skills|ui)\/[a-z0-9-]+\.(js|md|html)$/.test(entry)) throw Error('Unexpected example asset');
  files[entry] = await read(entry);
}
console.log(JSON.stringify({ format: 'o-agent-plugin-bundle/v2', exportedAt: new Date().toISOString(), manifest, files }));
