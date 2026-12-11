import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { gunzipSync } from 'node:zlib';
import { chromium, webkit } from 'playwright';

const originOverride=process.env.PAGES_URL;
const fixtures=JSON.parse(await readFile(new URL('./fixtures.json',import.meta.url),'utf8'));
const routes=new Map([
  ['/',['../../index.html','text/html; charset=utf-8']],
  ['/engine/sw-reader.zip',['../sw-reader.zip','application/zip']],
  ['/engine/runner.js',['../runner.js','application/javascript']],
  ['/engine/module3.mjs',['../module3.mjs','application/javascript']],
  ['/engine/module3.wasm',['../module3.wasm','application/wasm']],
]);
let server;
if(!originOverride){
  server=createServer(async(req,res)=>{
    const route=routes.get(req.url.split('?')[0]);
    if(!route){res.writeHead(404).end();return}
    try {
      const [path,type]=route;
      const contents=await readFile(new URL(path,import.meta.url));
      res.writeHead(200,{'Content-Type':type}).end(contents);
    } catch {
      res.writeHead(500).end();
    }
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
}
const origin=originOverride||'http://127.0.0.1:'+server.address().port+'/';
Object.assign(fixtures,JSON.parse(await readFile(new URL("./boundaries.json",import.meta.url),"utf8")));
const expected=[
  ['assembly-200','通过','通过','通过','实际安装 200 件'],
  ['assembly-100','通过','通过','通过','实际安装 100 件'],
  ['assembly-99','不通过','通过','不通过','实际安装 99 件'],
  ['single-part','不通过','通过','不通过','实际安装 1 件'],
  ['open-shell','不通过','不通过','不通过','未闭合'],
  ['nested-voids','不通过','不通过','不通过','无效 1'],
  ['surface-only','不通过','不通过','不通过','独立曲面'],
];
try{
  for(const browserType of [chromium,webkit]){
    const browser=await browserType.launch();
    try{
      const page=await browser.newPage(),errors=[],external=[];
      page.on('pageerror',e=>errors.push(e.message));
      page.on('request',r=>{if(/^https?:/.test(r.url()) && (new URL(r.url()).origin!==new URL(origin).origin || r.method()!=='GET'))external.push(r.url())});
      await page.goto(origin);
      await page.locator('#chooseStep').waitFor();
      await page.locator('#openStandards').click();
      assert.doesNotMatch(await page.locator('#standards').innerText(),/原生率|总装一致性/);
      await page.locator('#backAudit').click();
      const paired = await page.evaluate(() => {
        const sw = {
          hasSW:true, root:'assembly.SLDASM', swCount:100, swIssues:[], assemblyGeometry:[],
          rows:[{path:'part.SLDPRT', n:100, status:'pass', solids:1}],
          step:'assembly.step', stepDeclared:200,
        };
        const step = {solids:1, warnings:[], countWarnings:[], countStatus:'ready', installed:200, defects:[]};
        const result = evaluatePackage(sw,step);
        return {verdict:result.verdict, rules:result.rules.map(({key}) => key)};
      });
      assert.deepEqual(paired,{verdict:'pass', rules:['read','solid','count']});
      for(const [name,verdict,solid,count,detail] of expected){
        const buffer=gunzipSync(Buffer.from(fixtures[name+'.step'].gzipBase64,'base64'));
        await page.locator('#stepInput').setInputFiles({name:'test.step',mimeType:'application/octet-stream',buffer});
        await page.locator('#result').waitFor({timeout:120000});
        assert.equal(await page.locator('#verdict').textContent(),'交付审核'+verdict);
        assert.deepEqual(await page.locator('#rules .metric-value').allTextContents(),['通过',solid,count]);
        assert.ok((await page.locator('#summaryNote').textContent()).includes('缺少 SW'));
        assert.ok((await page.locator('#basisRows').innerText()).includes(detail));
        await page.waitForFunction(()=>!document.querySelector('#copyReport').disabled);
        assert.equal(await page.evaluate(()=>reportBlob?.type),'image/png');
        await page.locator('#again').click();
      }
      for(const [name,expectedVerdict,scope] of [['sw-only','不通过','缺少 STEP'],['both','不通过','均已提供']]){
        await page.locator('#archive').setInputFiles(new URL('./'+name+'.zip',import.meta.url).pathname);
        await page.locator('#result').waitFor({timeout:120000});
        assert.equal(await page.locator('#verdict').textContent(),'交付审核'+expectedVerdict);
        assert.ok((await page.locator('#summaryNote').textContent()).includes(scope));
        await page.locator('#evidence summary').click();
        await page.locator('#partRows tr').first().waitFor();
        assert.match(await page.locator('#partRows').innerText(),/无法唯一确定已保存的零件配置/);
        await page.locator('#again').click();
      }
      assert.deepEqual(errors,[]);assert.deepEqual(external,[]);
      console.log(browserType.name()+' passed STEP-only, SW-only, paired ZIP, report and review tests');
    }finally{await browser.close()}
  }
}finally{if(server)await new Promise(resolve=>server.close(resolve))}
