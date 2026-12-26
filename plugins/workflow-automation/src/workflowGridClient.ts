export const MAX_GRID = 12;

function parsePositiveList(raw: string, integerOnly: boolean): { values: number[]; error: string | null } {
  const tokens = raw.split(/[,\s，]+/).map((s) => s.trim()).filter(Boolean);
  if (!tokens.length) return { values: [], error: '至少填写 1 项' };
  const values: number[] = [];
  for (const tok of tokens) {
    const n = Number(tok);
    if (!Number.isFinite(n) || n <= 0 || (integerOnly && !Number.isInteger(n))) return { values: [], error: `「${tok}」须为${integerOnly ? '正整数' : '正数'}` };
    values.push(n);
  }
  return { values, error: null };
}

export const formatGridLr = (rate: number): string => rate < 0.01 ? rate.toExponential().replace(/\.?0+e/, 'e').replace('e+', 'e') : String(rate);

export function evaluateGridInputs(grid: { name: string; lr: string; rank: string; steps: string; estCu: string }) {
  const lr = parsePositiveList(grid.lr, false), rk = parsePositiveList(grid.rank, true), st = parsePositiveList(grid.steps, true);
  const est = Number(grid.estCu), perJobCu = Number.isFinite(est) && est >= 0 ? est : 0;
  const errors: string[] = [];
  if (lr.error) errors.push(`学习率：${lr.error}`); if (lr.values.length > 4) errors.push('学习率最多 4 项');
  if (rk.error) errors.push(`Rank：${rk.error}`); if (rk.values.length > 4) errors.push('Rank 最多 4 项');
  if (st.error) errors.push(`步数：${st.error}`); if (st.values.length > 3) errors.push('步数最多 3 项');
  const total = lr.values.length * rk.values.length * st.values.length;
  if (total > MAX_GRID) errors.push(`总组合数 ${total} 超过硬上限 ${MAX_GRID}，请缩减参数轴`);
  const titles: string[] = [];
  if (!errors.length) {
    let i = 1;
    for (const l of lr.values) for (const r of rk.values) for (const s of st.values) titles.push(`${grid.name.trim() || 'sweep'} #${String(i++).padStart(2, '0')} (lr=${formatGridLr(l)}, r=${r}, s=${s})`);
  }
  return { lr: lr.values, rk: rk.values, st: st.values, perJobCu, total, errors, titles };
}
