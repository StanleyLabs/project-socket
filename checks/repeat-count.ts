/** Full count when FULL_TESTS=1, otherwise the small count. */
export function repeatCount(full: number, small: number): number {
  return process.env['FULL_TESTS'] === '1' ? full : small;
}
