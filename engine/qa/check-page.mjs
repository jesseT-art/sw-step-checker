// Offline-first Module 3 browser tests. Only synthetic models from this repository.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {createServer} from 'node:http';
import {readFileSync as read} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {gunzipSync} from 'node:zlib';
const {chromium,webkit}=createRequire(import.meta.url)('playwright');
const local=name=>fileURLToPath(new URL(name,import.meta.url));
const fixtures=Object.assign({}, ...['fixtures','boundaries'].map(name=>JSON.parse(read(local('./'+name+'.json')))));
const step=name=>gunzipSync(Buffer.from(fixtures[name+'.step'].gzipBase64,'base64'));
const file=(name,buffer)=>({name,buffer,mimeType:'application/octet-stream'});
const archive=(validStep)=>file('delivery.zip',execFileSync('python3',['-c',[
  'import io,sys,zipfile',
  'out=io.BytesIO()',
  'with zipfile.ZipFile(out,"w",compression=zipfile.ZIP_DEFLATED) as z:',
  ' z.writestr("package/step/main.stp",sys.stdin.buffer.read())',
  ' z.writestr("package/cad/missing.SLDASM",b"fixture without an assembly tree")',
  'sys.stdout.buffer.write(out.getvalue())'
].join('\n')],{input:validStep}));
function standalone(mode) {
  const solid=mode==='mixed';
  const label=mode==='wire'?'wire-33':'point-45';
  const test=step('single-part').toString('latin1')
   .replace("ADVANCED_BREP_SHAPE_REPRESENTATION('',(#11,#15)","SHAPE_REPRESENTATION('',(#11"+(solid?',#15':'')+(mode==='empty'?'':',#9908')+')')
   .replaceAll('Open CASCADE STEP translator 7.9 4',label)
   .replace('ENDSEC;\nEND-ISO',"#9901=CARTESIAN_POINT('one',(1.,1.,1.));\n"+
     "#9902=CARTESIAN_POINT('two',(2.,2.,2.));\n#9903=POLYLINE('line',(#9901,#9902));\n"+
     (mode==='empty'?'':mode==='wire'?"#9908=GEOMETRIC_CURVE_SET('wire',(#9903));\n":"#9908=GEOMETRIC_SET('point',(#9901));\n")+
     'ENDSEC;\nEND-ISO');
  return Buffer.from(test,'latin1');
}
const entry=read(local('../../index.html'));
const resources=new Set([...entry.toString().matchAll(/"file":"([-a-zA-Z0-9.]+\.bin)"/g)].map(m=>'engine/assets/'+m[1]));
assert.ok(resources.size>0,'no reader assets in page');
const server=createServer((req,res)=>{
  const path=req.url.split('?')[0].slice(1);
  if(req.method!=='GET'||path&&!resources.has(path))return res.writeHead(404).end();
  res.setHeader('Content-Type',path?'application/octet-stream':'text/html; charset=UTF-8');
  res.end(path?read(local('../../'+path)):entry);
});
async function run(type,root) {
  const browser=await type.launch(type===chromium && process.platform==='darwin'?{chromiumSandbox:true}:{});
  try {
    const context=await browser.newContext({viewport:{width:1280,height:860}});
    const page=await context.newPage(),errors=[],loaded=new Set();
    page.setDefaultTimeout(90000);
    page.on('pageerror',e=>errors.push(e.message));
    await page.route(/^https?:/,r=>{
      const req=r.request(),path=req.url().slice(root.length);
      if(!req.url().startsWith(root)||req.method()!=='GET'||req.postData()||path&&!resources.has(path)){
        errors.push('unexpected request '+req.method());return r.abort();
      }
      if(path)loaded.add(path);return r.continue();
    });
    await page.goto(root);
    await page.waitForFunction(()=>document.querySelector('.local')?.textContent==='仅在本机处理');
    assert.equal(loaded.size,resources.size);
    await page.route(/^https?:/,r=>{errors.push('unexpected model request');return r.abort()});
    await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:t=>{window.localCopy=t;}}}));
    await page.locator('#navRules').click();
    await page.getByText('模块三验收标准',{exact:true}).waitFor();
    await page.locator('#backToAudit').click();
    const input=page.locator('#fileInput');
    async function reset(){if(await page.locator('#clearButton').isVisible())await page.locator('#clearButton').click()}
    async function wait(){
      await page.waitForFunction(()=>document.querySelector('#progressText').textContent==='读取完成'||!document.querySelector('#errorText').hidden);
      assert.equal(await page.locator('#errorText').textContent(),'');
    }
    const status=()=>page.locator('#outcomeTitle').textContent();
    const part=page.locator('[data-kind="step"]');
    async function runStep(id,bytes,counts,ok,gallery=0) {
      await reset();await input.setInputFiles(file(id+'.step',bytes));await wait();
      assert.equal(await status(),ok?'通过':'不通过',id);
      assert.equal(await page.locator('[data-kind="sw"] .state-tag').textContent(),'未提供');
      const nums=await part.locator('[data-measure],[data-invalid]').allTextContents();
      assert.deepEqual(nums.map(s=>s.replace(/[,件个\s]/g,'')),counts.map(String),id);
      assert.equal(await part.locator('.part-picture').count(),gallery,id);
      if(gallery){
        await part.locator('.jump-parts').click();
        const img=part.locator('.part-zoom img');
        await img.evaluate(el=>el.decode());
        assert.ok((await img.evaluate(el=>el.naturalWidth))>=256);
        const name=await part.locator('.part-name:visible').last().textContent();
        assert.ok(name.trim());
        await img.click();
        assert.equal(await page.locator('#zoomTitle').textContent(),name);
        await page.keyboard.press('Escape');
        assert.ok(await page.locator('#zoomDialog').isHidden());
        await part.locator('.finding-head .text-btn').click();
        assert.ok((await page.evaluate(()=>window.localCopy)).includes(name));
      }
    }
    for(const n of [20,99,100,199,200])await runStep('asm-'+n,step('assembly-'+n),[n,0,n,0],n>=100);
    for(const n of ['surface-only','open-shell'])await runStep(n,step(n),[1,1,0,0],false,1);
    await runStep('nested',step('nested-voids'),[1,0,1,1],false,1);
    for(const mode of ['point','wire','mixed']) {
      await runStep(mode,standalone(mode),[1,1,0,0],false,1);
      assert.equal(await part.locator('.part-picture .part-name').textContent(),mode==='wire'?'wire-33':'point-45');
    }
    await runStep('empty',standalone('empty'),[1,0,0,0],false);
    await runStep('cut',step('assembly-100').subarray(0,140),['—','—','—','—'],false);
    await reset();await page.locator('#archiveInput').setInputFiles(archive(step('assembly-100')));await wait();
    assert.equal(await status(),'不通过');
    assert.equal(await part.locator('.state-tag').textContent(),'通过');
    assert.equal(await page.locator('[data-kind="sw"] .state-tag').textContent(),'不通过');
    await reset();await input.setInputFiles([file('one.step',step('assembly-100')),file('two.stp',step('assembly-99'))]);
    for(const [name,state] of [['two.stp','不通过'],['one.step','通过']]){
      if(name==='one.step')await page.locator('#chooseAgain').click();
      await page.locator('select[data-key="step"]').selectOption(name);
      await page.locator('#confirmChoice').click();await wait();assert.equal(await status(),state);
    }
    await reset();await input.setInputFiles(file('restart.stp',step('assembly-100')));
    await page.locator('#cancelButton').click();
    assert.ok(await page.locator('#outcome').isHidden());
    await page.locator('#retryButton').click();await wait();assert.equal(await status(),'通过');
    await page.setViewportSize({width:360,height:720});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth));
    assert.deepEqual(errors,[]);
    console.log(type.name(),'OK. Both formats, threshold, invalid geometry, names, previews, copy, selections, cancel and retry.');
  }finally{await browser.close()}
}
try {
  await new Promise(ok=>server.listen(0,'127.0.0.1',ok));
  for(const type of [chromium,webkit])await run(type,'http://127.0.0.1:'+server.address().port+'/');
}finally{server.close()}
