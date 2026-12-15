import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

const source = new URL('../app/folderArchive.ts', import.meta.url).href;
function evaluate(code) {
  return execFileSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--input-type=module', '-e', `import { archiveFolder } from ${JSON.stringify(source)}; ${code}`], { encoding: 'utf8' });
}

test('folder archive is readable by standard tar tooling with UTF-8, nested paths and identical basenames', () => {
  const bytes = evaluate(`
    const files = [['项目/甲/notes.txt','first'],['项目/乙/notes.txt','second'],['项目/'+ '长'.repeat(80)+'.txt','long'],['项目/empty.txt','']].map(([path,content])=> {
      const file = new File([content],path.split('/').pop()); Object.defineProperty(file,'webkitRelativePath',{value:path}); return file;
    });
    const archive = archiveFolder(files);
    console.log(Buffer.from(await archive.arrayBuffer()).toString('base64'));
  `).trim();
  const parsed = JSON.parse(execFileSync(process.env.O_TEST_PYTHON || 'python', ['-c', `import base64,io,json,sys,tarfile
with tarfile.open(fileobj=io.BytesIO(base64.b64decode(sys.stdin.read())),mode='r:') as archive:
 print(json.dumps({item.name:archive.extractfile(item).read().decode('utf-8') for item in archive}))`], { input: bytes, encoding: 'utf8' }));
  assert.deepEqual(parsed, { '项目/甲/notes.txt': 'first', '项目/乙/notes.txt': 'second', ['项目/'+'长'.repeat(80)+'.txt']: 'long', '项目/empty.txt': '' });
});

test('unsafe, missing or duplicate folder paths are rejected before uploading', () => {
  const result = JSON.parse(evaluate(`
    const invalid = [[''],['root/../escape'],['root/dir\\\\escape'],['root/a','root/a'],['root/a','other/b']];
    const failures = invalid.map(paths=>{try{archiveFolder(paths.map(path=>{const f=new File(['x'],'a');Object.defineProperty(f,'webkitRelativePath',{value:path});return f;}));return false;}catch{return true;}});
    console.log(JSON.stringify(failures));
  `));
  assert(result.every(Boolean));
});
