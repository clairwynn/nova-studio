import { adapterMetadata } from './v3/adapterDelivery.js';
import { matchesScriptWeight, scriptWeightPattern, scriptWeightsFor, type ScriptWeights } from './v3/scriptArtifacts.js';
import type { ComputeProvider, ComputeSession, PluginContext, RunRecord } from '@stelaxis/plugin-sdk';
import {
  buildBashArtifactFilterSnippet, buildBashSafetensorsCheckSnippet, classifyArtifactPath,
  isResumeInputSameBaseName, isUnchangedResumeInput, normalizeArtifactRelPath,
  resolveResumeInputFingerprint, type WeightFingerprint,
} from './artifactPolicy.js';
import { readTrainingSecrets, redactManifestText, type RunManifestArtifactEntry, type SecretInputList } from './manifestRedaction.js';
import type { ActiveRunControl } from './monitor.js';
import { shQuote } from './policy.js';
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const VERIFIED_LINE_RE = /^STELAXIS_DRIVE_VERIFIED:([0-9a-fA-F]{64}):([0-9]+):(.+)$/;
const [PFX_FLUSH_FAIL, PFX_CORRUPT, PFX_RESUME, PFX_NON_MODEL, PFX_COPY_FAIL, PFX_MISMATCH, PFX_WEIGHTS] = [
  'STELAXIS_DRIVE_FLUSH_FAILED:', 'STELAXIS_DRIVE_SKIPPED_CORRUPT:', 'STELAXIS_DRIVE_SKIPPED_RESUME:',
  'STELAXIS_DRIVE_SKIPPED_NON_MODEL:', 'STELAXIS_DRIVE_COPY_FAILED:', 'STELAXIS_DRIVE_CONTENT_MISMATCH:', 'STELAXIS_DRIVE_WEIGHTS:',
];
const MODEL_PKL_ERE =
  '([._](weight|bias)|lora_(a|b|down|up|te|unet)|model_state_dict'
  + '|(unet|transformer|diffusion_model|text_encoder)\\.|(single|double|down|up)_blocks'
  + '|mid_block|to_(q|k|v|out)|(conv|proj)_(in|out)|time_embed|adapter_model|pytorch_lora)';
const OPTIM_PKL_ERE =
  '(exp_avg(_sq)?|momentum_buffer|weight_decay|amsgrad|(square|grad)_avg|(betas|state)($|[^a-zA-Z0-9_]|[qr]))';

export interface BuildDriveSyncScriptOptions {
  remoteOutputDir: string; driveOutputDir: string; reusedSession: boolean; resumeInputSha256?: string; expectedWeights?: readonly RunManifestArtifactEntry[];
  scriptWeights?:ScriptWeights;
}
export interface DriveSyncOptions {
  secrets?: SecretInputList; resumeInputFingerprint?: WeightFingerprint | null;
  ctx: PluginContext; run: RunRecord; ctrl: ActiveRunControl; provider: ComputeProvider; session: ComputeSession;
  remoteOutputDir: string; useDrive: boolean; driveOutputDir?: string;
  expectedWeights?: readonly RunManifestArtifactEntry[];
  filterVerifiedWeights?: (candidates: readonly string[]) => string[];
}
export interface DriveSyncResult {
  syncedDrive: boolean; driveWeights: string[]; failureReason?: string;
  readbackVerified?: boolean; flushFailed?: boolean; skippedCorruptCount?: number;
}
interface ParsedDriveStdout {
  hasSyncedMarker: boolean; hasEmptyMarker: boolean; hasVerifyFailedMarker: boolean; hasVerifiedLines: boolean;
  hasFlushFailedMarker: boolean; hasFlushAbortedMarker: boolean; hasFlushSkippedReused: boolean;
  invalidVerifiedCount: number; verifiedWeights: string[]; verifiedDetails: Map<string, RunManifestArtifactEntry>; flushFailedReasons: string[];
  skippedCorrupt: string[]; skippedResume: string[]; skippedNonModel: string[]; copyFailed: string[]; contentMismatch: string[];
  resumeFilteredCount: number; nonModelFilteredCount: number;
}

export function buildDriveSyncScript(opts: BuildDriveSyncScriptOptions): string {
  const cleanResumeSha =
    typeof opts.resumeInputSha256 === 'string' && SHA256_HEX_RE.test(opts.resumeInputSha256.trim())
      ? opts.resumeInputSha256.trim().toLowerCase() : '';
  const expectedWeights = opts.expectedWeights, extra=expectedWeights?scriptWeightPattern(opts.scriptWeights):'';
  const adapters = expectedWeights?.some(f => adapterMetadata(f.file));
  const expectedCheck = expectedWeights
    ? [
      'declare -A expected_sha expected_bytes',
      ...expectedWeights.map(({ file, bytes, sha256 }) => "expected_sha[" + shQuote(file) + "]=" + shQuote(sha256)
        + ";expected_bytes[" + shQuote(file) + "]=" + shQuote(String(bytes))),
    ] : [];
  const flushSnippet = opts.reusedSession
    ? 'sync\nm FLUSH_SKIPPED_REUSED\nm SYNCED'
    : [
        'sync', 'FLUSH_RC=0', 'FLUSH_OUT=$({ :', "python3 - <<'PY'", 'try:',
        '    from google.colab import drive', '    drive.flush_and_unmount()',
        "    print('STELAXIS_DRIVE_FLUSH_OK')", 'except Exception as e:',
        "    print('STELAXIS_DRIVE_FLUSH_FAILED:' + ' '.join(str(e).splitlines()))",
        '    raise SystemExit(1)', 'PY', '} 2>&1)||FLUSH_RC=$?',
        'if [ -n "$FLUSH_OUT" ];then printf \'%s\\n\' "$FLUSH_OUT";fi',
        'if [ "$FLUSH_RC" -ne 0 ]||[[ "$FLUSH_OUT" == *STELAXIS_DRIVE_FLUSH_FAILED:* ]];then m FLUSH_ABORTED;exit 0;fi',
        'm SYNCED',
      ].join('\n');

  return [
    'set -euo pipefail',
    `S=${shQuote(opts.remoteOutputDir)};D=${shQuote(opts.driveOutputDir)};R=${shQuote(cleanResumeSha)}`,
    `M_ERE=${shQuote(MODEL_PKL_ERE)};O_ERE=${shQuote(OPTIM_PKL_ERE)}`,
    '[ "$S" != / ]&&S="${S%/}";[ "$D" != / ]&&D="${D%/}"',
    'm(){ printf \'STELAXIS_DRIVE_%s\\n\' "$1";}',
    'q(){ "$@" 2>/dev/null;}',
    '[ -d "$S" ]||{ m EMPTY;exit 0;}',
    ...expectedCheck,
    buildBashArtifactFilterSnippet(),
    buildBashSafetensorsCheckSnippet(),
    'has(){ command -v "$1" >/dev/null 2>&1;}',
    'nh(){ o=${1,,};o=${o//[^0-9a-f]/};[[ "$o" =~ ^[0-9a-f]{64}$ ]]&&printf %s "$o";}',
    'nsha(){ local f="$1" o="" h c',
    'for c in "sha256sum --" "shasum -a 256 --";do has ${c%% *}&&h=$(q $c "$f"||true)&&nh "${h%% *}"&&return;done',
    'has openssl&&h=$(openssl dgst -sha256 < "$f" 2>/dev/null||true)&&nh "${h##* }"&&return',
    '[ -n "$_STP" ]&&nh "$(q "$_STP" -I -c \'import hashlib,sys;h=hashlib.sha256();f=open(sys.argv[1],"rb");[h.update(b)for b in iter(lambda:f.read(65536),b"")];print(h.hexdigest())\' "$f"||true)";return 0;}',
    'noptz(){ local f="$1" mg zl pk e t z=0',
    'has od&&has unzip||return 1',
    'mg=$(q od -An -tx1 -N 4 -- "$f"||true);mg=${mg,,};[ "${mg//[^0-9a-f]/}" = 504b0304 ]||return 1',
    'zl=$(q unzip -Z1 -- "$f")||return 2',
    'pk=$(printf \'%s\\n\' "$zl"|grep -im4 \'\\.pkl$\'||true);[ -n "$pk" ]||return 1',
    'g(){ printf %s "$t"|grep -aEi -- "$1" >/dev/null;}',
    'while IFS= read -r e;do [ -n "$e" ]||continue',
    't=$(q unzip -p -- "$f" "$e"|head -c 524288|tr \'\\0\' \' \'||true);[ -n "$t" ]||continue;g "$M_ERE"&&return 1',
    'if { g param_groups&&g "$O_ERE";}||{ g _last_lr&&g base_lrs&&g last_epoch;}||{ g \'_?growth_factor\'&&g \'_?backoff_factor\';};then z=1;fi',
    'done <<< "$pk";[ "$z" -eq 1 ];}',
    'nsymp(){ local b="$1" c="" g gs;[[ "$2" == */* ]]||return 1;IFS=/ read -ra gs<<<"${2%/*}";for g in "${gs[@]}";do [ -n "$g" ]||continue;c="${c:+$c/}$g";[ -L "$b/$c" ]&&return 0;done;return 1;}',
    'xf(){ m "COPY_FAILED:$rel";fc=$((fc+1));}',
    'declare -a CR=() CS=() VR=();fc=0;mc=0',
    'while IFS= read -r -d \'\' rr;do',
    'rel="${rr#./}";[ -n "$rel" ]||continue;s="$S/$rel";d="$D/$rel";[ ! -L "$s" ]&&[ -f "$s" ]||continue',
    ...(expectedWeights ? ['[[ -n "${expected_sha[$rel]:-}" ]]||continue'] : []),
    extra ? 'case "${rel,,}" in '+extra+') stelaxis_is_model_rel "${rel%.*}.pt" || continue;; *) stelaxis_is_model_rel "$rel" || continue;; esac'
      : adapters ? '[[ "$rel" == exports/*/adapter_config.json || "$rel" == exports/*/adapter_manifest.json ]] || stelaxis_is_model_rel "$rel" || continue'
      : 'stelaxis_is_model_rel "$rel"||{ m "SKIPPED_NON_MODEL:$rel";continue;}',
    'case "${rel,,}" in',
    ...(adapters ? ['*.json)[ -s "$s" ]||continue;;'] : []),
    '*.safetensors)stelaxis_check_safetensors "$s"||{ m "SKIPPED_CORRUPT:$rel";continue;};;',
    '*)[ -s "$s" ]||continue;oz=0;noptz "$s"||oz=$?;[ "$oz" -eq 0 ]&&{ m "SKIPPED_NON_MODEL:$rel";continue;};[ "$oz" -eq 2 ]&&{ m "SKIPPED_CORRUPT:$rel";continue;};;',
    'esac',
    'sh=$(nsha "$s");[ -n "$sh" ]||{ xf;continue;}',
    '[ -n "$R" ]&&[ "$sh" = "$R" ]&&{ m "SKIPPED_RESUME:$rel";continue;}',
    ...(expectedWeights ? [
      'sz=$(wc -c < "$s")||{ xf;continue; };sz="${sz//[^0-9]/}"',
      'if [[ "$sh" != "${expected_sha[$rel]}" || "$sz" != "${expected_bytes[$rel]}" ]];then m "CONTENT_MISMATCH:$rel";xf;continue;fi',
    ] : []),
    'if nsymp "$D" "$rel"||{ [ -d "$d" ]&&[ ! -L "$d" ];}||! q mkdir -p -- "${d%/*}"||{ [ -L "$d" ]&&{ ! q rm -f -- "$d"||[ -L "$d" ];};};then xf;continue;fi',
    'tp="$d.stelaxis.tmp.$$";q rm -f -- "$tp"||true',
    'if [ -e "$tp" ]||[ -L "$tp" ]||! q cp -f -- "$s" "$tp"||[ -L "$tp" ]||! q mv -f -- "$tp" "$d";then q rm -f -- "$tp"||true;xf;continue;fi',
    'CR+=("$rel");CS+=("$sh")',
    extra ? 'done < <(cd "$S"&&q find . -type f ! -type l \\( -iname \'*.safetensors\' -o -iname \'*.ckpt\' -o -iname \'*.pt\' -o '+extra.split('|').map(glob=>'-iname '+shQuote(glob)).join(' -o ')+' \\) -print0|sort -z||true)'
      : adapters ? 'done < <(cd "$S"&&q find . -type f ! -type l \\( -iname \'*.safetensors\' -o -iname \'*.ckpt\' -o -iname \'*.pt\' -o -name \'adapter_config.json\' -o -name \'adapter_manifest.json\' \\) -print0|sort -z||true)'
      : 'done < <(cd "$S"&&q find . -type f ! -type l \\( -iname \'*.safetensors\' -o -iname \'*.ckpt\' -o -iname \'*.pt\' \\) -print0|sort -z||true)',
    '(( ${#CR[@]} == 0 ))&&{ (( fc > 0 ))&&m TARGET_EMPTY||m EMPTY;exit 0;}',
    'sync',
    'for ((i=0;i<${#CR[@]};i++));do',
    'rel="${CR[$i]}";sh="${CS[$i]}";s="$S/$rel";d="$D/$rel"',
    'if [ ! -L "$d" ]&&[ -f "$d" ]&&[ -s "$d" ]&&cmp -s -- "$s" "$d";then',
    'dsh=$(nsha "$d");dsz=$(wc -c < "$d" 2>/dev/null||true);dsz=${dsz//[^0-9]/}',
    'if [ -n "$dsh" ]&&[ "$sh" = "$dsh" ]&&[ -n "$dsz" ]&&[ "$dsz" -gt 0 ]&&{ [[ "${rel,,}" != *.safetensors ]]||stelaxis_check_safetensors "$d";};then m "VERIFIED:$dsh:$dsz:$rel";VR+=("$rel");continue;fi;fi',
    'm "CONTENT_MISMATCH:$rel";mc=$((mc+1))',
    'done',
    '(( ${#VR[@]} == 0 ))&&{ m TARGET_EMPTY;exit 0;}',
    '(( fc > 0 || mc > 0 ))&&{ m VERIFY_FAILED;exit 0;}',
    '(IFS=,;m "WEIGHTS:${VR[*]}")',
    flushSnippet,
  ].join('\n');
}
function isSafeRelativeDrivePath(raw: string): boolean {
  if (!raw || raw.includes('\0')) return false;
  const norm = normalizeArtifactRelPath(raw);
  return Boolean(norm) && !norm.startsWith('/') && !/^[a-zA-Z]:/.test(norm) && !norm.split('/').includes('..');
}

function parseLegacyWeightPayload(payload: string): string[] {
  const trimmed = payload.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try { const p = JSON.parse(trimmed) as unknown; return Array.isArray(p) ? p.filter((x): x is string => typeof x === 'string') : []; }
    catch { return []; }
  }
  return trimmed.split(/[,|;]/);
}

function parseDriveStdout(stdout: string, resumeFp: WeightFingerprint | null, scriptWeights?:ScriptWeights): ParsedDriveStdout {
  const [verifiedSet, legacySet] = [new Set<string>(), new Set<string>()];
  const verifiedDetails = new Map<string, RunManifestArtifactEntry>();
  const [flushFailedReasons, skippedCorrupt, skippedResume, skippedNonModel, copyFailed, contentMismatch] =
    [[] as string[], [] as string[], [] as string[], [] as string[], [] as string[], [] as string[]];
  let [hasSyncedMarker, hasEmptyMarker, hasVerifyFailedMarker, hasVerifiedLines] = [false, false, false, false];
  let [hasFlushFailedMarker, hasFlushAbortedMarker, hasFlushSkippedReused] = [false, false, false];
  let [invalidVerifiedCount, resumeFilteredCount, nonModelFilteredCount] = [0, 0, 0];

  for (const rawLine of stdout.replace(/\r/g, '').split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line === 'STELAXIS_DRIVE_SYNCED') { hasSyncedMarker = true; continue; }
    if (line === 'STELAXIS_DRIVE_EMPTY' || line === 'STELAXIS_DRIVE_TARGET_EMPTY') { hasEmptyMarker = true; continue; }
    if (line === 'STELAXIS_DRIVE_VERIFY_FAILED') { hasVerifyFailedMarker = true; continue; }
    if (line === 'STELAXIS_DRIVE_FLUSH_ABORTED') { hasFlushAbortedMarker = true; continue; }
    if (line === 'STELAXIS_DRIVE_FLUSH_SKIPPED_REUSED') { hasFlushSkippedReused = true; continue; }
    if (line.startsWith(PFX_FLUSH_FAIL)) {
      hasFlushFailedMarker = true;
      const reason = line.slice(PFX_FLUSH_FAIL.length).trim();
      if (reason) flushFailedReasons.push(reason);
      continue;
    }
    if (line.startsWith(PFX_CORRUPT)) { skippedCorrupt.push(line.slice(PFX_CORRUPT.length).trim()); continue; }
    if (line.startsWith(PFX_RESUME)) { skippedResume.push(line.slice(PFX_RESUME.length).trim()); continue; }
    if (line.startsWith(PFX_NON_MODEL)) { skippedNonModel.push(line.slice(PFX_NON_MODEL.length).trim()); continue; }
    if (line.startsWith(PFX_COPY_FAIL)) { copyFailed.push(line.slice(PFX_COPY_FAIL.length).trim()); continue; }
    if (line.startsWith(PFX_MISMATCH)) { contentMismatch.push(line.slice(PFX_MISMATCH.length).trim()); continue; }
    if (line.startsWith('STELAXIS_DRIVE_VERIFIED:')) {
      hasVerifiedLines = true;
      const m = VERIFIED_LINE_RE.exec(line);
      if (!m?.[1] || !m[2] || !m[3]) { invalidVerifiedCount += 1; continue; }
      const [sha256, size, rawRel] = [m[1].toLowerCase(), Number(m[2]), m[3]];
      if (!Number.isSafeInteger(size) || size <= 0 || !isSafeRelativeDrivePath(rawRel)) { invalidVerifiedCount += 1; continue; }
      if (adapterMetadata(rawRel)) {
        verifiedDetails.set(rawRel, { file: rawRel, sha256, bytes: size });
        continue;
      }
      if (!classifyArtifactPath(rawRel).ok && !matchesScriptWeight(scriptWeights,rawRel,size,sha256)) { nonModelFilteredCount += 1; continue; }
      if (isUnchangedResumeInput({ sha256 }, resumeFp)) { resumeFilteredCount += 1; continue; }
      const file = normalizeArtifactRelPath(rawRel);
      verifiedSet.add(file);
      verifiedDetails.set(file, { file, sha256, bytes: size });
      continue;
    }
    if (line.startsWith(PFX_WEIGHTS)) {
      for (const item of parseLegacyWeightPayload(line.slice(PFX_WEIGHTS.length))) {
        if (!isSafeRelativeDrivePath(item)) continue;
        if (!classifyArtifactPath(item).ok) { nonModelFilteredCount += 1; continue; }
        const rel = normalizeArtifactRelPath(item);
        const sameRemoteRel = Boolean(resumeFp?.remoteRelPath && rel.toLowerCase() === resumeFp.remoteRelPath.toLowerCase());
        if (resumeFp && (sameRemoteRel || isResumeInputSameBaseName(rel, resumeFp))) { resumeFilteredCount += 1; continue; }
        legacySet.add(rel);
      }
    }
  }
  return {
    hasSyncedMarker, hasEmptyMarker, hasVerifyFailedMarker, hasVerifiedLines,
    hasFlushFailedMarker, hasFlushAbortedMarker, hasFlushSkippedReused, invalidVerifiedCount,
    verifiedWeights: Array.from(hasVerifiedLines ? verifiedSet : legacySet), verifiedDetails,
    flushFailedReasons, skippedCorrupt, skippedResume, skippedNonModel, copyFailed, contentMismatch,
    resumeFilteredCount, nonModelFilteredCount,
  };
}

function buildDriveFailureReason(
  parsed: ParsedDriveStdout, execClean: boolean, exitCode: number | null, execError: string | undefined,
  stepFilteredOut: boolean, readbackVerified: boolean, flushFailed: boolean,
): string {
  if (parsed.contentMismatch.length > 0) return `Drive 目标读回内容与来源不一致（${parsed.contentMismatch.join(', ')}），未计入有效回传`;
  if (parsed.copyFailed.length > 0) return `Drive 目标复制失败（${parsed.copyFailed.join(', ')}），未计入有效回传`;
  if (parsed.hasVerifiedLines && parsed.invalidVerifiedCount > 0) return 'Drive 同步回执包含无效的模型哈希或内容核验凭据，未计入有效回传';
  if (flushFailed) {
    const detail = parsed.flushFailedReasons.join('; ')
      || (!execClean ? (execError || `exitCode=${exitCode ?? 'unknown'}`)
        : (!parsed.hasSyncedMarker && !parsed.hasFlushAbortedMarker ? '未收到最终落盘完成标记 STELAXIS_DRIVE_SYNCED' : '最终落盘刷新返回异常'));
    return readbackVerified
      ? `目标文件已读回一致，但 Drive 最终落盘刷新失败（${detail}），未计入有效回传`
      : `Drive 最终落盘刷新失败（${detail}），未计入有效回传`;
  }
  if (!execClean) return `Drive 同步命令执行失败：${execError || `exitCode=${exitCode ?? 'unknown'}`}`;
  if (stepFilteredOut) return 'Drive 同步的模型权重未通过优雅早停当前步核验（仅有旧步或非当前步权重），未计入有效回传';
  const hasResumeOnly = parsed.skippedResume.length > 0 || parsed.resumeFilteredCount > 0;
  const hasNonModelOnly = parsed.skippedNonModel.length > 0 || parsed.nonModelFilteredCount > 0;
  if (parsed.skippedCorrupt.length > 0) {
    const list = parsed.skippedCorrupt.filter(Boolean).join(', ');
    return list
      ? `远端输出仅检测到截断或损坏的模型文件（${list}），未核验到完整有效模型权重，未计入 Drive 有效回传`
      : '远端输出仅检测到截断或损坏的模型文件，未核验到完整有效模型权重，未计入 Drive 有效回传';
  }
  if (hasResumeOnly && hasNonModelOnly) return '远端输出仅检测到未变更续训输入或优化器/训练状态文件，未产出本次有效模型权重，未计入 Drive 有效回传';
  if (hasResumeOnly) return '远端输出仅检测到未变更的续训输入文件，未产出本次新模型权重，未计入 Drive 有效回传';
  if (hasNonModelOnly) return '远端输出仅检测到优化器或训练状态等非模型文件，未核验到有效模型权重，未计入 Drive 有效回传';
  if (!parsed.hasSyncedMarker && !parsed.hasEmptyMarker) return 'Drive 同步未收到最终完成标记（STELAXIS_DRIVE_SYNCED），未计入有效回传';
  return '远端或 Drive 目标目录无有效非空模型权重文件，未计入有效回传';
}

export async function syncOutputsToDrive(opts: DriveSyncOptions): Promise<DriveSyncResult> {
  const { ctx, run, ctrl, provider, session, remoteOutputDir, driveOutputDir } = opts;
  if (!opts.useDrive || !driveOutputDir || ctrl.cancelled) return { syncedDrive: false, driveWeights: [] };
  const secrets = opts.secrets ?? readTrainingSecrets(ctx);
  const ctrlWithFp = ctrl as ActiveRunControl & { resumeInputFingerprint?: WeightFingerprint };
  const resumeFp = opts.resumeInputFingerprint !== undefined
    ? opts.resumeInputFingerprint : await resolveResumeInputFingerprint(run, ctrlWithFp.resumeInputFingerprint);
  const scriptWeights=scriptWeightsFor(run,remoteOutputDir);
  if(scriptWeights instanceof Error)return {syncedDrive:false,driveWeights:[],failureReason:scriptWeights.message};
  const script = buildDriveSyncScript({
    remoteOutputDir, driveOutputDir, reusedSession: Boolean(session.reused), resumeInputSha256: resumeFp?.sha256, expectedWeights: opts.expectedWeights,scriptWeights,
  });
  try {
    const syncRes = await provider.exec(session, script, { timeoutMs: 300_000, signal: ctrl.abort.signal });
    const parsed = parseDriveStdout(syncRes.stdout ?? '', resumeFp,scriptWeights);
    const filtered = opts.filterVerifiedWeights ? opts.filterVerifiedWeights(parsed.verifiedWeights) : parsed.verifiedWeights;
    const receiptMatches = !opts.expectedWeights || opts.expectedWeights.every((expected) => {
      const actual = parsed.verifiedDetails.get(expected.file);
      return actual?.bytes === expected.bytes && actual.sha256 === expected.sha256;
    });
    const execClean = syncRes.ok && (syncRes.exitCode === null || syncRes.exitCode === 0);
    const readbackVerified = !parsed.hasEmptyMarker && !parsed.hasVerifyFailedMarker
      && parsed.copyFailed.length === 0 && parsed.contentMismatch.length === 0
      && parsed.invalidVerifiedCount === 0 && filtered.length > 0 && receiptMatches;
    const flushFailed = parsed.hasFlushFailedMarker || parsed.hasFlushAbortedMarker
      || (readbackVerified && (!execClean || !parsed.hasSyncedMarker));
    const skippedCorruptCount = parsed.skippedCorrupt.length;
    const synced = execClean && readbackVerified && !flushFailed && parsed.hasSyncedMarker;
    if (synced) {
      const skipNote = skippedCorruptCount > 0 ? `，已跳过 ${skippedCorruptCount} 个截断/损坏文件` : '';
      const modeNote = parsed.hasFlushSkippedReused ? '（复用会话仅 sync 未强制卸载）' : '（已完成 Drive 最终落盘刷新）';
      ctx.runs.appendLog(run.id, 'info', `[+] 有效模型权重已强覆盖同步并读回核验写入 Google Drive（${filtered.length} 个权重文件${skipNote}）${modeNote}`);
      return { syncedDrive: true, driveWeights: filtered, readbackVerified: true, flushFailed: false, skippedCorruptCount };
    }
    const stepFilteredOut = parsed.verifiedWeights.length > 0 && filtered.length === 0;
    const failureReason = redactManifestText(!receiptMatches && parsed.hasSyncedMarker && !parsed.hasFlushFailedMarker && !parsed.hasFlushAbortedMarker
      ? 'Drive 读回结果与冻结权重清单不一致，已保留云卡' : buildDriveFailureReason(parsed, execClean, syncRes.exitCode, syncRes.error, stepFilteredOut, readbackVerified, flushFailed), secrets);
    ctx.runs.appendLog(run.id, 'warn', `[!] ${failureReason}`);
    return { syncedDrive: false, driveWeights: [], failureReason, readbackVerified, flushFailed, skippedCorruptCount };
  } catch (err) {
    const failureReason = redactManifestText(`Drive 同步异常：${err instanceof Error ? err.message : String(err)}`, secrets);
    ctx.runs.appendLog(run.id, 'warn', `[!] ${failureReason}`);
    return { syncedDrive: false, driveWeights: [], failureReason, readbackVerified: false, flushFailed: false, skippedCorruptCount: 0 };
  }
}
