import {commonPython} from './remote.js';

/** A snapshot contains only tracked application/node files and the private dependency environment. */
export const environmentProgram=commonPython+String.raw`
import io,re,sys,tarfile,platform,tempfile,venv
from urllib.parse import urlsplit
content=home.parent
meta=content/'.stelaxis'
env=meta/'comfy-venv'
lock_path=meta/'env_lock.json'
py=env/'bin'/'python3'
def fail(msg):
    finish(dict(conflict=msg[:600]))
    raise SystemExit()
def run(argv,folder=None):
    result=subprocess.run([str(x) for x in argv],cwd=folder,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
    if result.returncode:
        error=result.stderr.splitlines()
        words=[l for l in error if 'conflict' in l.lower() or 'requires' in l or 'incompatible' in l]
        safe=' '.join(words[-3:]) if words else '请核对仓库、提交号和依赖版本'
        fail(re.sub(r'(?:https?://|git\+)[^ ]+','[source]',safe))
    return result.stdout.strip()
def origin(url):
    p=urlsplit(url)
    if p.scheme!='https' or p.username or p.password or p.query or p.fragment:fail('未验证的仓库地址')
    return url.lower().removesuffix('.git').rstrip('/')
def checkout(folder,url,ref):
    if folder.exists():
        found=git(folder,'remote','get-url','origin')
        if not found or origin(found)!=origin(url):fail('已有同名目录或仓库来源不同')
        if git(folder,'status','--porcelain','--untracked-files=no'):fail('仓库存在尚未备份的本地修改')
    else:
        folder.parent.mkdir(parents=True,exist_ok=True)
        run(['git','clone','--depth','1','--',url,folder])
    if folder.resolve()!=folder:fail('节点路径存在链接')
    run(['git','-C',folder,'fetch','--depth','1','--','origin',ref])
    run(['git','-C',folder,'checkout','--detach','FETCH_HEAD'])
def commit(folder):
    head=git(folder,'rev-parse','HEAD')
    if not re.fullmatch('[0-9a-f]{40}',head):fail('无法确认节点或主程序提交号')
    return head
def runtime():
    version=platform.python_version()
    cuda=run([sys.executable,'-I','-c','import importlib.util; print((__import__("torch").version.cuda or "cpu") if importlib.util.find_spec("torch") else "none")'])
    return dict(python=version,cuda=cuda,platform=platform.machine())
def freeze():
    raw=run([py,'-m','pip','freeze','--all'])
    return sorted(l for l in raw.splitlines() if re.fullmatch(r'[\w.-]+==[\w+.-]+',l))
def dependencies(requirements,extra):
    flags=[]
    for f in requirements:
        if f.is_file():
            if not regular(f):fail('依赖文件不可用')
            flags+=['-r',f]
    if not flags and not extra:return
    base=[py,'-m','pip','install','--disable-pip-version-check','--no-input']
    with tempfile.TemporaryDirectory() as directory:
        report=Path(directory)/'report.json'
        run(base+['--dry-run','--report',report]+flags+extra)
        old={l.split('==')[0].lower().replace('_','-'):l.split('==')[1] for l in freeze()}
        for entry in json.loads(report.read_text())['install']:
            name=entry['metadata']['name'].lower().replace('_','-')
            desired=entry['metadata']['version']
            if name in old and old[name]!=desired:fail(name+' '+old[name]+' → '+desired)
    run(base+flags+extra)
    check=subprocess.run([py,'-m','pip','check'],capture_output=True,text=True)
    if check.returncode:fail(re.sub(r'[^\w= <>,.+:-]',' ',check.stdout[:400]))
def archive(root,lock):
    root.mkdir(parents=True,exist_ok=True)
    if root.resolve()!=root:fail('缓存根目录包含链接')
    filename=root/(lock+'.tar.gz')
    tmp=root/(lock+'.'+os.urandom(8).hex()+'.part')
    try:
        with tarfile.open(tmp,'x:gz',compresslevel=2) as dst:
            seen=set()
            for folder in [home]+[home/'custom_nodes'/n['name'] for n in args['nodes']]:
                paths=run(['git','-C',folder,'ls-files','-z']).split(chr(0))
                for rel in paths:
                    if not rel:continue
                    f=folder/rel
                    if not regular(f) or f in seen or not f.is_relative_to(content):continue
                    if f.suffix.lower() in ('.safetensors','.ckpt','.pt','.bin','.key','.env','.pth','.gguf'):continue
                    if f.relative_to(home).parts[0] in ('user','input','output','temp','models'):continue
                    seen.add(f)
                    dst.add(f,arcname=f.relative_to(content).as_posix(),recursive=False)
            for directory,dirs,files in os.walk(env):
                dirs[:]=[d for d in dirs if d!='__pycache__']
                for name in files:
                    f=Path(directory)/name
                    if regular(f) and f.suffix not in ('.pyc','.key','.env') and name!='direct_url.json':
                        dst.add(f,arcname=f.relative_to(content).as_posix(),recursive=False)
            dst.add(lock_path,arcname='.stelaxis/env_lock.json',recursive=False)
        os.replace(tmp,filename)
        return info(filename,filename.name)
    finally:tmp.unlink(missing_ok=True)
def restore(file,expected,lock):
    if home.exists() or env.exists():fail('已有环境，已阻止快照覆盖')
    if file.stat().st_size!=expected['bytes'] or sha256(file)!=expected['sha256']:fail('快照校验不通过')
    with tempfile.TemporaryDirectory(dir=content) as directory:
        stage=Path(directory)
        total=0
        with tarfile.open(file,'r:gz') as src:
            for member in src:
                name=member.name
                if not name.startswith(('ComfyUI/','.stelaxis/comfy-venv/')) and name!='.stelaxis/env_lock.json':fail('快照文件不在允许目录')
                if not member.isfile() or any(x in ('','.','..') for x in name.split('/')) or '\\' in name:fail('非法快照条目')
                total+=member.size
                if total>64*1024**3 or total>args['unpackLimit']:fail('快照展开超过磁盘预算')
                target=stage/name
                target.parent.mkdir(parents=True,exist_ok=True)
                with src.extractfile(member) as stream,target.open('xb') as out:shutil.copyfileobj(stream,out,1024**2)
                target.chmod(0o700 if member.mode&0o111 else 0o600)
        source=stage/'.stelaxis/env_lock.json'
        if sha256(source)!=lock:fail('快照与环境锁不匹配')
        data=json.loads(source.read_text())
        if runtime()!=data['runtime']:fail('Python、CUDA 或系统架构与快照不一致')
        (stage/'ComfyUI').rename(home)
        try:
            (stage/'.stelaxis/comfy-venv').rename(env)
            if freeze()!=data['packages']:fail('快照的依赖版本与当前运行环境不一致')
            source.replace(lock_path)
        except BaseException:
            if env.exists():env.rename(stage/'.stelaxis/comfy-venv')
            home.rename(stage/'ComfyUI')
            raise
        return data
meta.mkdir(exist_ok=True)
if meta.resolve()!=meta:fail('环境路径异常')
if args['operation']=='install':
    if home.exists() and home.resolve()!=home:fail('应用目录不可用')
    checkout(home,'https://github.com/comfyanonymous/ComfyUI.git',args['ref'])
    if not env.exists():venv.EnvBuilder(system_site_packages=True,with_pip=True,symlinks=False).create(env)
    if env.resolve()!=env or not regular(py):fail('隔离解释器不可用')
    locked=[]
    requirements=[home/'requirements.txt']
    for node in args['nodes']:
        folder=home/'custom_nodes'/node['name']
        checkout(folder,node['repoUrl'],node['ref'])
        locked.append(dict(name=node['name'],repo=node['repoUrl'],commit=commit(folder)))
        if node.get('installRequirements',True):requirements.append(folder/'requirements.txt')
    dependencies(requirements,args['extra'])
    data=dict(commit=commit(home),nodes=locked,packages=freeze(),runtime=runtime())
    packed=json.dumps(data,sort_keys=True,separators=(',',':')).encode()
    digest=hashlib.sha256(packed).hexdigest()
    temp=meta/('lock-'+os.urandom(10).hex())
    with temp.open('xb') as f:f.write(packed)
    temp.replace(lock_path)
    snap=archive(Path(args['cache']),digest) if args.get('snapshot') else None
elif args['operation']=='restore':
    snap=args['archive']
    digest=args['lock']
    data=restore(Path(args['cache'])/snap['name'],snap,digest)
elif args['operation']=='read':
    data=json.loads(lock_path.read_text())
    digest=sha256(lock_path)
    snap=None
else:fail('未知的环境操作')
for rel in ('user/default/workflows','models/loras/stelaxis','models','custom_nodes','output'):
    (home/rel).mkdir(parents=True,exist_ok=True)
finish(dict(lock=digest,environment=data,archive=snap))
`;
