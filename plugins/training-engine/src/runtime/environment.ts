import type { EngineConfig } from '../config/schema.js';

const extraPackages: Record<string, [string, string]> = {
  prodigy: ['prodigyopt', '1.1.2'], prodigy8bit: ['prodigyopt', '1.1.2'],
  prodigy_schedulefree: ['prodigy-plus-schedule-free', '2.0.1'],
  muon: ['pytorch-optimizer','4.1.1'], adopt: ['pytorch-optimizer','4.1.1'],
  soap: ['pytorch-optimizer','4.1.1'], ranger: ['pytorch-optimizer','4.1.1'],
  dadapt_adagrad: ['dadaptation','3.2'], dadapt_adam: ['dadaptation', '3.2'], dadapt_lion: ['dadaptation', '3.2'],
  adam8bit: ['bitsandbytes', '0.44'], adamw8bit: ['bitsandbytes', '0.44'],
  lion8bit: ['bitsandbytes', '0.44'], ademamix8bit: ['bitsandbytes', '0.45'],
};
const modelClasses: Record<string, string[]> = {
  krea2: ['transformers.Qwen3VLModel', 'diffusers.AutoencoderKLQwenImage', 'diffusers.Krea2Transformer2DModel'],
  anima: ['transformers.Qwen3Model', 'diffusers.AutoencoderKLQwenImage', 'diffusers.CosmosTransformer3DModel',
    'diffusers.AnimaTextConditioner'],
  moss_image: ['transformers.Qwen3_5Model', 'transformers.Qwen3_5TextModel', 'transformers.Qwen3_5TextConfig', 'diffusers.AutoencoderKLFlux2'],
};
const preferred: Record<string, string> = {
  transformers: '5.27.1', diffusers: '0.43.0', safetensors: '0.8.0', pillow: '13.0.0', pydantic: '2.14.4',
  numpy: '2.5.5', einops: '0.8.2', accelerate: '1.16.0', sentencepiece: '0.2.3',
  'pytorch-optimizer':'4.1.1', prodigyopt: '1.1.2', 'prodigy-plus-schedule-free': '2.0.1', dadaptation: '3.2',
};

export function dependencyRequirements(config: EngineConfig, family=config.modelPackId): Record<string, string> {
  const requirements: Record<string, string> = {
    torch: '2.6', safetensors: '0.5', pillow: '9', pydantic: '2', numpy: '1.24', einops: '0.7',
  };
  if (Object.hasOwn(modelClasses, family)) {
    requirements.transformers = family === 'moss_image' ? '5.3' : '4.57';
    requirements.diffusers = '0.36';
    requirements.accelerate = '1';
    if (family === 'anima') requirements.sentencepiece = '0.2';
  }
  if (config.runtime.distributedMode === 'deepspeed') requirements.deepspeed = '0.15';
  if (config.runtime.attentionBackend === 'sage') requirements.sageattention = '2.1';
  if (config.runtime.attentionBackend === 'xformers') requirements.xformers = '0.0.29';
  const pair = extraPackages[config.optimizer.type];
  if (pair) requirements[pair[0]] = pair[1];
  return requirements;
}

export function environmentPlan(config: EngineConfig, hardware: unknown, family=config.modelPackId) {
  return {
    packages: dependencyRequirements(config,family),
    classes: Object.hasOwn(modelClasses, family) ? modelClasses[family] : [],
    preferred,
    gpu: typeof hardware === 'string' && hardware !== 'CPU',
    count: config.runtime.numProcesses,
    precision: config.runtime.mixedPrecision,
    attention: config.runtime.attentionBackend,
  };
}

const probe = String.raw`import base64, json, os, re, sys
from pathlib import Path
from importlib import import_module
from importlib.metadata import version, PackageNotFoundError
if sys.version_info < (3, 10):
    raise SystemExit("Python >= 3.10 required")
root = Path(sys.argv[1])
plan = json.loads(base64.b64decode(sys.argv[2]))
def parts(value):
    match = re.match(r"^(\d+)(?:\.(\d+))?(?:\.(\d+))?", value)
    if match is None:
        raise SystemExit("unsupported dependency version")
    return tuple(int(s or 0) for s in match.groups())
versions = {}
missing = set()
def problem(key):
    print("STELAXIS_ENV_ISSUE:" + key, flush=True)
    raise SystemExit(2)
for name, minimum in plan["packages"].items():
    try:
        installed = version(name)
        versions[name] = installed
        if parts(installed) < parts(minimum):
            missing.add(name)
    except PackageNotFoundError:
        missing.add(name)
def inspect_classes():
    for item in plan["classes"]:
        package, symbol = item.split(".")
        try:
            getattr(import_module(package), symbol)
        except (ImportError, AttributeError, RuntimeError, OSError):
            missing.add(package)
def hardware():
    import torch
    if plan["gpu"]:
        if not torch.cuda.is_available() or torch.cuda.device_count() < plan["count"]:
            problem("device_count")
        if plan["precision"] == "bf16" and not torch.cuda.is_bf16_supported(including_emulation=False):
            problem("bf16")
        if plan["attention"] == "flash" and not torch.backends.cuda.is_flash_attention_available():
            problem("flash")
    return {"cuda": torch.version.cuda, "devices": [torch.cuda.get_device_name(i)
            for i in range(torch.cuda.device_count())] if plan["gpu"] else []}`;

// This is emitted only for a confirmed, opt-in target session. The desktop never runs pip.
export const PREPARE_ENV = probe + String.raw`
import subprocess, venv
preferred = plan["preferred"]
for item in sorted(missing):
    if item not in preferred:
        problem(item)
hardware()
inspect_classes()
if missing:
    target = root / ".training-env"
    if target.exists() or target.is_symlink():
        problem("environment_exists")
    pins = root / "gpu-constraints.txt"
    with pins.open("x", encoding="ascii") as f:
        for name in ("torch", "torchvision", "torchaudio", "triton"):
            try:
                release = version(name)
            except PackageNotFoundError:
                continue
            if not re.fullmatch(r"[0-9A-Za-z.+_-]+", release):
                problem(name)
            f.write(name + "==" + release + "\n")
    venv.EnvBuilder(system_site_packages=True, with_pip=True).create(target)
    python = target / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
    packages = [name + "==" + preferred[name] for name in sorted(missing)]
    cmd = [str(python), "-I", "-m", "pip", "--isolated", "--disable-pip-version-check", "--no-input",
           "install", "--no-cache-dir", "--only-binary=:all:", "--constraint", str(pins)] + packages
    if subprocess.run(cmd, cwd=target, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode:
        problem("wheel_install")`;

export const SELECT_ENV = [
  'if [ -e "$root/.training-env" ] || [ -L "$root/.training-env" ]; then',
  '  test -d "$root/.training-env" && test ! -L "$root/.training-env" || exit 2',
  '  export VIRTUAL_ENV="$root/.training-env"',
  '  PY="$VIRTUAL_ENV/bin/python"; if [ ! -x "$PY" ]; then PY="$VIRTUAL_ENV/Scripts/python.exe"; fi',
  '  test -x "$PY" || exit 2', '  export PATH="$(dirname "$PY"):$PATH"', 'fi',
].join('\n');

export const CHECK_ENV = probe + String.raw`
if not missing:
    inspect_classes()
if missing:
    problem(sorted(missing)[0])
env = {"python": sys.version.split()[0], "packages": versions, "hardware": hardware(),
       "prefix": str(Path(sys.prefix).resolve())}
dest = root / "environment.lock.json"
if dest.is_symlink():
    raise SystemExit("invalid environment lock")
if dest.exists():
    if json.loads(dest.read_bytes()) != env:
        problem("environment_changed")
elif sys.argv[3] != "install":
    raise SystemExit("environment has not been verified")
else:
    with dest.open("x", encoding="utf-8") as f:
        json.dump(env, f)
        f.flush()
        os.fsync(f.fileno())`;
