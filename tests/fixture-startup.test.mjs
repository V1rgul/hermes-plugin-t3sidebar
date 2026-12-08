import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { startFixture } from './child-fixture.mjs';

const node = (source, options) => startFixture(process.execPath, ['-e', source], options);

const HANG_MS = 30000, TEST_MS = 65000;

test('a fixture that exits before printing its port fails at once with its stderr', { timeout: TEST_MS }, async () => {
  const fixture = node('process.stderr.write("ModuleNotFoundError: no fastapi\\n"); process.exit(3)');
  try {
    await assert.rejects(fixture.ready, error => {
      assert.match(error.message, /exited \(code 3\) before printing its port/);
      assert.match(error.message, /ModuleNotFoundError: no fastapi/);
      return true;
    });
    assert.equal(fixture.child.exitCode, 3);
  } finally { await fixture.stop(); }
});

test('a silent fixture fails at its deadline and is terminated', { timeout: TEST_MS }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fixture = node('process.stderr.write("still importing\\n"); setInterval(() => {}, 1000)', { readyMs: 300 });
  const diagnostics = createInterface({ input: fixture.child.stderr });
  try {
    await once(diagnostics, 'line', { signal: AbortSignal.timeout(HANG_MS) });
    let result;
    fixture.ready.then(port => { result = port; }, error => { result = error; });
    t.mock.timers.tick(299);
    await Promise.resolve();
    assert.equal(result, undefined, 'readiness stays pending before the deadline');
    t.mock.timers.tick(1);
    await Promise.resolve();
    assert.ok(result instanceof Error, 'readiness rejects at the deadline');
    assert.match(result.message, /printed no port within 300 ms\nstill importing/);
  } finally {
    diagnostics.close();
    t.mock.timers.reset();
    await fixture.stop();
  }
  assert.equal(fixture.child.signalCode, 'SIGTERM');
});

test('stopping a fixture that ignores SIGTERM falls back to SIGKILL', { timeout: TEST_MS }, async t => {
  const stopMs = 300;
  const fixture = node('process.on("SIGTERM", () => process.stderr.write("ignored SIGTERM\\n")); console.log(4321); setInterval(() => {}, 1000)', { stopMs });
  const diagnostics = createInterface({ input: fixture.child.stderr });
  try {
    assert.equal(await fixture.ready, 4321);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const acknowledged = once(diagnostics, 'line', { signal: AbortSignal.timeout(HANG_MS) });
    const stopped = fixture.stop();
    assert.deepEqual(await acknowledged, ['ignored SIGTERM']);
    const exited = once(fixture.child, 'exit', { signal: AbortSignal.timeout(HANG_MS) });
    t.mock.timers.tick(stopMs);
    assert.deepEqual(await exited, [null, 'SIGKILL']);
    await stopped;
  } finally {
    diagnostics.close();
    t.mock.timers.reset();
    if (fixture.child.exitCode === null && fixture.child.signalCode === null) fixture.child.kill('SIGKILL');
    await fixture.stop();
  }
});

test('a fixture that cannot be spawned or prints no port is reported', { timeout: TEST_MS }, async () => {
  const missing = startFixture('/nonexistent/t3sidebar-python', []);
  try { await assert.rejects(missing.ready, /failed to start: spawn \/nonexistent\/t3sidebar-python ENOENT/); } finally { await missing.stop(); }
  const chatty = node('console.log("Traceback (most recent call last):"); setInterval(() => {}, 1000)');
  try { await assert.rejects(chatty.ready, /printed "Traceback \(most recent call last\):" instead of a port/); } finally { await chatty.stop(); }
  assert.equal(chatty.child.signalCode, 'SIGTERM');
});
