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