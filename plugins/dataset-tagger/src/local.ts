import { spawn } from 'node:child_process';
import type { Profile } from './settings.js';
import { z } from 'zod';

// An isolated interpreter consumes only JSON. Never import user code from the model directory.
export const worker = String.raw`
import base64, csv, io, json, os, sys
p=json.load(sys.stdin)
if p['mode']=='wd14':
    from PIL import Image
    import onnxruntime as ort
    import numpy as np
    opts=ort.SessionOptions()
    opts.intra_op_num_threads=2
    opts.inter_op_num_threads=1
    if os.path.getsize(p['onnx'])>2*1024**3 or os.path.getsize(p['csv'])>16*1024**2:
        raise ValueError('files')
    with open(p['onnx'],'rb') as f:
        session=ort.InferenceSession(f.read(),sess_options=opts,providers=['CPUExecutionProvider'])
    inp=session.get_inputs()[0]
    if len(inp.shape)!=4 or inp.shape[-1]!=3 or not 16<=inp.shape[1]<=2048 or inp.shape[1]!=inp.shape[2]:
        raise ValueError('shape')
    with open(p['csv'],encoding='utf-8-sig',newline='') as f:
        labels=list(csv.DictReader(f))
    with Image.open(io.BytesIO(base64.b64decode(p['image'],validate=True))) as source:
        if source.width*source.height>50000000:
            raise ValueError('pixels')
        source=source.convert('RGBA')
        side=inp.shape[1]
        source.thumbnail((side,side),Image.Resampling.LANCZOS)
        size=max(source.size)
        square=Image.new('RGB',(size,size),'white')
        square.paste(source,((size-source.width)//2,(size-source.height)//2),source)
        square=square.resize((side,side),Image.Resampling.LANCZOS)
        tensor=np.asarray(square,dtype=np.float32)[None,:,:,::-1].copy()
        y=np.asarray(session.run(None,{inp.name:tensor})[0]).reshape(-1)
    if len(y)!=len(labels) or not np.isfinite(y).all():
        raise ValueError('shape')
    result=[labels[i]['name'] for i in np.argsort(-y) if y[i]>=p['threshold'] and labels[i].get('category') in ('0','4')]
else:
    import cv2
    cv2.setNumThreads(2)
    src=cv2.VideoCapture(p['file'])
    if not src.isOpened(): raise ValueError('decoder')
    at=p['start']
    result=[]
    try:
        while at < p['end'] and len(result)<12:
            if not src.set(cv2.CAP_PROP_POS_MSEC,at*1000): raise ValueError('seek')
            valid,image=src.read()
            if not valid: break
            scale=768/max(image.shape[:2])
            if scale<1: image=cv2.resize(image,None,fx=scale,fy=scale,interpolation=cv2.INTER_AREA)
            ok,buf=cv2.imencode('.jpg',image,[cv2.IMWRITE_JPEG_QUALITY,85])
            if not ok: raise ValueError('frame')
            result.append(base64.b64encode(buf).decode('ascii'))
            at+=p['interval']
    finally:
        src.release()
    if not result: raise ValueError('no frames')
print(json.dumps(result,ensure_ascii=True))
`;

export function runLocal(profile:Profile,input:Record<string,unknown>,signal:AbortSignal):Promise<string[]>{
  const {python}=profile;
  if(!python)throw new Error('请选择配好依赖的 Python 环境');
  signal.throwIfAborted();
  const env:NodeJS.ProcessEnv={};
  for(const name of ['SystemRoot','WINDIR','TEMP','TMP','PATH','LOCALAPPDATA','USERPROFILE','LD_LIBRARY_PATH']){
    if(process.env[name])env[name]=process.env[name];
  }
  const timeout=AbortSignal.timeout(120_000);
  return new Promise((resolve,reject)=>{
    const child=spawn(python,['-I','-B','-X','utf8','-c',worker],{
      windowsHide:true,shell:false,env,stdio:['pipe','pipe','ignore'],
      signal:AbortSignal.any([signal,timeout]),
    });
    let result='',overflow=false;
    const fail=()=>reject(new Error(timeout.aborted?'本地推理超时':input.mode==='wd14'?
      '请检查 ONNX、标签表和 Python 环境中的 onnxruntime、numpy、Pillow':'视频抽帧失败，请检查片段及 Python 环境中的 opencv-python'));
    child.on('error',fail);
    child.stdin.on('error',()=>{child.kill();fail();});
    child.stdout.setEncoding('utf8');
    child.stdout.on('data',(chunk:string)=>{
      if(overflow)return;
      result+=chunk;
      if(result.length>16*1024**2){overflow=true;child.kill();}
    });
    child.once('close',code=>{
      if(code!==0||overflow||signal.aborted||timeout.aborted)return fail();
      try{resolve(z.array(z.string()).max(50000).parse(JSON.parse(result)));}catch{fail();}
    });
    child.stdin.end(JSON.stringify(input));
  });
}

export async function recognize(p:Profile,bytes:Uint8Array,signal:AbortSignal){
  return runLocal(p,{mode:'wd14',image:Buffer.from(bytes).toString('base64'),
    onnx:p.onnx,csv:p.csv,threshold:p.threshold},signal);
}

export async function frames(p:Profile,file:string,range:{start:number;end:number},signal:AbortSignal){
  const samples=await runLocal(p,{mode:'frames',file,...range,interval:p.interval},signal);
  return samples.map(s=>'data:image/jpeg;base64,'+s);
}
