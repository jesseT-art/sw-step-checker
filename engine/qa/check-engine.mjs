import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import createEngine from '../module3.mjs';

const cases=JSON.parse(await readFile(new URL('./fixtures.json',import.meta.url),'utf8'));
const wasmBinary=await readFile(new URL('../module3.wasm',import.meta.url));
for(const [name,fixture] of Object.entries(cases)){
  const engine=await createEngine({wasmBinary,print(){},printErr(){}});
  engine.FS.mkdir('/audit');
  engine.FS.writeFile('/audit/input.step',gunzipSync(Buffer.from(fixture.gzipBase64,'base64')));
  const data=JSON.parse(engine.module3());
  assert.equal(data.error,undefined,`${name}: ${JSON.stringify(data)}`);
  const {healthStatus,solids,loose,countStatus,occurrences}=data;
  const invalid=data.defects.filter(row=>row.invalid).length;
  assert.deepEqual({healthStatus,solids,loose,countStatus,occurrences,invalid},fixture.expected,name);
  console.log(name,healthStatus,solids,countStatus,occurrences,invalid);
}
const fixture=Object.values(cases).find(entry=>entry.expected.occurrences===20);
assert.ok(fixture,'20-installation assembly fixture');
const original=gunzipSync(Buffer.from(fixture.gzipBase64,'base64')).toString();
const boundary=original.lastIndexOf('ENDSEC;');
assert.ok(boundary>0);
const blocks=[Buffer.from(original.slice(0,boundary))];
for(let batch=0;batch<200;batch++){
  const lines=[];
  for(let i=0;i<10000;i++){
    lines.push('#'+(10000+batch*10000+i)+"=APPLICATION_CONTEXT('test');\n");
  }
  blocks.push(Buffer.from(lines.join('')));
}
blocks.push(Buffer.from(original.slice(boundary)));
const large=await createEngine({wasmBinary,print(){},printErr(){}});
large.FS.mkdir('/audit');
large.FS.writeFile('/audit/input.step',Buffer.concat(blocks),{canOwn:true});
const result=JSON.parse(large.module3());
assert.equal(result.healthStatus,'pass',JSON.stringify(result));
assert.equal(result.countStatus,'ready');
assert.equal(result.occurrences,20);
assert.equal(result.solids,fixture.expected.solids);
assert.deepEqual(result.defects,[]);
console.log('Over two million records: all 20 installations accounted for');
