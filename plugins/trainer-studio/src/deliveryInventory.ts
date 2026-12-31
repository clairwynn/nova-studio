import path from 'node:path';
import { adapterMetadata } from './v3/adapterDelivery.js';
import { buildBashArtifactFilterSnippet, classifyArtifactPath, isUnchangedResumeInput, type WeightFingerprint } from './artifactPolicy.js';
import { isAllowedSampleRelPath, isSmokeArtifactPath, sanitizeDeliveryRelPath, SMOKE_ERE } from './deliveryArtifactPaths.js';
import { shQuote } from './policy.js';
import { matchesScriptWeight, scriptWeightPattern, type ScriptWeights } from './v3/scriptArtifacts.js';
import type { CollectRemoteDeliveryInventoryOptions, DeliveryFileKind, RemoteDeliveryFileEntry, RemoteDeliveryInventoryResult } from './deliveryChunked.js';

const INVENTORY_PREFIX = 'STELAXIS_DELIVERY_INVENTORY:';
const SHA256_RE = /^[0-9a-f]{64}$/i;
const normCmp = (p: string) => process.platform === 'win32' ? p.toLowerCase() : p;
const errMsg = (e: unknown) => e instanceof Error ? e.message : String(e);

export function buildRemoteDeliveryInventoryScript(opts: { remoteOutputDir: string; remoteRunDir?: string; resumeInputSha256?: string; scriptWeights?:ScriptWeights }): string {
  const extra=scriptWeightPattern(opts.scriptWeights);
  const cleanResume = typeof opts.resumeInputSha256 === 'string' && SHA256_RE.test(opts.resumeInputSha256.trim()) ? opts.resumeInputSha256.trim().toLowerCase() : '';
  return [
    `set -euo pipefail\nS=${shQuote(opts.remoteOutputDir)};R=${shQuote(opts.remoteRunDir ?? '')};RF=${shQuote(cleanResume)}\n[ "$S" = / ]||S="\${S%/}";[ -z "$R" ]||[ "$R" = / ]||R="\${R%/}";echo '${INVENTORY_PREFIX}BEGIN'`,
    `inventory_error(){ printf '${INVENTORY_PREFIX}ERROR:%s\\n' "$1";exit 1; }\n[ -d "$S" ]&&[ ! -L "$S" ]||inventory_error 'remote artifact directory is unavailable'`,
    buildBashArtifactFilterSnippet(),
    `_SMK=${shQuote(SMOKE_ERE)}\nstelaxis_is_smoke_rel(){ local l="\${1,,}" g b s _d;l="\${l#./}";IFS=/ read -ra _d<<<"$l";for g in "\${_d[@]}";do [ -n "$g" ]&&[[ "$g" =~ $_SMK ]]&&return 0;done;b="\${l##*/}";s="\${b%.*}";[[ "$s" =~ $_SMK ]];}`,
    'has(){ command -v "$1" >/dev/null 2>&1;};nh(){ local o="${1,,}";o="${o//[^0-9a-f]/}";[[ "$o" =~ ^[0-9a-f]{64}$ ]]&&printf %s "$o";}\nnsz(){ local z;z=$(wc -c < "$1" 2>/dev/null||true);z="${z//[^0-9]/}";printf %s "$z";}',
    'nsha(){ local f="$1" h="" c;for c in "sha256sum --" "shasum -a 256 --";do if has ${c%% *};then h=$($c "$f" 2>/dev/null||true);nh "${h%% *}"&&return 0;fi;done;if has openssl;then h=$(openssl dgst -sha256 < "$f" 2>/dev/null||true);nh "${h##* }"&&return 0;fi;for p in python3 python;do if has "$p";then h=$("$p" -I -c \'import hashlib,sys;h=hashlib.sha256();f=open(sys.argv[1],"rb");[h.update(b)for b in iter(lambda:f.read(65536),b"")];print(h.hexdigest())\' "$f" 2>/dev/null||true);nh "$h"&&return 0;fi;done;return 1;}',
    'inventory_fingerprint(){ sz=$(nsz "$1");sh=$(nsha "$1")||inventory_error "cannot hash artifact: $1";[[ "$sz" =~ ^[0-9]+$ ]]&&[ "$sz" -gt 0 ]||inventory_error "artifact is empty or unreadable: $1"; }',
    `L=$(mktemp)\ntrap 'rm -f -- "$L"' EXIT\n(cd "$S"&&find . -type f -print0|sort -z) >"$L"||inventory_error 'cannot enumerate remote artifacts'`,
    `while IFS= read -r -d '' rr;do rel="\${rr#./}";[ -n "$rel" ]||continue;f="$S/$rel";[ ! -L "$f" ]&&[ -f "$f" ]||inventory_error "artifact changed during inventory: $rel"\nif stelaxis_is_smoke_rel "$rel";then echo "${INVENTORY_PREFIX}SKIPPED:smoke:$rel";continue;fi;lc="\${rel,,}";case "$lc" in`,
    `exports/*/adapter_manifest.json|exports/*/adapter_config.json) inventory_fingerprint "$f";echo "${INVENTORY_PREFIX}FILE:adapter:$sz:$sh:$rel";;`,
    ...(extra ? [extra + ') stelaxis_is_model_rel "${rel%.*}.pt" || continue;inventory_fingerprint "$f";echo "' + INVENTORY_PREFIX + 'FILE:weight:$sz:$sh:$rel";;'] : []),
    `*.safetensors|*.ckpt|*.pt) stelaxis_is_model_rel "$rel"||{ echo "${INVENTORY_PREFIX}SKIPPED:non_model:$rel";continue;};inventory_fingerprint "$f";if [ -n "$RF" ]&&[ "$sh" = "$RF" ];then echo "${INVENTORY_PREFIX}SKIPPED:resume:$rel";continue;fi;echo "${INVENTORY_PREFIX}FILE:weight:$sz:$sh:$rel";;`,
    `*.png|*.jpg|*.jpeg|*.webp) case "/$lc/" in */.*|*/tmp/*|*/temp/*|*/cache/*|*/__pycache__/*|*/optimizer_state/*|*/optimizer_states/*|*/resume_inputs/*) echo "${INVENTORY_PREFIX}SKIPPED:sample:$rel";continue;;esac;inventory_fingerprint "$f";echo "${INVENTORY_PREFIX}FILE:sample:$sz:$sh:$rel";;`,
    `esac;done < "$L"\nF="\${R:-$S}/train.log"\nif [ ! -L "$F" ]&&[ -f "$F" ];then inventory_fingerprint "$F";echo "${INVENTORY_PREFIX}LOG:$sz:$sh:$F";fi\necho '${INVENTORY_PREFIX}END'`,
  ].join('\n');
}
function parseInventoryStdout(stdout: string, remoteOutputDir: string, resumeFp: WeightFingerprint | null, remoteRunDir?: string, scriptWeights?:ScriptWeights): RemoteDeliveryInventoryResult {
  const baseOut = remoteOutputDir.replace(/\/+$/, ''), byRel = new Map<string, RemoteDeliveryFileEntry>();
  let [hasBegin, hasEnd, malformed, skippedCount] = [false, false, false, 0];
  const push = (kind: DeliveryFileKind, rawRel: string, remotePath: string, bytes: number, shaRaw: string): void => {
    const sha256 = shaRaw.toLowerCase(), relPath = sanitizeDeliveryRelPath(rawRel);
    if (!relPath || !remotePath || !Number.isSafeInteger(bytes) || bytes <= 0 || !SHA256_RE.test(sha256)
      || (kind === 'log' && (relPath !== 'train.log' || path.posix.normalize(remotePath) !== path.posix.join(remoteRunDir || baseOut, 'train.log')))
      || (kind !== 'log' && path.posix.normalize(remotePath) !== path.posix.join(baseOut, relPath))) { malformed = true; return; }
    if (isSmokeArtifactPath(relPath)
      || (kind === 'adapter' && (!adapterMetadata(relPath) || bytes > 4 * 1024 ** 2))
      || (kind === 'weight' && ((!classifyArtifactPath(relPath).ok && !matchesScriptWeight(scriptWeights,relPath,bytes,sha256))
          || (resumeFp && isUnchangedResumeInput({ size: bytes, sha256 }, resumeFp))))
      || (kind === 'sample' && !isAllowedSampleRelPath(relPath))) { skippedCount += 1; return; }
    const key = normCmp(relPath);
    if (byRel.has(key)) { malformed = true; return; }
    byRel.set(key, { relPath, remotePath, kind, bytes, sha256 });
  };
  for (const raw of stdout.replace(/\r/g, '').split('\n')) {
    const line = raw.trim();
    if (!line.startsWith(INVENTORY_PREFIX)) continue;
    const body = line.slice(INVENTORY_PREFIX.length);
    if (body === 'BEGIN' && !hasBegin && !hasEnd) { hasBegin = true; continue; }
    if (body === 'END' && hasBegin && !hasEnd) { hasEnd = true; continue; }
    if (!hasBegin || hasEnd) { malformed = true; continue; }
    if (body.startsWith('ERROR:')) return { ok: false, mode: 'inventory', entries: [], totalBytes: 0, weightCount: 0, skippedCount, error: body.slice(6).trim() || '远端清单采集失败' };
    if (body.startsWith('SKIPPED:')) { skippedCount += 1; continue; }
    const fm = /^FILE:(weight|sample|log|adapter):(\d+):([0-9a-fA-F]{64}):(.+)$/.exec(body), lm = fm ? null : /^LOG:(\d+):([0-9a-fA-F]{64}):(.+)$/.exec(body);
    if (fm) push(fm[1] as DeliveryFileKind, fm[4]!, `${baseOut}/${fm[4]!}`, Number(fm[2]), fm[3]!);
    else if (lm) push('log', 'train.log', lm[3]!.trim(), Number(lm[1]), lm[2]!);
    else if (body.startsWith('JSON:')) {
      try {
        const parsed: unknown = JSON.parse(body.slice(5));
        for (const it of Array.isArray(parsed) ? parsed : [parsed]) {
          if (!it || typeof it !== 'object' || Array.isArray(it)) { malformed = true; continue; }
          const r = it as Record<string, unknown>, k = r.kind === 'weight' || r.kind === 'log' || r.kind === 'sample' || r.kind === 'adapter' ? r.kind : null;
          if (k && typeof r.relPath === 'string' && typeof r.bytes === 'number' && typeof r.sha256 === 'string') push(k, r.relPath, typeof r.remotePath === 'string' && r.remotePath.trim() ? r.remotePath.trim() : `${baseOut}/${r.relPath}`, r.bytes, r.sha256);
          else malformed = true;
        }
      } catch { malformed = true; }
    } else malformed = true;
  }
  if (!hasBegin && byRel.size === 0 && !hasEnd && !malformed) return { ok: false, mode: 'legacy_fallback', entries: [], totalBytes: 0, weightCount: 0, skippedCount };
  if (malformed || !hasBegin || !hasEnd) return { ok: false, mode: 'inventory', entries: [], totalBytes: 0, weightCount: 0, skippedCount, error: '远端交付清单不完整或包含无效条目' };
  const entries = Array.from(byRel.values()).sort((a, b) => a.relPath.localeCompare(b.relPath));
  return { ok: true, mode: 'inventory', entries, totalBytes: entries.reduce((s, e) => s + e.bytes, 0), weightCount: entries.filter((e) => e.kind === 'weight').length, skippedCount };
}
export async function collectRemoteDeliveryInventory(opts: CollectRemoteDeliveryInventoryOptions): Promise<RemoteDeliveryInventoryResult> {
  const empty = (mode: 'inventory' | 'legacy_fallback', error?: string): RemoteDeliveryInventoryResult => ({ ok: false, mode, entries: [], totalBytes: 0, weightCount: 0, skippedCount: 0, ...(error ? { error } : {}) });
  if (opts.signal?.aborted) return empty('inventory', '产物清单采集已取消');
  if (typeof opts.provider.exec !== 'function') return empty('legacy_fallback');
  try {
    const res = await opts.provider.exec(opts.session, buildRemoteDeliveryInventoryScript({ remoteOutputDir: opts.remoteOutputDir, remoteRunDir: opts.remoteRunDir, resumeInputSha256: opts.resumeInputFingerprint?.sha256, scriptWeights:opts.scriptWeights }), { timeoutMs: opts.timeoutMs ?? 120_000, signal: opts.signal });
    if (opts.signal?.aborted) return empty('inventory', '产物清单采集已取消');
    if (!res.ok || (res.exitCode !== null && res.exitCode !== undefined && res.exitCode !== 0)) return empty('inventory', res.error || res.stderr || '远端交付清单采集失败');
    if (!(res.stdout ?? '').includes(INVENTORY_PREFIX)) return empty('legacy_fallback');
    return parseInventoryStdout(res.stdout ?? '', opts.remoteOutputDir, opts.resumeInputFingerprint ?? null, opts.remoteRunDir, opts.scriptWeights);
  } catch (err) { return empty('inventory', errMsg(err)); }
}
