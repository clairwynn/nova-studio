import {it,expect} from 'vitest';
import {spawnSync} from 'node:child_process';
import {environmentProgram} from '../src/environmentScript.js';
import {diskPlan,checkDisk,level,gb} from '../src/remote.js';

it('distinguishes unknown sizes and refuses an underprovisioned session',()=>{
  const input=[{label:'base',approxBytes:10*gb},{label:'unmeasured'}];
  const p=diskPlan(input,0,20*gb);
  expect(p.unknown).toEqual(['unmeasured']);
  expect(p.shortage).toBe(Math.ceil(16*gb*1.2)+6*gb-20*gb);
  expect(()=>checkDisk(p)).toThrow('不足');
  expect(()=>checkDisk(diskPlan(input,0))).toThrow('核实');
  expect([12,10,9,4,3].map(n=>level(n*gb))).toEqual(['normal','normal','warning','warning','critical']);
});

it('archives tracked code only, rejects conflicts and corrupt snapshots, and rolls back a failed restore',()=>{
  const prefix=environmentProgram.split("meta.mkdir(exist_ok=True)")[0]!
    .replace("home=Path('/content/ComfyUI')","home=work/'ComfyUI'");
  const code=String.raw`import os,json,sys,base64,tempfile
from pathlib import Path
def offline(event,params):
    if event in ('socket.connect','socket.getaddrinfo','subprocess.Popen'):raise RuntimeError('unapproved OS call')
sys.addaudithook(offline)
tmp=tempfile.TemporaryDirectory()
work=Path(tmp.name).resolve()
args=dict(nodes=[],unpackLimit=1000000)
failures=[]
def finish(data):failures.append(data['conflict'])
`+prefix+String.raw`
meta.mkdir()
env.mkdir()
(env/'pkg').write_bytes(b'small')
home.mkdir()
(home/'main.py').write_text('pass')
(home/'personal.env').write_text('private')
(home/'large.safetensors').write_text('private')
(home/'user').mkdir()
(home/'user'/'a').write_text('private')
def run(argv,*unused):
    if 'ls-files' in argv:return chr(0).join(['main.py','personal.env','large.safetensors','user/a'])
    if '--dry-run' in argv:
        Path(argv[argv.index('--report')+1]).write_text(json.dumps({'install':[{'metadata':{'name':'pkg','version':'2'}}]}))
        return ''
    raise AssertionError('unexpected installation')
def freeze():return ['pkg==1']
def runtime():return dict(python='3.12.1',cuda='test',platform='local')
try:dependencies([],['pkg==2'])
except SystemExit:pass
else:raise AssertionError('conflict')
assert 'pkg' in failures[-1] and '2' in failures[-1]
data=dict(packages=freeze(),runtime=runtime())
lock_path.write_text(json.dumps(data))
digest=sha256(lock_path)
snap=archive(work/'cache',digest)
file=work/'cache'/snap['name']
with tarfile.open(file,'r:gz') as ar:
    assert set(ar.getnames())=={'ComfyUI/main.py','.stelaxis/comfy-venv/pkg','.stelaxis/env_lock.json'}
def refuse(proof):
    try:restore(file,proof,digest)
    except SystemExit:return
    raise AssertionError('should have stopped')
refuse(snap)
assert (home/'personal.env').is_file()
home.rename(work/'old')
env.rename(work/'old-env')
refuse(dict(snap,sha256='0'*64))
def freeze():return ['pkg==3']
refuse(snap)
assert not env.exists() and not home.exists()
def freeze():return ['pkg==1']
assert restore(file,snap,digest)==data
assert (home/'main.py').is_file() and not (home/'user').exists()
tmp.cleanup()
print('ok')
`;
  const r=spawnSync('python',['-I','-B','-X','utf8','-'],{input:code,windowsHide:true,encoding:'utf8'});
  expect(r.status,r.stderr).toBe(0);
  expect(r.stdout.trim()).toBe('ok');
},30000);
