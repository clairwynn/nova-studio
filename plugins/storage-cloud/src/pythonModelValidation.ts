/** Artifact format validation in the isolated model download worker. */
export const PYTHON_MODEL_VALIDATION=String.raw`
def strict_object(pairs):
    out={}
    for key,value in pairs:
        if key in out: raise ValueError("JSON 包含重复字段")
        out[key]=value
    return out
def model_json(fp,limit):
    if not os.path.isfile(fp) or os.path.islink(fp) or os.path.getsize(fp)>limit:
        raise RuntimeError("模型索引不是合法文件或超出大小上限")
    with open(fp,"rb") as source:
        return json.loads(source.read(limit+1),object_pairs_hook=strict_object)
def inspect_safetensors(fp):
    size=os.path.getsize(fp)
    with open(fp,"rb") as source:
        prefix=source.read(8)
        span=int.from_bytes(prefix,"little")
        if len(prefix)!=8 or span<2 or span>64*1024**2 or span>size-8:
            raise RuntimeError("safetensors 文件头长度无效或响应截断")
        raw=source.read(span)
        if not raw.startswith(b"{"):raise RuntimeError("safetensors 文件头起始无效")
        header=json.loads(raw.decode("utf-8"),object_pairs_hook=strict_object)
    if not isinstance(header,dict): raise RuntimeError("safetensors 头不是 JSON 对象")
    widths={"BOOL":1,"U8":1,"I8":1,"F8_E4M3":1,"F8_E5M2":1,"F8_E8M0":1,
            "U16":2,"I16":2,"F16":2,"BF16":2,"U32":4,"I32":4,"F32":4,"U64":8,"I64":8,"F64":8}
    offsets=[]
    for name,t in header.items():
        if name=="__metadata__":
            if not isinstance(t,dict) or not all(isinstance(v,str) for v in t.values()):
                raise RuntimeError("safetensors 元数据无效")
            continue
        if not isinstance(t,dict) or not isinstance(t.get("dtype"),str) or t["dtype"] not in widths:
            raise RuntimeError("safetensors 张量类型无效")
        shape,window=t.get("shape"),t.get("data_offsets")
        if not isinstance(shape,list) or len(shape)>64 or any(type(d) is not int or d<0 or d>2**53-1 for d in shape):
            raise RuntimeError("safetensors 张量形状无效")
        if not isinstance(window,list) or len(window)!=2 or any(type(n) is not int for n in window) or not 0<=window[0]<=window[1]<=size-8-span:
            raise RuntimeError("safetensors 张量范围无效")
        expected=0 if 0 in shape else widths[t["dtype"]]
        for dimension in shape:
            expected*=dimension
            if expected>size:break
        if expected!=window[1]-window[0]:raise RuntimeError("safetensors 张量形状与字节数不符")
        offsets.append(tuple(window))
    end=0
    for start,stop in sorted(offsets):
        if start!=end: raise RuntimeError("safetensors 张量范围重叠或不连续")
        end=stop
    if not offsets or end!=size-8-span: raise RuntimeError("safetensors 数据不完整")
def shard_names(index):
    data=model_json(index,8*1024**2)
    weight_map=data.get("weight_map") if isinstance(data,dict) else None
    if not isinstance(weight_map,dict) or not weight_map: raise RuntimeError("分片索引没有有效的 weight_map")
    names=set()
    for n in weight_map.values():
        if not isinstance(n,str) or not n.lower().endswith(".safetensors") or not validate_cache_rel_path(n):
            raise RuntimeError("分片索引包含非法相对路径")
        names.add(n)
    return names
def sniff_file(fp):
    with open(fp,"rb") as source: head=source.read(512).lstrip(b"\xef\xbb\xbf \t\r\n").lower()
    if head.startswith((b"<!doctype",b"<html",b"<head",b"<body",b"<script",b"<?xml")):
        raise RuntimeError("源站返回网页或登录内容，拒绝发布")
def validate_model_file(fp,filename,expected_sha):
    sniff_file(fp)
    if filename.lower().endswith(".safetensors") and not expected_sha: inspect_safetensors(fp)
    if filename.lower().endswith(".safetensors.index.json"): shard_names(fp)
def verify_batch_shards(prepared):
    staged={t["finalPath"]:t["finalPath"] if kind=="local_hit" else t["partPath"] for _,t,_,kind,_ in prepared}
    for _,t,_,kind,_ in prepared:
        model=t["finalPath"]
        if t["downloadMode"]!="file" or not model.lower().endswith(".safetensors.index.json"): continue
        for shard in shard_names(staged[model]):
            final=os.path.join(os.path.dirname(model),*shard.split("/"))
            fp=staged.get(final,final)
            assert_nonempty_file(fp,t["role"])
            inspect_safetensors(fp)
`.trim().split('\n');
