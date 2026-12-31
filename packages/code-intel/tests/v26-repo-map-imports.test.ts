import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { repoMap } from '../src/repo-map.js';

async function mapWorkspace(files:Record<string,string>) {
  const root = await mkdtemp(join(tmpdir(),'repo-map-'));
  try {
    for (const [rel,text] of Object.entries(files)) {
      const file = join(root,rel);
      await mkdir(dirname(file),{recursive:true});
      await writeFile(file,text);
    }
    return await repoMap(root);
  } finally {
    await rm(root,{recursive:true,force:true});
  }
}

it('ranks a directory index by distinct importers and excludes self-imports',async()=>{
  const {files} = await mapWorkspace({
    'app.ts':"import './utils/'; import './utils/index.js';",
    'main.js':"import './utils/';",
    'utils.ts':'',
    'utils/index.ts':"import './';",
  });
  expect(files[0]).toMatchObject({relPath:'utils/index.ts',referencedByCount:2,rank:2});
  expect(files.find(f=>f.relPath==='utils.ts')?.referencedByCount).toBe(0);
});

it.each([
  ['app.ts','.', 'index.ts'],
  ['app.ts','./','index.ts'],
  ['src/main.js','./utils/','src/utils/index.ts'],
  ['app.ts','./utils/index.js','utils/index.ts'],
  ['app.ts','./helper.js','helper.ts'],
  ['app.ts','./helper.mjs','helper.mts'],
  ['app.ts','./helper.cjs','helper.cts'],
  ['app.ts','./sub','sub/index.ts'],
])('resolves %s importing %s to %s',async(entry,spec,target)=>{
  const {files} = await mapWorkspace({[entry]:`import '${spec}';`,[target]:''});
  expect(files[0]).toMatchObject({relPath:target,referencedByCount:1});
});

it('counts both root-relative Python import forms for helper.py',async()=>{
  const {files} = await mapWorkspace({
    'app.py':'from .helper import run',
    'main.py':'from . import helper',
    'helper.py':'def run(): pass',
  });
  expect(files[0]).toMatchObject({relPath:'helper.py',referencedByCount:2});
});
