/**
 * Captures everything written to stdout/stderr (where the logger, and any stray
 * console.error from a library, write) while `run` executes. Used to prove that secrets
 * never reach the logs (`soFar` lets `run` wait for a line). Output is still passed through: under `node --test`, each test
 * file reports its results to the runner over stdout, so nothing may be swallowed.
 */
export async function captureOutput(run: (soFar: () => string) => Promise<void>): Promise<string> {
  const chunks: string[] = [];
  const originals = { out: process.stdout.write.bind(process.stdout), err: process.stderr.write.bind(process.stderr) };
  const capture = (original: typeof originals.out) =>
    ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return (original as (...args: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stdout.write;
  process.stdout.write = capture(originals.out);
  process.stderr.write = capture(originals.err);
  try {
    await run(() => chunks.join(""));
  } finally {
    process.stdout.write = originals.out;
    process.stderr.write = originals.err;
  }
  return chunks.join("");
}
