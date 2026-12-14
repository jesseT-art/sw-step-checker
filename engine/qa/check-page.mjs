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
// Synthetic SW-like streams exercise display placement and saved-picture
// fallback without shipping a customer's drawing or requiring SolidWorks.
function display(name,flat=false) {
  return file(name,execFileSync('python3',['-c',[
    'import struct,sys,zlib',
    'def words(*v):return struct.pack("<%dI"%len(v),*v)',
    'def stream(label,buf):',
    ' key=bytes((c>>4)|((c&15)<<4) for c in label.encode("ascii"))',
    ' packed=zlib.compress(buf)[2:-4]',
    ' return bytes.fromhex("14000600080000000000")+words(zlib.crc32(buf),len(packed),len(buf),len(key))+key+packed',
    'def desc(size,kind,count,values):return words(size,kind,2,count)+values',
    'vertices=struct.pack("<12f",0,0,0, 7,0,0, 0,3,0, 0,0,2)',
    'face=desc(4,8,1,words(4))+desc(12,100,4,vertices)+desc(12,100,0,b"")+desc(4,8,0,b"")+desc(4,8,1,words(6))+desc(1,8,0,b"")',
    'def chunk(k,v):return struct.pack(">I",len(v))+k+v+struct.pack(">I",zlib.crc32(k+v))',
    'png=bytes.fromhex("89504e470d0a1a0a")+chunk(b"IHDR",struct.pack(">IIBBBBB",2,2,8,2,0,0,0))+chunk(b"IDAT",zlib.compress(bytes.fromhex("001230600070ff00224466aabbcc")))+chunk(b"IEND",b"")',
    'def label(v):return bytes.fromhex("fffeff")+bytes([len(v)])+v.encode("utf-16le")',
    'def paint(r,g,b):return label("defaultplastic")+bytes([2,r,g,b,0])+struct.pack("<9f",1,0,0,0,1,0,0,0,1)+bytes(40)+label("graphics/color.p2m")',
    'if sys.argv[1]=="assembly":',
    ' refs="".join(f\'<swReference swName="block" swReferenceNumber="{i}" swModelRef="2" swTransform="1 0 0 0 0 1 0 0 0 0 1 0 {x} 0 0 1"/>\' for i,x in enumerate([0,12],1))',
    ' xml=f\'<root><swConfiguration swName="main" swModelRef="1"/><swFile id="a" swDocType="ASSEMBLY"/><swFile id="b" swDocType="PART"/><swModel id="1" swFileRef="a">{refs}</swModel><swModel id="2" swFileRef="b"/></root>\'',
    ' data=stream("SWXMLContents/CompInstanceTree",xml.encode())+stream("Contents/DisplayLists",label("block-1@main")+label("block.sldprt")+face+paint(0,80,240)+label("block-2@main")+label("block.sldprt")+paint(0,190,40))+stream("PreviewPNG",png)',
    'else:data=stream("PreviewPNG",png) if sys.argv[1]=="flat" else stream("Contents/DisplayLists",face+paint(0,80,240))',
    'sys.stdout.buffer.write(data)'
  ].join('\n'),flat?'flat':name.endsWith('SLDASM')?'assembly':'mesh']));
}
// An unreferenced RGB record must not color anything. A face-specific
// colour overrides the solid style, including on repeated placements.
function withStyles(bytes, targets=[[15,'1.,0.,0.'],[17,'0.,1.,0.'],[137,'0.,1.,0.']]){
  const list=["#9088=COLOUR_RGB('unused',0.,0.,1.);"];
  for(const [i,[id,rgb]] of targets.entries()){
    const k=9100+i*10;
    list.push("#"+k+"=COLOUR_RGB('colour',"+rgb+");",
      "#"+(k+1)+"=FILL_AREA_STYLE_COLOUR('',#"+k+");",
      "#"+(k+2)+"=FILL_AREA_STYLE('',(#"+(k+1)+"));",
      "#"+(k+3)+"=SURFACE_STYLE_FILL_AREA(#"+(k+2)+");",
      "#"+(k+4)+"=SURFACE_SIDE_STYLE('',(#"+(k+3)+"));",
      "#"+(k+5)+"=SURFACE_STYLE_USAGE(.BOTH.,#"+(k+4)+");",
      "#"+(k+6)+"=PRESENTATION_STYLE_ASSIGNMENT((#"+(k+5)+"));",
      "#"+(k+7)+"=STYLED_ITEM('',(#"+(k+6)+"),#"+id+");");
  }
  return Buffer.from(bytes.toString('latin1').replace('ENDSEC;\nEND-ISO',list.join('\n')+'\nENDSEC;\nEND-ISO'),'latin1');
}
async function hues(locator){
  return locator.evaluate(async image=>{
    await image.decode();
    const c=document.createElement('canvas');c.width=320;c.height=240;
    const ctx=c.getContext('2d');ctx.drawImage(image,0,0,c.width,c.height);
    const p=ctx.getImageData(0,0,c.width,c.height).data,colors=[0,0,0];
    for(let i=0;i<p.length;i+=4)for(let j=0;j<3;j++)
      if(p[i+j]>50+Math.max(p[i+(j+1)%3],p[i+(j+2)%3]))colors[j]++;
    return colors;
  });
}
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
    assert.ok(![...loaded].some(s=>/occWasm|verifyWasm/.test(s)));
    await page.evaluate(()=>{
      const read=window.readPackage;
      window.testRuns=0;
      window.readPackage=(files,opts)=>{
        if(!opts.previewOnly)window.testRuns++;
        return read(files,opts).then(x=>{window.latest=x.sources;return x;});
      };
    });
    await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:t=>{window.localCopy=t;}}}));
    await page.locator('#navRules').click();
    await page.getByText('STEP 模块三验收标准',{exact:true}).waitFor();
    await page.locator('#backToAudit').click();
    assert.deepEqual(await page.locator('#fileButton,#archiveButton,#folderButton').evaluateAll(buttons=>
      buttons.map(b=>[b.id,b.classList.contains('primary')])),[['archiveButton',true],['folderButton',false],['fileButton',false]]);
    for(const width of [360,1280]){
      await page.setViewportSize({width,height:860});
      const strip=await page.locator('#fileButton,#archiveButton,#folderButton').evaluateAll(buttons=>buttons.map(b=>{
        const {x,y,width}=b.getBoundingClientRect();
        return {x,y,width,fill:getComputedStyle(b).backgroundColor,ok:b.scrollWidth<=b.clientWidth+1};
      }));
      assert.ok(strip.every((b,i)=>b.ok && b.x>=0 && b.x+b.width<=width && Math.abs(b.y-strip[0].y)<1 && (!i||b.x>strip[i-1].x)),JSON.stringify(strip));
      assert.notEqual(strip[0].fill,strip[1].fill);assert.equal(strip[1].fill,strip[2].fill);
    }
    for(const kind of ['archive','folder','file']){
      const [picker]=await Promise.all([page.waitForEvent('filechooser'),page.locator('#'+kind+'Button').click()]);
      assert.equal(await picker.element().getAttribute('id'),kind+'Input');
    }
    const input=page.locator('#fileInput');
    async function reset(){if(await page.locator('#clearButton').isVisible())await page.locator('#clearButton').click()}
    async function wait(){
      await page.waitForFunction(()=>document.querySelector('#progressText').textContent==='读取完成'||!document.querySelector('#errorText').hidden);
      assert.equal(await page.locator('#errorText').textContent(),'');
    }
    const part=page.locator('#stepAudit');
    const status=async()=> (await part.locator('.check-row .check').first().textContent()).split(' · ').pop();
    const sw=page.locator('[data-kind="sw"]');
    const main=page.locator('[data-kind="step"]');
    async function fourViews(card) {
      await card.locator('.figure.has-image').nth(3).waitFor({timeout:12000});
      const imgs=card.locator('.figure img');
      assert.equal(await imgs.count(),4);
      assert.deepEqual(await imgs.evaluateAll(a=>a.map(img=>img.closest('figure').dataset.view)),['iso','front','top','left']);
      assert.ok(await imgs.evaluateAll(a=>a.every(img=>img.naturalWidth>=960&&img.naturalHeight>=680)));
    }
    const cached=display('saved.sldprt',true),mesh=display('sample.SLDPRT');
    await input.setInputFiles(mesh);await wait();
    assert.ok(await part.isHidden());assert.ok(await main.isHidden());
    assert.equal(await sw.locator('.state-tag').textContent(),'仅预览');
    assert.equal(await page.locator('#outcomeTitle').textContent(),'仅预览 SW');
    assert.equal(await sw.locator('.measure,.check,.part-picture').count(),0);
    assert.equal(await page.evaluate(()=>ModuleThree.overall(window.latest)),null);
    await fourViews(sw);
    assert.equal(await sw.locator('.figure img').evaluateAll(a=>{
      const c=document.createElement('canvas');c.width=90;c.height=72;
      const ctx=c.getContext('2d');
      return new Set(a.map(img=>{ctx.drawImage(img,0,0,90,72);return c.toDataURL()})).size;
    }),4);
    assert.ok(![...loaded].some(s=>/occWasm|verifyWasm/.test(s)));
    await sw.locator('button[data-view="iso"]').click();
    await page.keyboard.press('ArrowLeft');assert.match(await page.locator('#zoomTitle').textContent(),/左视图/);
    await page.keyboard.press('Escape');
    await reset();await input.setInputFiles(display('main.SLDASM'));await wait();
    await fourViews(sw);
    // Two disjoint placements of one stored mesh, with no separate part file.
    const columns=await sw.locator('figure[data-view="front"] img').evaluate(img=>{
      const c=document.createElement('canvas');c.width=200;c.height=150;
      const ctx=c.getContext('2d');ctx.drawImage(img,0,0,c.width,c.height);
      const pixels=ctx.getImageData(0,0,c.width,c.height).data,columns=[false,false,false];
      for(let x=0;x<c.width;x++)for(let y=0;y<c.height;y++)if(pixels[(y*c.width+x)*4]<225)
        columns[x<90?0:x>=110?2:1]=true;
      return columns;
    });
    assert.deepEqual(columns,[true,false,true]);
    const swColors=await hues(sw.locator('figure[data-view=front] img'));
    assert.ok(swColors[1]>50 && swColors[2]>50 && !swColors[0],String(swColors));
    await sw.locator('.sw-original').click();
    assert.match(await page.locator('#zoomTitle').textContent(),/文件内保存/);
    assert.equal(await page.locator('#zoomImage').evaluate(async i=>{await i.decode();return i.naturalWidth;}),2);
    await page.keyboard.press('Escape');
    await reset();await input.setInputFiles([mesh,cached,file('sample.stp',step('assembly-100'))]);await wait();
    assert.equal(await status(),'通过');
    await fourViews(sw);await fourViews(main);
    assert.ok(await sw.locator('.sw-original').isHidden());
    assert.deepEqual(await hues(main.locator('figure[data-view=iso] img')),[0,0,0]);
    assert.match(await main.locator('.preview-caption').textContent(),/灰色/);
    assert.match(await sw.locator('.preview-caption').textContent(),/SW 文件配色/);
    assert.equal(loaded.size,resources.size);
    await page.route(/^https?:/,r=>{errors.push('unexpected model request');return r.abort()});
    await sw.locator('button[data-view="front"]').click();
    assert.equal(await page.locator('#zoomDialog img:visible').count(),2);
    assert.match(await page.locator('#zoomTitle').textContent(),/主视图/);
    await page.keyboard.press('ArrowRight');assert.match(await page.locator('#zoomTitle').textContent(),/俯视图/);
    await page.locator('#zoomModes [data-mode="step"]').click();
    assert.equal(await page.locator('#zoomDialog img:visible').count(),1);
    assert.match(await page.locator('#zoomTitle').textContent(),/STEP/);
    await page.locator('#zoomModes [data-mode="both"]').click();
    await page.setViewportSize({width:360,height:720});
    assert.ok(await page.locator('#zoomDialog').evaluate(e=>e.scrollWidth<=e.clientWidth+1));
    await page.setViewportSize({width:1280,height:860});
    await page.keyboard.press('Escape');
    const runs=await page.evaluate(()=>window.testRuns);
    const stepImages=await main.locator('img').evaluateAll(a=>a.map(x=>x.src));
    await page.locator('#swPreviewSelect').selectOption('saved.sldprt');
    await sw.locator('button[data-view="saved"]:enabled').waitFor({timeout:15000});
    assert.equal(await sw.locator('img').count(),1);
    assert.match(await sw.locator('.preview-caption').textContent(),/未能生成三视图/);
    assert.equal(await status(),'通过');
    await page.locator('#swPreviewSelect').selectOption('sample.SLDPRT');await fourViews(sw);
    assert.equal(await page.evaluate(()=>window.testRuns),runs);
    assert.deepEqual(await main.locator('img').evaluateAll(a=>a.map(x=>x.src)),stepImages);
    console.log(type.name(),'SW preview only, matched cameras, synchronized zoom and cached image fallback OK');
    async function runStep(id,bytes,counts,ok,gallery=0) {
      await reset();await input.setInputFiles(file(id+'.step',bytes));await wait();
      assert.equal(await status(),ok?'通过':'不通过',id);
      assert.ok(await sw.isHidden());
      const nums=await Promise.all(['[data-measure=total]','[data-measure=nonSolid]','[data-measure=solid]','[data-invalid]'].map(q=>part.locator(q).textContent()));
      assert.deepEqual(nums.map(s=>s.replace(/[,件个\s]/g,'')),counts.map(String),id);
      assert.equal(await part.locator('.part-picture').count(),gallery,id);
      if(gallery){
        await part.locator('.jump-parts').click();
        const img=part.locator('.part-zoom img');
        await img.evaluate(el=>el.decode());
        assert.ok((await img.evaluate(el=>el.naturalWidth))>=256);
        const name=await part.locator('.part-name:visible').last().textContent();
        assert.ok(name.trim());
        await part.locator('.part-zoom').first().click();
        assert.equal(await page.locator('#zoomTitle').textContent(),name);
        await page.keyboard.press('Escape');
        assert.ok(await page.locator('#zoomDialog').isHidden());
        await part.locator('.finding-head .text-btn').click();
        assert.ok((await page.evaluate(()=>window.localCopy)).includes(name));
      }
    }
    await runStep('paint',withStyles(step('single-part')),[1,0,1,0],false);
    await fourViews(main);
    assert.match(await main.locator('.preview-caption').textContent(),/STEP 文件配色/);
    const faceStyle=await hues(main.locator('figure[data-view=iso] img'));
    assert.ok(faceStyle[0]>500 && faceStyle[1]>500 && !faceStyle[2],String(faceStyle));
    await runStep('repeat-paint',withStyles(step('assembly-100'),[[452,'1.,0.,0.']]),[100,0,100,0],true);
    await fourViews(main);
    assert.ok((await hues(main.locator('figure[data-view=iso] img')))[0]>25);
    console.log(type.name(),'RGB, per-face styles, occurrence overrides and neutral fallback OK');
    for(const n of [20,99,100,199,200])await runStep('asm-'+n,step('assembly-'+n),[n,0,n,0],n>=100);
    await runStep('surface-only',step('surface-only'),[1,1,0,0],false,1);
    await runStep('open-shell',step('open-shell'),[1,1,0,'—'],false,1);
    await runStep('nested',step('nested-voids'),[1,0,1,1],false,1);
    for(const mode of ['point','wire','mixed']) {
      await runStep(mode,standalone(mode),[1,1,0,0],false,1);
      assert.equal(await part.locator('.part-picture .part-name').textContent(),mode==='wire'?'wire-33':'point-45');
    }
    await runStep('empty',standalone('empty'),[1,'—',0,'—'],false);
    await runStep('cut',step('assembly-100').subarray(0,140),['—','—','—','—'],false);
    await reset();await page.locator('#archiveInput').setInputFiles(archive(step('assembly-100')));await wait();
    assert.equal(await status(),'通过');
    assert.equal(await sw.locator('.state-tag').textContent(),'仅预览');
    assert.ok(await sw.locator('.placeholder').isVisible());await fourViews(main);
    await reset();await input.setInputFiles(file('valid.step',step('assembly-100')));await wait();
    const before=await page.evaluate(()=>window.testRuns);
    await input.setInputFiles(mesh);await fourViews(sw);
    assert.equal(await page.evaluate(()=>window.testRuns),before);assert.equal(await status(),'通过');
    await reset();await input.setInputFiles([file('fault.stp',step('nested-voids')),cached]);await wait();
    assert.equal(await status(),'不通过');
    assert.match(await page.locator('#outcomeTitle').textContent(),/1 个无效实体/);
    assert.equal(await part.locator('.part-picture').count(),1);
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
