const limit=12*1024**2;
const cache=new Map<string,Blob>();
const pending=new Map<string,{users:number;cancel:AbortController;ready:Promise<Blob>}>();
let bytes=0;
let queue:Promise<unknown>=Promise.resolve();

export function thumbnailDimensions(width:number,height:number,size=256){
  if(!Number.isFinite(width)||!Number.isFinite(height)||width<=0||height<=0||width*height>24_000_000)
    throw new Error('图片像素数超出预览范围');
  const ratio=Math.min(1,size/Math.max(width,height));
  return {width:Math.max(1,Math.round(width*ratio)),height:Math.max(1,Math.round(height*ratio))};
}

async function build(src:string,signal:AbortSignal){
  signal.throwIfAborted();
  const response=await fetch(src,{signal,redirect:'error'});
  const length=Number(response.headers.get('content-length'));
  if(!response.ok||response.headers.get('content-type')!=='image/jpeg'||!response.body||
    !Number.isSafeInteger(length)||length<=0||length>limit)throw new Error('JPEG 预览不可用');
  const reader=response.body.getReader();
  const chunks:Uint8Array<ArrayBuffer>[]=[];
  let received=0;
  try{
    for(;;){
      const {done,value}=await reader.read();
      if(done)break;
      received+=value.length;
      if(received>length)throw new Error('JPEG 预览超出范围');
      chunks.push(Uint8Array.from(value));
    }
  }finally{await reader.cancel().catch(()=>{});}
  if(received!==length)throw new Error('JPEG 预览不完整');
  signal.throwIfAborted();
  const jpeg=new Blob(chunks,{type:'image/jpeg'});
  const objectUrl=URL.createObjectURL(jpeg);
  try{
    const image=new Image();
    image.src=objectUrl;
    const cancelDecode=()=>{image.src='';};
    signal.addEventListener('abort',cancelDecode,{once:true});
    try{await image.decode();}
    finally{signal.removeEventListener('abort',cancelDecode);}
    signal.throwIfAborted();
    const canvas=document.createElement('canvas');
    const size=thumbnailDimensions(image.naturalWidth,image.naturalHeight);
    canvas.width=size.width;
    canvas.height=size.height;
    const context=canvas.getContext('2d');
    if(!context)throw new Error('图片缩放不可用');
    context.drawImage(image,0,0,size.width,size.height);
    return await new Promise<Blob>((resolve,reject)=>canvas.toBlob(blob=>{
      if(!blob)reject(new Error('缩略图编码失败'));
      else resolve(blob);
    },'image/webp',0.78));
  }finally{URL.revokeObjectURL(objectUrl);}
}

export const hasJpegThumbnail=(src:string)=>cache.has(src);

export function cachedJpegThumbnail(src:string){
  const blob=cache.get(src);
  if(blob){cache.delete(src);cache.set(src,blob);}
  return blob;
}

export function loadJpegThumbnail(src:string,signal:AbortSignal){
  signal.throwIfAborted();
  const cached=cachedJpegThumbnail(src);
  if(cached)return Promise.resolve(cached);
  let request=pending.get(src);
  if(!request||request.cancel.signal.aborted){
    const cancel=new AbortController();
    const ready=queue.then(()=>build(src,AbortSignal.any([cancel.signal,AbortSignal.timeout(20_000)]))).then(blob=>{
      cancel.signal.throwIfAborted();
      cache.set(src,blob);
      bytes+=blob.size;
      while(cache.size>256||bytes>12*1024**2){
        const eldest=cache.keys().next().value!;
        bytes-=cache.get(eldest)!.size;
        cache.delete(eldest);
      }
      return blob;
    }).finally(()=>{
      if(pending.get(src)?.cancel===cancel)pending.delete(src);
    });
    queue=ready.catch(()=>{});
    request={cancel,ready,users:0};
    pending.set(src,request);
  }
  const active=request;
  active.users++;
  return new Promise<Blob>((resolve,reject)=>{
    function release(){
      signal.removeEventListener('abort',abort);
      if(--active.users===0&&pending.get(src)===active)active.cancel.abort();
    }
    function abort(){
      release();
      reject(signal.reason);
    }
    signal.addEventListener('abort',abort,{once:true});
    active.ready.then(blob=>{
      if(!signal.aborted){release();resolve(blob);}
    },error=>{
      if(!signal.aborted){release();reject(error);}
    });
  });
}
