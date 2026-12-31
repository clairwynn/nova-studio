import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const trainingRoot = 'plugins/training-engine/runtime/stelaxis_train';
export const trainingFiles = Object.freeze([
  "__init__.py",
  "attention_processors.py",
  "checkpoints/__init__.py",
  "checkpoints/codec.py",
  "checkpoints/interchange.py",
  "checkpoints/random_state.py",
  "checkpoints/retention.py",
  "cli.py",
  "config.py",
  "control/__init__.py",
  "data/__init__.py",
  "data/cache.py",
  "data/features.py",
  "data/index.py",
  "data/media.py",
  "data/media_contract.py",
  "data/pixel_loader.py",
  "data/stream.py",
  "failure.py",
  "health/__init__.py",
  "losses/__init__.py",
  "losses/time_sampling.py",
  "memory.py",
  "model_packs/__init__.py",
  "model_packs/base.py",
  "model_packs/builtin/__init__.py",
  "model_packs/builtin/anima/README.md",
  "model_packs/builtin/anima/__init__.py",
  "model_packs/builtin/anima/adapter.py",
  "model_packs/builtin/anima/pack.json",
  "model_packs/builtin/krea2/README.md",
  "model_packs/builtin/krea2/__init__.py",
  "model_packs/builtin/krea2/adapter.py",
  "model_packs/builtin/krea2/pack.json",
  "model_packs/builtin/moss_image/README.md",
  "model_packs/builtin/moss_image/__init__.py",
  "model_packs/builtin/moss_image/adapter.py",
  "model_packs/builtin/moss_image/pack.json",
  "model_packs/conditioning.py",
  "model_packs/custom_source.py",
  "model_packs/inspection/__init__.py",
  "model_packs/inspection/architecture.py",
  "model_packs/inspection/classifier.py",
  "model_packs/inspection/components.py",
  "model_packs/inspection/formats.py",
  "model_packs/inspection/gguf.py",
  "model_packs/inspection/inventory.py",
  "model_packs/inspection/variants.py",
  "model_packs/latents.py",
  "model_packs/loading.py",
  "model_packs/moss_components.py",
  "model_packs/moss_transformer.py",
  "model_packs/sources.py",
  "networks/__init__.py",
  "networks/lora.py",
  "networks/orthogonal.py",
  "networks/structured.py",
  "optimizers/__init__.py",
  "optimizers/adafactor.py",
  "optimizers/arguments.py",
  "optimizers/automagic.py",
  "optimizers/automagic2.py",
  "optimizers/automagic3.py",
  "optimizers/automagic3_tensors.py",
  "optimizers/native.py",
  "optimizers/prodigy8.py",
  "optimizers/variants.py",
  "parallel.py",
  "preview.py",
  "quantization.py",
  "schedulers/__init__.py",
  "smoke.py",
  "telemetry/__init__.py",
  "tensor_paths.py",
  "trainer.py",
  "training_options.py",
  "training_session.py",
  "validation.py",
  "workers.py"
]);
export const codecs = Object.freeze({
  "codec/dec/webp_dec.wasm": "30fb52fa2a80166d25ba7debf902218904ba1f05ccce9f959f722beff9e2f344",
  "codec/enc/webp_enc.wasm": "b6085bb6702f144e9dc6016d58d230b34a84976bf0d080b7390b4b4b137d6ab7",
  "codec/enc/webp_enc_simd.wasm": "39c279269ec1163b987b6d69749458e3d5b03b9585f58b6ca5455b76b504a305",
  "LICENSE": "8c3690b09c168f196446cf5904332023bbc15eb92b6a7cee470ac829e6a65d20",
  "codec/LICENSE.codec.md": "e293d1dddc9785200b1f58a4f5293543cf8566d9e0b8a3c02fad955035b19f42"
});

export function trainingDataSource(rel, isDirectory) {
  const base = trainingRoot + '/data';
  if (isDirectory) return rel === base;
  return rel.startsWith(base + '/') && trainingFiles.includes(rel.slice(trainingRoot.length + 1));
}

export function pluginResources(projectRoot, assets, requireAsset) {
  for (const name of trainingFiles) {
    const key = trainingRoot + '/' + name;
    assets.set(key, requireAsset(projectRoot, key));
  }
  const dataset = 'plugins/dataset-studio';
  const dependency = path.join(projectRoot, dataset, 'node_modules', '@jsquash', 'webp');
  if (!fs.existsSync(dependency)) throw new Error('缺少 WebP 编解码依赖');
  const root = fs.realpathSync.native(dependency);
  const info = JSON.parse(fs.readFileSync(requireAsset(root, 'package.json'), 'utf8'));
  if (info.name !== '@jsquash/webp' || info.version !== '1.5.0' || info.license !== 'Apache-2.0') {
    throw new Error('WebP 依赖名称、版本或许可不符');
  }
  for (const [name, expected] of Object.entries(codecs)) {
    const file = requireAsset(root, name);
    const hash = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    if (hash !== expected) throw new Error('WebP 资源指纹不匹配 ' + name);
    const output = name === 'LICENSE' ? 'LICENSE.webp.txt' : path.posix.basename(name);
    assets.set(dataset + '/codecs/' + output, file);
  }
}
