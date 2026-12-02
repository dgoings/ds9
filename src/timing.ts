// Opt-in step timing. With DS9_TIMING=1 set, each timed step writes one line to stderr when it ends, failed or not:
// "ds9 timing: <step> <ms>ms". Unset, a timed step is the step and nothing else. Never on stdout, so --json is untouched.
export async function timed<T>(step: string, fn: () => Promise<T>): Promise<T> {
  if (process.env.DS9_TIMING !== "1") return fn();
  const start = performance.now();
  try { return await fn(); } finally {
    process.stderr.write(`ds9 timing: ${step} ${Math.round(performance.now() - start)}ms\n`);
  }
}
