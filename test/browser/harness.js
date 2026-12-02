// Tiny test harness for the browser test page.

const tests = [];

export const test = (name, fn) => tests.push({ name, fn });

export function assert(condition, message) {
  if (!condition) throw new Error(message);
}

export function assertEqual(actual, expected, message) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${message}: expected ${e}, got ${a}`);
}

export async function until(predicate, { timeout = 10_000, message = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${message}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Run every registered test; report to the page and to window.__testResult. */
export async function run(out) {
  const lines = [];
  const failures = [];
  for (const { name, fn } of tests) {
    const started = performance.now();
    try {
      await fn();
      lines.push(`✔ ${name} (${Math.round(performance.now() - started)} ms)`);
    } catch (err) {
      lines.push(`✘ ${name}\n    ${err?.stack ?? err}`);
      failures.push({ name, error: String(err?.message ?? err) });
    }
    out.textContent = lines.join('\n') + '\n…';
  }
  lines.push('', `${tests.length - failures.length} passed, ${failures.length} failed`);
  out.textContent = lines.join('\n');
  window.__testResult = { total: tests.length, failures, report: out.textContent };
}
