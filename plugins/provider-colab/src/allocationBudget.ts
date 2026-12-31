/** A positive estimate can spend the free amount exactly. The starting balance
 * itself must still be strictly above the reserve, even without an estimate. */
export function coversAllocation(balance: number, reserve: number, estimate = 0): boolean {
  return Number.isFinite(balance) && Number.isFinite(reserve) && reserve >= 0 &&
    Number.isFinite(estimate) && estimate >= 0 && balance > reserve && balance >= reserve + estimate;
}
