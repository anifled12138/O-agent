import { expect, it } from 'vitest';
import { scriptOutline } from '../src/outline.js';
import { rustOutline } from '../src/structured.js';

it('preserves Rust lifetimes in function, struct, impl and method signatures',()=>{
  const out = rustOutline(`pub fn merge<'a, 'b>(left: &'a str, right: &'b str) -> &'a str { left }
pub struct Slice<'a, 'b> { a: &'a str, b: &'b str }
impl<'a, 'b> Slice<'a, 'b> { pub fn first(&self) -> &'a str { self.a } }`);
  expect(out.symbols).toEqual([
    {kind:'fn',name:'merge',line:1,signature:"pub fn merge<'a, 'b>(left: &'a str, right: &'b str) -> &'a str"},
    {kind:'struct',name:'Slice',line:2,signature:"pub struct Slice<'a, 'b>"},
    {kind:'impl',name:'Slice',line:3,signature:"impl<'a, 'b> Slice<'a, 'b>"},
    {kind:'fn',name:'first',line:3,containerName:'Slice',signature:"pub fn first(&self) -> &'a str"},
  ]);
});

it.each(["'{'","'}'",String.raw`'\''`,String.raw`'\u{007D}'`,"b'{'",String.raw`b'\x7d'`])(
  'masks %s without changing Rust scope or line numbers',literal=>{
    const type = literal.startsWith('b') ? 'u8' : 'char';
    const out = rustOutline(`struct Marker<const C: ${type} = ${literal}>;
impl Marker {
  fn value() -> ${type} { ${literal} }
  fn next() {}
}
fn outside() {}`);
    expect(out.symbols).toEqual([
      {kind:'struct',name:'Marker',line:1,signature:`struct Marker<const C: ${type} = >`},
      {kind:'impl',name:'Marker',line:2,signature:'impl Marker'},
      {kind:'fn',name:'value',line:3,containerName:'Marker',signature:`fn value() -> ${type}`},
      {kind:'fn',name:'next',line:4,containerName:'Marker',signature:'fn next()'},
      {kind:'fn',name:'outside',line:6,signature:'fn outside()'},
    ]);
  });

it('ends compact headers at the body brace and keeps only visible methods',()=>{
  const out = scriptOutline('api.ts',`class A{run(){}}
interface B{id:string}
class Empty{}
interface Port<T extends {id:string}>{send(item:T):void}
class Hidden{private hide(){} protected skip(){} #field=1; #secret(){}}`);
  expect(out.symbols).toEqual([
    {kind:'class',name:'A',line:1,signature:'class A'},
    {kind:'method',name:'run',line:1,containerName:'A',signature:'run()'},
    {kind:'interface',name:'B',line:2,signature:'interface B'},
    {kind:'class',name:'Empty',line:3,signature:'class Empty'},
    {kind:'interface',name:'Port',line:4,signature:'interface Port<T extends {id:string}>'},
    {kind:'method',name:'send',line:4,containerName:'Port',signature:'send(item:T):void'},
    {kind:'class',name:'Hidden',line:5,signature:'class Hidden'},
  ]);
});

it.each(['entry.ts','entry.js'])('tracks literal dynamic imports at any depth in %s',file=>{
  const out = scriptOutline(file,`const legacy = require('./legacy.js');
const m = await import('./lazy.js');
async function load(expr) {
  const local = await import('./helper.js');
  await import(expr);
  return import(\`./\${expr}.js\`);
}`);
  expect(out.imports).toEqual(new Set(['./legacy.js','./lazy.js','./helper.js']));
  expect(out.symbols.map(s=>[s.name,s.line])).toEqual([['legacy',1],['m',2],['load',3]]);
});
