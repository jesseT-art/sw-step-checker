import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {copyFile,mkdir,mkdtemp,readFile,rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {gunzipSync} from 'node:zlib';
import {chromium,webkit} from 'playwright';

const asset=name=>new URL(name,import.meta.url);
const fixtures={...JSON.parse(await readFile(asset('./fixtures.json'),'utf8')),
                ...JSON.parse(await readFile(asset('./boundaries.json'),'utf8'))};
const stepBytes=name=>gunzipSync(Buffer.from(fixtures[name+'.step'].gzipBase64,'base64'));
const work=await mkdtemp(join(tmpdir(),'sw-page-test-'));
const zipped=join(work,'engine','qa');
const ruleKeys=['read','solid','count'];
const stateNames={pass:'通过',fail:'不通过',record:'仅记录'};

async function generateZips(){
  await mkdir(zipped,{recursive:true});
  await copyFile(asset('./fixtures.json'),join(zipped,'fixtures.json'));
  execFileSync('python3',[fileURLToPath(asset('./make-zip-tests.py'))],{cwd:work});
  // A broken top assembly must not hide a fully readable STEP included in the same ZIP.
  const program=`from zipfile import ZipFile, ZIP_DEFLATED
import sys
with ZipFile(sys.argv[1], 'w', ZIP_DEFLATED) as z:
    z.writestr('SW/broken.SLDASM', b'not a readable CAD assembly')
    z.writestr('Reference/assembly.step', sys.stdin.buffer.read())`;
  execFileSync('python3',['-c',program,join(zipped,'bad-assembly-good-step.zip')],{input:stepBytes('assembly-100')});
}

const routes=new Map([
  ['/',['../../index.html','text/html; charset=utf-8']],
  ['/engine/sw-reader.zip',['../sw-reader.zip','application/zip']],
  ['/engine/runner.js',['../runner.js','application/javascript']],
  ['/engine/module3.mjs',['../module3.mjs','application/javascript']],
  ['/engine/module3.wasm',['../module3.wasm','application/wasm']],
]);
let server;
async function getOrigin(){
  if(process.env.PAGES_URL)return process.env.PAGES_URL;
  server=createServer(async(req,res)=>{
    const route=routes.get(req.url.split('?')[0]);
    if(req.method!=='GET'||!route){res.writeHead(404).end();return}
    try{
      const [path,type]=route;
      res.writeHead(200,{'Content-Type':type}).end(await readFile(asset(path)));
    }catch{res.destroy()}
  });
  await new Promise((ok,no)=>{server.once('error',no);server.listen(0,'127.0.0.1',ok)});
  return 'http://127.0.0.1:'+server.address().port+'/';
}

async function readReport(page){
  await page.locator('#result').waitFor({timeout:120000});
  await page.waitForFunction(()=>reportBlob?.size>0&&!document.querySelector('#copyReport').disabled,null,{timeout:30000});
  return page.evaluate(async()=>{
    const png=new DataView(await reportBlob.arrayBuffer());
    return {title:document.querySelector('#verdict').textContent,scope:document.querySelector('#summaryNote').textContent,
      basis:document.querySelector('#basisRows').innerText,ruleKeys:latest.rules.map(rule=>rule.key),
      rules:latest.rules.map(rule=>rule.state),sources:latest.health.sources,verdict:latest.health.verdict,
      assembled:latest.rawHealth?.installed,defects:latest.rawHealth?.defects?.filter(d=>d.invalid).length,
      loose:latest.rawHealth?.loose,png:[reportBlob.type,png.getUint32(0),png.getUint32(16),png.getUint32(20)],
      cards:[...document.querySelectorAll('#rules [data-source]')].map(card=>({
        source:card.dataset.source,verdict:card.querySelector('.source-verdict').textContent,
        checks:[...card.querySelectorAll('[data-rule]')].map(row=>[row.dataset.rule,row.querySelector('.metric-value').textContent]),
      })),printed:window.reportLines.slice()};
  });
}

async function checkReport(page,expected){
  const r=await readReport(page);
  const verdict=Object.values(expected.sources).every(states=>!states.includes('fail'))?'pass':'fail';
  assert.equal(r.verdict,verdict,expected.name);
  assert.equal(r.title,'交付审核'+stateNames[verdict],expected.name);
  assert.deepEqual(r.ruleKeys,ruleKeys,expected.name);
  assert.deepEqual(r.png,['image/png',0x89504e47,3072,4096],expected.name);
  assert.ok(r.sources,expected.name+' has per-format verdicts');
  assert.deepEqual(r.sources.map(s=>s.source).sort(),Object.keys(expected.sources).sort(),expected.name);
  for(const {source,state,items} of r.sources){
    const wanted=expected.sources[source];
    assert.deepEqual(items.map(i=>i.key),ruleKeys,expected.name+' '+source);
    assert.deepEqual(items.map(i=>i.state),wanted,expected.name+' '+source);
    assert.equal(state,wanted.includes('fail')?'fail':'pass',expected.name+' '+source);
    const shown=r.cards.find(card=>card.source===source);
    assert.equal(shown?.verdict,stateNames[state],expected.name+' '+source+' card verdict');
    assert.deepEqual(shown.checks,items.map(item=>[item.key,stateNames[item.state]]),expected.name+' '+source+' card checks');
    const printed=r.printed.findIndex((text,index)=>text===source&&r.printed[index+1]===stateNames[state]);
    assert.ok(printed>=0,expected.name+' '+source+' printed');
    assert.equal(r.printed[printed+1],stateNames[state],expected.name+' '+source+' PNG verdict');
    const next=r.printed.findIndex((text,index)=>index>printed&&r.sources.some(s=>s.source===text));
    const lines=r.printed.slice(printed+2,next<0?undefined:next);
    for(const [i,label] of ['读取完整性','实体健康','安装零件数'].entries()){
      const index=lines.indexOf(label);
      assert.ok(index>=0,expected.name+' '+source+' '+label+' printed');
      assert.equal(lines[index+1],stateNames[wanted[i]],expected.name+' '+source+' '+label+' PNG state');
    }
    assert.ok(items.every(i=>typeof i.detail==='string'&&i.detail.trim()),expected.name+' '+source+' evidence');
  }
  if(expected.scope){assert.ok(r.scope.includes(expected.scope),expected.name+' '+r.scope);assert.ok(r.printed.includes(r.scope),expected.name+' PNG scope')}
  if(expected.number!==undefined)assert.equal(r.assembled,expected.number,expected.name);
  if(expected.invalid!==undefined)assert.equal(r.defects,expected.invalid,expected.name);
  if(expected.loose!==undefined)assert.equal(r.loose,expected.loose,expected.name);
  assert.doesNotMatch(r.basis+' '+r.printed.join(' '),/原生率|总装一致性|总装对应率|安装位姿配对/);
  return r;
}

const good=['pass','pass','pass'],under=['pass','pass','fail'],unhealthy=['pass','fail','fail'],broken=['fail','fail','fail'];
const stepCases=[
  ['assembly-200',good,{number:200}],['assembly-100',good,{number:100}],
  ['assembly-99',under,{number:99}],['single-part',under,{}],
  ['open-shell',unhealthy,{loose:true}],['nested-voids',unhealthy,{invalid:1}],['surface-only',unhealthy,{loose:true}],
];
async function checkBrowser(type,origin){
  const browser=await type.launch(type===chromium&&process.platform==='darwin'?{chromiumSandbox:true}:{});
  try{
    const page=await browser.newPage(),errors=[],external=[];
    page.on('pageerror',e=>errors.push(e.message));
    page.on('request',r=>{if(/^https?:/.test(r.url())&&(new URL(r.url()).origin!==new URL(origin).origin||r.method()!=='GET'))external.push(r.url())});
    await page.addInitScript(()=>{
      window.reportLines=[];
      const original=CanvasRenderingContext2D.prototype.fillText;
      CanvasRenderingContext2D.prototype.fillText=function(...args){
        if(this.canvas.width===3072&&this.canvas.height===4096)window.reportLines.push(String(args[0]));
        return original.apply(this,args);
      };
    });
    await page.goto(origin);
    await page.locator('#openStandards').click();
    assert.doesNotMatch(await page.locator('#standards').innerText(),/原生率|总装一致性/);
    await page.locator('#backAudit').click();
    const paired=await page.evaluate(()=>{
      const data={hasSW:true,root:'fixture.SLDASM',swCount:121,swIssues:[],assemblyGeometry:[],
        rows:[{path:'fixture.SLDPRT',n:121,status:'pass',solids:1}],step:'other.step',stepDeclared:99};
      const step={solids:10,warnings:[],countWarnings:[],countStatus:'ready',installed:99,defects:[]};
      return [false,true].map(exempt=>evaluatePackage({...data,countExempt:exempt},step).sources
        .map(item=>[item.source,item.state,item.items[2].state]));
    });
    assert.deepEqual(paired,[[['SW','pass','pass'],['STEP','fail','fail']],[['SW','pass','record'],['STEP','pass','record']]]);
    for(const [name,states,extra] of stepCases){
      await page.evaluate(()=>{window.reportLines=[]});
      await page.locator('#stepInput').setInputFiles({name:name+'.step',mimeType:'application/octet-stream',buffer:stepBytes(name)});
      await checkReport(page,{name,sources:{STEP:states},scope:'缺少 SW',...extra});
      await page.locator('#again').click();
    }
    for(const [name,sources,extra] of [
      ['sw-only',{SW:broken},{scope:'缺少 STEP'}],['both',{SW:broken,STEP:unhealthy},{invalid:1}],
      ['bad-assembly-good-step',{SW:broken,STEP:good},{number:100}],
    ]){
      await page.evaluate(()=>{window.reportLines=[]});
      await page.locator('#archive').setInputFiles(join(zipped,name+'.zip'));
      const result=await checkReport(page,{name,sources,...extra});
      if(name!=='bad-assembly-good-step'){
        await page.locator('#evidence summary').click();
        await page.locator('#partRows tr').first().waitFor();
        assert.match(await page.locator('#partRows').innerText(),/损坏件\.SLDPRT/i);
        assert.ok(result.sources.find(s=>s.source==='SW').items[0].detail.length>4);
      }
      await page.locator('#again').click();
    }
    for(const [name,states,extra] of [['assembly-99',['pass','pass','record'],{number:99}],['nested-voids',['pass','fail','record'],{invalid:1}]]){
      const exemption=page.locator('#countExempt');
      assert.equal(await exemption.isChecked(),false,name+' new audit reset');
      await exemption.check();
      await page.evaluate(()=>{window.reportLines=[]});
      await page.locator('#stepInput').setInputFiles({name:name+'.step',mimeType:'application/octet-stream',buffer:stepBytes(name)});
      const r=await checkReport(page,{name,sources:{STEP:states},scope:'缺少 SW',...extra});
      assert.ok(r.printed.some(s=>s.includes('仅记录')),name+' PNG quantity exemption');
      await page.locator('#again').click();
      assert.equal(await exemption.isChecked(),false,name+' exemption must reset');
    }
    assert.deepEqual(errors,[]);assert.deepEqual(external,[]);
    console.log(type.name()+' passed STEP, SW, mixed ZIP, PNG and boundaries');
  }finally{await browser.close()}
}
try{
  await generateZips();
  const origin=await getOrigin();
  for(const type of [chromium,webkit])await checkBrowser(type,origin);
}finally{
  if(server)await new Promise(ok=>server.close(ok));
  await rm(work,{recursive:true,force:true});
}
