import createEngine from './module3.mjs';

self.onmessage=async ({data: bytes})=>{
  try {
    const engine=await createEngine({
      locateFile: name=>new URL(name,import.meta.url).href,
      print(){},
      printErr(){},
    });
    const fs=engine.FS;
    fs.mkdir('/audit');
    if(fs.filesystems.WORKERFS&&typeof FileReaderSync==='function'){
      fs.mount(fs.filesystems.WORKERFS,{blobs:[{name:'input.step',data:new Blob([bytes])}]},'/audit');
    }else{
      fs.writeFile('/audit/input.step',new Uint8Array(bytes),{canOwn:true});
    }
    self.postMessage({type:'checking'});
    self.postMessage({type:'result',health:JSON.parse(engine.module3())});
  } catch(error) {
    const text=String(error);
    self.postMessage({type:'result',health:{error:/memory|allocation/i.test(text)?'memory':'engine_unavailable'}});
  }
};
