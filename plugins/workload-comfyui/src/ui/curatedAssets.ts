import type { CloudModelOption } from './comfyTypes.js';

// ComfyUI inference components only. Pin the revision and verify each publisher's LFS digest.
const repositories = [
  'Comfy-Org/Krea-2/resolve/588feaf955b08b9ac4723eeb751752ab045dba71',
  'Comfy-Org/MOSS-Image/resolve/2929efe3cdd506c0a430bcfca70a9a8d805cc095',
  'circlestone-labs/Anima/resolve/1bb9a04f43992ebb2ad28bcdb79bf14fc6ddf101',
] as const;

function component(index: 0 | 1 | 2, label: string, path: string, approxBytes: number, sha256: string): CloudModelOption {
  const name = path.split('/').pop()!;
  const category = path.split('/').at(-2)!;
  const targetSubdir = path.startsWith(category + '/') ? '' : category;
  const role = category === 'vae' ? 'vae' : category === 'text_encoders' ? 'text_encoder' : 'transformer';
  const [repoOrUrl, revision] = repositories[index].split('/resolve/');
  return {
    id: 'comfy:' + name, label,
    hint: approxBytes >= 1e9 ? (approxBytes / 1e9).toFixed(1) + ' GB' : Math.ceil(approxBytes / 1e6) + ' MB',
    asset: { role, targetSubdir, sourceType: 'huggingface', repoOrUrl: repoOrUrl!, filename: path, sha256, approxBytes,
      revision: revision!, requiresAuth: false },
  };
}

export const BUILTIN_CLOUD_MODELS: readonly CloudModelOption[] = [
  component(0, 'Krea 2 RAW', 'diffusion_models/krea2_raw_bf16.safetensors',
    26283332608, 'f99bb0ff8e362b77342bc4994e0c50906fe7ef7074864b181b7d48d2fa6d03d7'),
  component(1, 'MOSS Image Base', 'diffusion_models/moss_image_base_bf16.safetensors',
    10164655808, 'cacd158728a1fb9e57c408a922b54752ec71fceb566b3821269927964e62b41f'),
  component(1, 'MOSS Image SFT', 'diffusion_models/moss_image_sft_bf16.safetensors',
    10164655808, 'f96738d8116d78b7316b57c663d8c98591ddafab7488f48e3099b7655e34ab6f'),
  component(2, 'Anima Base 1.0', 'split_files/diffusion_models/anima-base-v1.0.safetensors',
    4182218328, 'bd43b7cffe1ed1153d9c41e7beb2f18cb1273eafbaa3af3edd6a173dc90a006e'),
  component(2, 'Anima Aesthetic 1.1', 'split_files/diffusion_models/anima-aesthetic-v1.1.safetensors',
    4182230656, '3c1868387a3a1ff504bbb87c33678321965ead381fcf87afbd0264daa600c082'),
  component(2, 'Anima Preview 3 Base', 'split_files/diffusion_models/anima-preview3-base.safetensors',
    4182218360, '14fffe8ad5116cd73b9a4696f6a89d7e5f6efdd24b2e4785603aa891a9b2295b'),
  component(0, 'Krea 2 · Qwen3-VL 4B', 'text_encoders/qwen3vl_4b_bf16.safetensors',
    8875719384, '36f3ff447ef59201722e8f9ce6020c9819fdcfba6aa2608c4e09b1c0ce114e34'),
  component(1, 'MOSS Image · Qwen3.5 9B', 'text_encoders/qwen3.5_9b_bf16.safetensors',
    19306312328, '7e6e9f08d598f829cb940e60ac0c698e1f1c27a47daffd7e598cd78c78b4cc53'),
  component(2, 'Anima · Qwen3 0.6B', 'split_files/text_encoders/qwen_3_06b_base.safetensors',
    1192135096, 'cd2a512003e2f9f3cd3c32a9c3573f820bb28c940f73c57b1ddaa983d9223eba'),
  component(0, 'Krea 2 / Anima · Qwen Image VAE', 'vae/qwen_image_vae.safetensors',
    253806246, 'a70580f0213e67967ee9c95f05bb400e8fb08307e017a924bf3441223e023d1f'),
  component(1, 'MOSS Image · VAE', 'vae/flux2-vae.safetensors',
    336211292, '868fe7b343cc8f3a19dbcfcafbc3d5f888802be3f89bd81b65b3621a066ce8f3'),
];
