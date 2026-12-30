/** SDK downloads are optional; transport fallback keeps the same explicit endpoint. */
export const PYTHON_REPO_DOWNLOAD=String.raw`
def hf_snapshot(t,part,tok):
    import importlib.util
    from huggingface_hub import snapshot_download
    kwargs=dict(repo_id=t["hfRepoId"],revision=t["revision"],local_dir=part,token=tok or False,
                max_workers=conc,endpoint=t["hfEndpoint"])
    constants=None
    try:
        from huggingface_hub import constants
        enabled=hasattr(constants,"HF_HUB_ENABLE_HF_TRANSFER") and importlib.util.find_spec("hf_transfer") is not None
    except (ImportError,ValueError):enabled=False
    if enabled and t["hfEndpoint"]=="https://huggingface.co":
        before=constants.HF_HUB_ENABLE_HF_TRANSFER
        try:
            constants.HF_HUB_ENABLE_HF_TRANSFER=True
            return snapshot_download(**kwargs)
        except Exception as error:
            status=getattr(getattr(error,"response",None),"status_code",None)
            if isinstance(status,int) and status in (401,403,404):raise
        finally:constants.HF_HUB_ENABLE_HF_TRANSFER=before
    return snapshot_download(**kwargs)
def retryable_repo_error(error):
    response=getattr(error,"response",None)
    status=getattr(response,"status_code",None)
    if isinstance(status,int):return 500<=status<=599
    return isinstance(error,(ConnectionError,TimeoutError)) or type(error).__name__ in (
        "ConnectError","ReadTimeout","ConnectTimeout","ConnectionError","ChunkedEncodingError","RetryError")
def ms_snapshot(t,part,tok):
    import inspect
    from http.cookiejar import CookieJar
    os.environ["MODELSCOPE_DOMAIN"]="modelscope.cn"
    from modelscope.hub.snapshot_download import snapshot_download
    params=inspect.signature(snapshot_download).parameters
    kwargs=dict(model_id=t["msRepoId"],revision=t["revision"],local_dir=part)
    if "max_workers" in params:kwargs["max_workers"]=conc
    if "cookies" in params:
        if tok:
            from modelscope.hub.api import HubApi
            api=HubApi(endpoint="https://modelscope.cn")
            if not hasattr(api,"get_cookies"):raise RuntimeError("此 ModelScope SDK 无法提供会话级鉴权")
            kwargs["cookies"]=api.get_cookies(tok)
        else:kwargs["cookies"]=CookieJar()
    elif "token" in params:kwargs["token"]=tok or ""
    elif tok:raise RuntimeError("此 ModelScope SDK 不支持显式鉴权")
    for attempt in range(2):
        try:return snapshot_download(**kwargs)
        except Exception as error:
            if attempt or not retryable_repo_error(error):raise
            time.sleep(.5)
def prepare_download(index,t):
    kind,sz,hit=stage_task(t,index)
    verified=sz if kind=="local_hit" else verify_staged(t,kind!="remote_hit")
    return (index,t,verified,kind,hit)
def prepare_downloads(task_list):
    prepared=[]
    files=[(i,t) for i,t in enumerate(task_list) if t["downloadMode"]=="file"]
    keys={t["cacheKey"] for _,t in files}
    roles={t["role"] for _,t in files}
    if conc>1 and len(files)>1 and len(keys)==len(roles)==len(files):
        with concurrent.futures.ThreadPoolExecutor(max_workers=min(conc,len(files),4)) as pool:
            pending=[pool.submit(prepare_download,i,t) for i,t in files]
            for f in pending:prepared.append(f.result())
        for i,t in enumerate(task_list):
            if t["downloadMode"]!="file":prepared.append(prepare_download(i,t))
        return sorted(prepared,key=lambda row:row[0])
    return [prepare_download(i,t) for i,t in enumerate(task_list)]
`.trim().split('\n');
