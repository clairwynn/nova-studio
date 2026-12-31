/** Store and submit the exact MiB selected. A custom provider default is never rounded to a preset. */
export function sessionVramOptions(defaultMib: number, currentMib = defaultMib) {
  return [...new Set([0, 22 * 1024, 40 * 1024, 70 * 1024, defaultMib, currentMib])]
    .sort((a, b) => a - b)
    .map(mib => ({
      value: String(mib),
      label: !mib ? '不限' : mib % 1024 ? mib + ' MiB' : (mib / 1024) + 'G',
    }));
}

export const runtimeMinutes = (seconds: number | null) => seconds === null ? '' : String(seconds / 60);
