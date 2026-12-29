// An isolated interpreter consumes JSONL and never imports user code from a model directory.
export const worker = String.raw`
import base64, csv, io, json, os, sys, traceback

def load_model(p):
    import onnxruntime as ort
    opts=ort.SessionOptions()
    opts.intra_op_num_threads=2
    opts.inter_op_num_threads=1
    if os.path.getsize(p['onnx'])>2*1024**3 or os.path.getsize(p['csv'])>16*1024**2:
        raise ValueError('files')
    with open(p['onnx'],'rb') as f:
        weights=f.read()
    providers=ort.get_available_providers()
    session=None
    for provider in ('DmlExecutionProvider','CUDAExecutionProvider','CPUExecutionProvider'):
        if provider not in providers:
            continue
        try:
            opts.enable_mem_pattern=provider!='DmlExecutionProvider'
            session=ort.InferenceSession(weights,sess_options=opts,providers=[provider])
            if provider not in session.get_providers():
                session=None
                continue
            break
        except Exception:
            if provider=='CPUExecutionProvider':
                raise
    if session is None:
        raise RuntimeError('provider')
    inp=session.get_inputs()[0]
    if len(inp.shape)!=4 or inp.shape[-1]!=3 or not 16<=inp.shape[1]<=2048 or inp.shape[1]!=inp.shape[2]:
        raise ValueError('shape')
    with open(p['csv'],encoding='utf-8-sig',newline='') as f:
        labels=list(csv.DictReader(f))
    return session, provider, inp, labels

def recognize(state,p):
    from PIL import Image
    import numpy as np
    session, _, inp, labels=state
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
    return [labels[i]['name'] for i in np.argsort(-y) if y[i]>=p['threshold'] and labels[i].get('category') in ('0','4')]

def frames(p):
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
    return result


def send(message):
    print(json.dumps(message,ensure_ascii=True),flush=True)

def run():
    state=None
    for line in sys.stdin:
        try:
            p=json.loads(line)
            if p['mode']=='load':
                state=load_model(p)
                send({'provider':state[1]})
            elif p['mode']=='wd14' and state is not None:
                send({'result':recognize(state,p)})
            elif p['mode']=='frames':
                send({'result':frames(p)})
            else:
                raise RuntimeError('protocol')
        except Exception as exc:
            traceback.print_exc(file=sys.stderr)
            send({'error':type(exc).__name__})

run()
`;
