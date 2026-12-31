"""Separate an explicitly selected validation album before batching and cache warm-up."""
from __future__ import annotations

from collections import Counter
import json
import warnings
import torch

from .data.index import _tags
from .data.stream import ImageBatches


def split_albums(cfg, alignment):
    held = cfg.get("validationDataset")
    if not held:
        return ImageBatches(cfg, alignment=alignment), None
    found = [item for item in cfg["datasets"] if item.get("id") == held]
    if not isinstance(held, str) or len(found) != 1 or found[0].get("isReg"):
        raise ValueError("expected one non-regularization validation album")
    train = [item for item in cfg["datasets"] if item.get("id") != held]
    fixed = dict(found[0], repeats=1, flipAug=False, colorAug=False, randomCrop=False,
                 captionDropout=0., tokenDropout=0., shuffleTokens=False, weight=1., tagFreqWeight=False)
    evaluation = ImageBatches({**cfg, "datasets":[fixed], "seed":0,
                              "runtime":{"numWorkers":0, "pinMemory":False}}, alignment=alignment)
    training = ImageBatches({**cfg, "datasets":train}, alignment=alignment)
    if {item.image_hash for item in evaluation.items}.intersection(item.image_hash for item in training.items):
        raise ValueError("validation images must not overlap training or regularization images")
    return training, evaluation


def tag_frequency(items, *, for_export=False):
    from .checkpoints import safe_export_tag
    seen, tags = set(), {}
    skipped = 0
    for item in items:
        # An image at several resolutions and repeated exposures count once per album.
        key = (item.group, item.path)
        if key not in seen:
            seen.add(key)
            bucket = tags.setdefault("dataset_" + str(item.group + 1), Counter())
            values = _tags(item.caption)
            if for_export:
                filtered = {value for value in values if safe_export_tag(value)}
                skipped += len(values) - len(filtered)
                values = filtered
            bucket.update(values)
    if skipped:
        warnings.warn(f"标签频率已排除 {skipped} 条可能含凭据的标注，训练输入未改变。", RuntimeWarning)
    serialized = json.dumps(tags, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    if for_export and not safe_export_tag(serialized):
        warnings.warn("合并后的标签频率未通过检查，本次权重未写入该统计。", RuntimeWarning)
        return "{}"
    return serialized


def validation_callback(pack, components, batches):
    from .data.features import encoder_on_device
    from .memory import attention
    initial = batches.state_dict()

    @torch.no_grad()
    def measure(model, step, cfg):
        batches.load_state_dict(initial)
        options = {**cfg, "caching":{"cacheLatents":False, "cacheTextEmbeddings":False}}
        device, dtype = components.device, components.dtype
        total = torch.zeros(2, device=device, dtype=torch.float64)
        with encoder_on_device(components.vae, components), encoder_on_device(components.trainable.text_encoder, components), \
                attention(cfg["runtime"]), torch.autocast(device.type, dtype=dtype, enabled=dtype != torch.float32):
            for _ in range(batches.batches_per_epoch):
                batch = next(batches)
                loss = pack.batch_loss(model, batch, options, components=components)
                size = len(batch.image_ids)
                total[0] += loss.detach().double() * size
                total[1] += size
        if torch.distributed.is_initialized():
            torch.distributed.all_reduce(total)
        if not torch.isfinite(total).all() or not total[1]:
            raise ValueError("invalid validation loss")
        return (total[0] / total[1]).item()
    return measure
