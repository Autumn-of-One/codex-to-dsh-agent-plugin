export const maxWaitSec = 12 * 60 * 60;

export function waitSeconds(value) {
  return Math.max(1, Math.min(maxWaitSec, Number(value) || maxWaitSec));
}
