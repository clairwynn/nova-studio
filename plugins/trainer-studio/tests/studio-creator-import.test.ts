import { describe, expect, it } from 'vitest';
import { optimizerIds } from '../src/trainFields.js';
import { applyImport, previewImport } from '../src/workbench/parameterImport.js';
import { startSettings, type Catalog, type Sheet } from '../src/workbench/state.js';

const fixture = [
  '模型: moss_image_base_bf16.safetensors | 文本编码器: qwen_bf16.safetensors',
  'VAE: flux2-vae.safetensors | 学习率调度: cosine_with_warmup / warmup: 100',
  '学习率: 1E-4 / weight_decay: 1e-5 | 优化器 Automagic3 (min_lr: 1e-5, max_lr: 1e-3)',
  '训练分辨率1024 | 多分辨率分桶: 开启 | 步长: 16',
  '网络维度 dim: 32 / alpha: 16',
  '步数4000',
  '500步一轮',
  '混合精度: bf16 / LoRA 精度: fp32',
  '训练文本编码器: 关闭',
  'Latent 缓存: 开启 / 文本编码器缓存: 开启',
  'Batch Size: 2 / 梯度累积: 1',
  '梯度检查点: 关闭 / 注意力加速: sdpa',
  '数据加载线程4',
  'EMA: 关闭 / Min-SNR: 关闭',
  '任务名: 模拟样本',
].join('\n');
const catalog:Catalog={albums:[],packs:[],providers:[],storage:false,drive:false,workflow:false,comfy:null,engine:true};
const sheet:Sheet={config:{mode:'engine',datasets:[{id:'synthetic',resolution:[768]}]},
  settings:startSettings(catalog,'L4')};

describe('creator parameter paste',()=>{
  it('maps the full mixed-format fixture and keeps filenames unbound',()=>{
    const preview=previewImport(fixture,optimizerIds);
    expect(preview.issues).toEqual([]);
    expect(preview.changes).toHaveLength(27);
    expect(preview.pending.map(c=>c.path)).toEqual(['transformer','text_encoder','vae']);
    const next=applyImport(sheet,preview);
    expect(next.config).toMatchObject({
      jobName:'模拟样本',horizonMode:'steps',steps:4000,resolution:1024,datasets:[{resolution:[768]}],
      saving:{saveEverySteps:500,ema:{enabled:false}},scheduler:{type:'cosine_with_warmup',warmupSteps:100},
      optimizer:{type:'automagic3',lr:0.0001,weightDecay:0.00001,args:{minLr:0.00001,maxLr:0.001}},
      runtime:{mixedPrecision:'bf16',loraPrecision:'fp32',numWorkers:4,gradientCheckpointing:false},
    });
    expect(next.config.assets).toBeUndefined();
    expect(next.settings.pendingAssets?.vae).toBe('flux2-vae.safetensors');
  });
  it('understands nested YAML, TOML, KEY=VALUE and blocks secrets without echoing them',()=>{
    const yaml='optimizer:\n  type: Automagic3\n  lr: 2e-4\n  args:\n    min_lr: 1e-6\n    polarity_history: 16\n    unexpected: 1\nnetwork:\n  dim: 64\n  alpha: 32\nscheduler:\n  type: constant_with_warmup\n  warmup: 50';
    const toml='[runtime]\nnum_workers = 4\n[runtime.custom]\nsecret = "hf_verysecret"\nOPENAI_API_KEY=sk-testsecretvalue123456';
    const preview=previewImport(yaml+'\n'+toml,optimizerIds);
    expect(preview.changes.map(({path,value})=>[path,value])).toEqual([
      ['optimizer.type','automagic3'],['optimizer.lr',0.0002],['optimizer.args.minLr',0.000001],
      ['optimizer.args.polarityHistory',16],['network.linearDim',64],['network.linearAlpha',32],
      ['scheduler.type','constant_with_warmup'],['scheduler.warmupSteps',50],['runtime.numWorkers',4],
    ]);
    expect(preview.issues).toHaveLength(4);
    expect(JSON.stringify(preview)).not.toContain('hf_verysecret');
    expect(JSON.stringify(preview)).not.toContain('sk-testsecretvalue123456');
  });
  it('maps the exact Doc 08 MOSS Image 30-line sample with constant/warmup=0 and resolution linkage',()=>{
    const doc08Sample=[
      '模型: moss_image_base_bf16.safetensors       | 文本编码器: qwen3.5_9b_bf16.safetensors',
      'VAE: flux2-vae.safetensors                 | 学习率调度: constant / warmup: 0',
      '学习率: 1E-4 / weight_decay: 1e-5          | 优化器: Automagic3 (min_lr: 1e-5, max_lr: 1e-3)',
      '训练分辨率: 1024 / 多分辨率分桶: 开启 / 步长: 16',
      '网络维度 dim: 32 / alpha: 16               | 步数: 4000 / 500 步一轮 (saveEverySteps)',
      '混合精度: bf16 / LoRA 精度: fp32           | 训练文本编码器: 关闭',
      'Latent 缓存: 开启 / 文本编码器缓存: 开启     | Batch Size: 2 / 梯度累积: 1',
      '梯度检查点: 关闭 / 注意力加速: sdpa         | 数据加载线程: 4',
      'EMA: 关闭 / Min-SNR: 关闭                  | 任务名: moss画风lora',
    ].join('\n');
    const preview=previewImport(doc08Sample,optimizerIds);
    expect(preview.issues).toEqual([]);
    expect(preview.changes).toHaveLength(27);
    expect(preview.pending).toHaveLength(3);
    const next=applyImport(sheet,preview);
    expect(next.config).toMatchObject({
      jobName:'moss画风lora',steps:4000,resolution:1024,batchSize:2,gradAccum:1,
      bucketing:{enabled:true,step:16,maxRes:1024},
      network:{linearDim:32,linearAlpha:16,trainTextEncoder:false},
      scheduler:{type:'constant',warmupSteps:0,warmupRatio:null},
      optimizer:{type:'automagic3',lr:0.0001,weightDecay:0.00001,args:{minLr:0.00001,maxLr:0.001}},
      runtime:{mixedPrecision:'bf16',loraPrecision:'fp32',gradientCheckpointing:false,attentionBackend:'sdpa',numWorkers:4},
      caching:{cacheLatents:true,cacheTextEmbeddings:true},
      saving:{saveEverySteps:500,ema:{enabled:false}},diffusion:{minSnrGamma:null},
    });
    expect(next.config.datasets).toEqual([{id:'synthetic',resolution:[768]}]);
    expect(next.settings.pendingAssets).toEqual({
      transformer:'moss_image_base_bf16.safetensors',
      text_encoder:'qwen3.5_9b_bf16.safetensors',
      vae:'flux2-vae.safetensors',
    });
  });
  it('does not label imported filenames as verified by a previous model receipt',()=>{
    const evidence={modelPackId:'moss_image',source:'fixture',sha256:'a'.repeat(64),proofId:'old',variant:'base',derivative:'original'};
    const prior:Sheet={...sheet,config:{...sheet.config,sampling:{enabled:false,useEma:true}},
      settings:{...sheet.settings,evidence,assets:{transformer:'original.safetensors'},modelComponents:{}}};
    const next=applyImport(prior,previewImport('模型: new.safetensors | EMA: 关闭',optimizerIds));
    expect(next.settings.evidence).toBeUndefined();
    expect(next.settings.modelComponents).toBeUndefined();
    expect(next.settings.pendingAssets).toEqual({transformer:'new.safetensors'});
    expect(next.settings.assets).toEqual({transformer:'original.safetensors'});
    expect(next.config.sampling).toEqual({enabled:false,useEma:false});
    expect(prior.settings.evidence).toEqual(evidence);
    expect(applyImport(prior,previewImport('学习率: 0.001',optimizerIds)).settings.evidence).toEqual(evidence);
  });
  it('leaves locked or script sheets intact',()=>{
    const preview=previewImport(fixture,optimizerIds);
    const locked:Sheet={...sheet,config:{...sheet.config,rawOverride:{locked:true}}};
    const script:Sheet={...sheet,config:{...sheet.config,mode:'script'}};
    expect(applyImport(locked,preview)).toBe(locked);
    expect(applyImport(script,preview)).toBe(script);
  });
  it('keeps constant scheduler when pasting warmup: 0 onto a sheet with existing warmup',()=>{
    const prior:Sheet={...sheet,config:{...sheet.config,scheduler:{type:'cosine',warmupSteps:100,warmupRatio:0.05}}};
    const next=applyImport(prior,previewImport('学习率调度: constant / warmup: 0',optimizerIds));
    expect(next.config.scheduler).toMatchObject({type:'constant',warmupSteps:0,warmupRatio:null});
  });
});
