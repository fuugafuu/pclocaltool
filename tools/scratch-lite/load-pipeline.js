/* Small, bounded scheduler and transferable worker bridge. */
(function(root,factory){const api=factory();if(typeof module==='object'&&module.exports)module.exports=api;else root.ScratchLoad=api;})(typeof self!=='undefined'?self:globalThis,function(){
 'use strict';
 const nextTask=(()=>{if(typeof document==='undefined'||typeof MessageChannel==='undefined')return fn=>setTimeout(fn,0);const channel=new MessageChannel(),tasks=[];channel.port1.onmessage=()=>tasks.shift()?.();return fn=>{tasks.push(fn);channel.port2.postMessage(0);};})();
 class Queue{
  constructor(limit=4){this.limit=Math.max(1,Math.floor(Number(limit)||4));this.active=0;this.waiting=[];this.head=0;this.scheduled=false;}
  run(fn){if(this.closed)return Promise.reject(Error('素材キューを終了しました'));return new Promise((resolve,reject)=>{this.waiting.push({fn,resolve,reject});this.pump();});}
  close(){this.closed=true;for(let i=this.head;i<this.waiting.length;i++)this.waiting[i].reject(Error('素材キューを終了しました'));this.waiting=[];this.head=0;}
  pump(){
   while(this.active<this.limit&&this.head<this.waiting.length){
    const job=this.waiting[this.head];
    this.waiting[this.head++]=null;
    this.active++;
    Promise.resolve().then(job.fn).then(job.resolve,job.reject).finally(()=>{
     this.active--;
     if(!this.scheduled&&this.head<this.waiting.length){
      this.scheduled=true;
      nextTask(()=>{this.scheduled=false;this.pump();});
     }
    });
   }
   if(this.head===this.waiting.length){this.waiting=[];this.head=0;}
  }
 }
 class ArchiveClient{
  constructor(url){
   this.next=0;
   this.pending=new Map();
   this.batch=[];
   this.url=null;
   const source=globalThis.__SL_WORKER_SOURCE__;
   if(source){this.url=URL.createObjectURL(new Blob([source],{type:'text/javascript'}));url=this.url;}
   try{this.worker=new Worker(url);}catch(e){if(this.url)URL.revokeObjectURL(this.url);throw e;}
   this.worker.onmessage=({data})=>{
    for(const reply of Array.isArray(data)?data:[data]){
     const pending=this.pending.get(reply.id);
     if(!pending)continue;
     this.pending.delete(reply.id);
     if(reply.error){const error=Error(reply.error);error.code='ARCHIVE_DATA';pending.reject(error);}
     else pending.resolve(reply.result);
    }
   };
   this.worker.onerror=e=>{e.preventDefault();this.dispose(Error(e.message||'解析ワーカーを実行できません'));};
  }
  call(type,args={}){if(!this.worker)return Promise.reject(Error('解析ワーカーは終了しています'));return new Promise((resolve,reject)=>{const id=++this.next;this.pending.set(id,{resolve,reject});try{this.worker.postMessage({id,type,...args});}catch(e){this.pending.delete(id);reject(e);}});}
  asset(name){
   if(!this.worker)return Promise.reject(Error('解析ワーカーは終了しています'));
   return new Promise((resolve,reject)=>{
    const id=++this.next;
    this.pending.set(id,{resolve,reject});
    this.batch.push({id,name});
    if(this.batch.length!==1)return;
    queueMicrotask(()=>{
     const requests=this.batch;
     this.batch=[];
     if(!this.worker)return;
     try{this.worker.postMessage({type:'assets',requests});}
     catch(error){for(const {id} of requests){this.pending.get(id).reject(error);this.pending.delete(id);}}
    });
   });
  }
  dispose(error=Error('読み込みを終了しました')){this.worker?.terminate();this.worker=null;for(const job of this.pending.values())job.reject(error);this.pending.clear();if(this.url)URL.revokeObjectURL(this.url);this.url=null;}
 }
 function concurrency(device,archive){
  const usual=device.mem<=2?2:device.mem<=4?4:Math.max(4,Math.min(12,device.cores||4));
  if(archive?.packed&&archive.analysis.uniqueAssets>=1000&&archive.largestAssetBytes<=256*1024)return usual*4;
  return usual;
 }

 // TurboWarp keeps collision data on the CPU. Keep bitmap uploads separate
 // so inactive costumes do not also occupy a texture for the entire project.
 function configureRenderer(renderer,device){
  const gl=renderer.gl;
  const maxDimension=Math.min(gl.getParameter(gl.MAX_TEXTURE_SIZE),device.mem<=4?2048:4096);
  const budget=(device.mem<=2?16:device.mem<=4?32:96)*1024*1024;
  const textures=new Map();
  let used=0;
  renderer.setMaxTextureDimension(maxDimension);
  const draw=renderer.draw.bind(renderer);
  renderer.draw=()=>{if(!gl.isContextLost())return draw();};

  const createSVGSkin=renderer.createSVGSkin.bind(renderer);
  renderer.createSVGSkin=(...args)=>{
   const id=createSVGSkin(...args);
   const skin=renderer._allSkins[id];
   const createMIP=skin.createMIP.bind(skin);
   skin.createMIP=scale=>createMIP(Math.min(scale,maxDimension/Math.max(...skin.size)));
   return id;
  };

  function release(skin){
   const entry=textures.get(skin);
   if(!entry)return;
   textures.delete(skin);
   used-=entry.bytes;
   gl.deleteTexture(entry.texture);
  }

  const BitmapSkin=renderer.exports?.BitmapSkin;
  if(BitmapSkin){
   const createBitmapSkin=renderer.createBitmapSkin.bind(renderer);
   renderer.createBitmapSkin=(image,resolution,center)=>{
    if(!image.width||!image.height)return createBitmapSkin(image,resolution,center);
    const id=renderer._nextSkinId++;
    const skin=new BitmapSkin(id,renderer);
    const source=image instanceof HTMLCanvasElement&&image.reusable!==false
     ?image.getContext('2d').getImageData(0,0,image.width,image.height):image;
    skin._costumeResolution=resolution||2;
    skin._textureSize=BitmapSkin._getBitmapSize(image);
    const [width,height]=skin._textureSize;
    skin._rotationCenter.set(center||skin.calculateRotationCenter());
    skin._silhouette.update(source);
    const originalTexture=skin.getTexture.bind(skin);
    const originalSetBitmap=skin.setBitmap.bind(skin);
    const originalDispose=skin.dispose.bind(skin);
    const scale=Math.min(1,maxDimension/Math.max(width,height));
    const uploadWidth=Math.max(1,Math.floor(width*scale));
    const uploadHeight=Math.max(1,Math.floor(height*scale));
    const bytes=uploadWidth*uploadHeight*4;
    skin.getTexture=()=>{
     const existing=textures.get(skin);
     if(existing){
      textures.delete(skin);
      textures.set(skin,existing);
      return existing.texture;
     }
     if(gl.isContextLost())return null;
     while(used+bytes>budget&&textures.size)release(textures.keys().next().value);
     let upload=source;
     if(scale<1){
      const canvas=document.createElement('canvas');
      canvas.width=uploadWidth;
      canvas.height=uploadHeight;
      const ctx=canvas.getContext('2d');
      if(source instanceof ImageData){
       const original=document.createElement('canvas');
       original.width=width;
       original.height=height;
       original.getContext('2d').putImageData(source,0,0);
       ctx.drawImage(original,0,0,uploadWidth,uploadHeight);
      }else ctx.drawImage(source,0,0,uploadWidth,uploadHeight);
      upload=canvas;
     }
     const texture=gl.createTexture();
     if(!texture)return null;
     gl.bindTexture(gl.TEXTURE_2D,texture);
     gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);
     gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
     gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);
     gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
     gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL,true);
     try{gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,upload);}
     catch(error){gl.deleteTexture(texture);throw error;}
     finally{gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL,false);}
     textures.set(skin,{texture,bytes});
     used+=bytes;
     return texture;
    };
    skin.setBitmap=(...args)=>{
     release(skin);
     skin.getTexture=originalTexture;
     skin.setBitmap=originalSetBitmap;
     skin.dispose=originalDispose;
     return originalSetBitmap(...args);
    };
    skin.dispose=()=>{release(skin);originalDispose();};
    renderer._allSkins[id]=skin;
    return id;
   };
  }

  const shaderManager=renderer._shaderManager;
  const getShader=shaderManager.getShader.bind(shaderManager);
  const fallbacks=new Map();
  shaderManager.getShader=(mode,effects)=>{
   const key=mode+':'+effects;
   if(fallbacks.has(key))return fallbacks.get(key);
   try{return getShader(mode,effects);}
   catch(error){
    if(!effects||gl.isContextLost()||!/compile shader/i.test(error.message))throw error;
    const fallback=getShader(mode,0);
    fallbacks.set(key,fallback);
    return fallback;
   }
  };
 }
 return {Queue,ArchiveClient,concurrency,configureRenderer};
});
