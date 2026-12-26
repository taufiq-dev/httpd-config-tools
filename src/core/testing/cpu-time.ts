/**
 * The clock of the timing tests: the processor time this process has used,
 * in milliseconds. On a busy machine a test waits for its turn, and a clock
 * on the wall counts the waiting. This one does not, so a limit says
 * something about the code and not about what else is running.
 *
 * Only for work that is not asynchronous. Take the time before and after,
 * as with `performance.now()`.
 */
export function cpuMs(): number {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1000;
}
