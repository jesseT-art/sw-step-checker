import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { gunzipSync } from 'node:zlib';
import { chromium, webkit } from 'playwright';

const originOverride=process.env.PAGES_URL;
const fixtures=JSON.parse(await readFile(new URL('./fixtures.json',import.meta.url),'utf8'));
const routes=new Map([
  ['/',['../../index.html','text/html; charset=utf-8']],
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
const expected={
  'assembly-200':['STEP 健康检查通过','200件','0个',false],
  'assembly-199':['STEP 健康检查通过','199件','0个',false],
  'open-shell':['STEP 健康检查未通过','未统计','0个',false],
  'nested-voids':['STEP 健康检查未通过','未统计','1个',true],
};
try{
  for(const [type,names] of [[chromium,Object.keys(expected)],[webkit,['assembly-200','nested-voids']]]){
    const browser=await type.launch();
    try{
      const page=await browser.newPage();
      const problems=[];
      const unexpected=[];
      page.on('pageerror',error=>problems.push(error.message));
      page.on('request',request=>{
        const url=new URL(request.url());
        if(/^https?:$/.test(url.protocol)&&(url.origin!==new URL(origin).origin||request.method()!=='GET')){
          unexpected.push(request.method()+' '+url.origin);
        }
      });
      await page.addInitScript(()=>{
        const BrowserWorker=window.Worker;
        window.geometryStarts=0;
        window.Worker=class extends BrowserWorker{
          constructor(url, options){
            super(url, options);
            if(String(url).includes('/engine/runner.js')) window.geometryStarts++;
          }
        };
      });
      await page.goto(origin);
      await page.locator('#chooseStep').waitFor();
      let completed=0;
      for(const name of [...names,names[0]]){
        const [verdict,count,invalid,hasRows]=expected[name];
        await page.locator('#stepInput').setInputFiles({name:'assembly.step',mimeType:'application/octet-stream',
          buffer:gunzipSync(Buffer.from(fixtures[name+'.step'].gzipBase64,'base64'))});
        await page.locator('#result').waitFor({timeout:120000});
        assert.equal(await page.locator('#verdict').textContent(),verdict,name);
        const values=await page.locator('#rules .metric-value').allTextContents();
        assert.deepEqual(values.slice(2),[count,invalid],name);
        assert.equal(await page.locator('#invalidPanel').isVisible(),hasRows,name);
        if(hasRows)assert.match(await page.locator('#invalidRows').textContent(),/solid_0001/);
        completed++;
        assert.equal(await page.evaluate(()=>window.geometryStarts),Math.min(completed,names.length));
        await page.locator('#again').click();
        console.log(type.name(),name,verdict,count,invalid);
      }
      assert.deepEqual(problems,[]);
      assert.deepEqual(unexpected,[]);
    }finally{await browser.close()}
  }
}finally{if(server)await new Promise(resolve=>server.close(resolve))}
