/** Progress and status listeners are advisory. Their failures cannot change a cloud receipt. */
export function notifyProvisionObserver<Args extends unknown[]>(
  observer: ((...args: Args) => unknown) | undefined, ...args: Args
): void {
  try {
    const outcome = observer?.(...args);
    if (outcome !== undefined) void Promise.resolve(outcome).catch(() => {});
  } catch { /* Keep the confirmed cloud outcome even if its observer is unavailable. */ }
}
