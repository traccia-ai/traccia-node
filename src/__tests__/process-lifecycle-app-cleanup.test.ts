/**
 * The exit/signal hooks must not cut off or pre-empt the application's own shutdown work.
 * Each test runs the built CommonJS SDK in a child Node process with an in-memory exporter (no network), because beforeExit and signals only
 * exist in a real process lifecycle.
 */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const SDK = path.join(__dirname, '../../dist/index.js');

const PROLOGUE = `
const sdk = require(${JSON.stringify(SDK)});
const base = { loadEnv: false, enableCostTracking: false, enableTokenCounting: false };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const endSpan = (name) => sdk.getTracer('lifecycle').startSpan(name).end();
const t0 = Date.now();
const log = (m) => console.log(m);
// In-memory exporter: logs what it receives; exportMs simulates a slow collector.
const exporter = (exportMs) => ({
  export: async (spans) => {
    await sleep(exportMs);
    log('EXPORTED ' + spans.map((s) => s.name).join(','));
    return true;
  },
  shutdown: async () => log('SHUTDOWN'),
});
`;

function runToExit(body: string, timeout = 30000) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'traccia-cleanup-'));
  const file = path.join(dir, 'main.cjs');
  fs.writeFileSync(file, PROLOGUE + body);
  const r = spawnSync(process.execPath, [file], { encoding: 'utf8', timeout });
  return {
    status: r.status,
    signal: r.signal,
    lines: (r.stdout ?? '').split(/\r?\n/).filter(Boolean),
    stderr: r.stderr ?? '',
  };
}

describe('app shutdown work is not pre-empted by the SDK exit hooks', () => {
  beforeAll(() => {
    expect(fs.existsSync(SDK)).toBe(true);
  });

  // An export that outlasts the flush limit must not cut off other beforeExit work.
  test('a slow export does not cut off the app\'s own async beforeExit cleanup', () => {
    const { status, lines } = runToExit(`
(async () => {
  await sdk.init({ ...base, exporter: exporter(9000) }); // export outlasts the SDK's 5 s wait
  endSpan('slow');
  let cleaning = false;
  process.on('beforeExit', () => {
    if (cleaning) return;
    cleaning = true;
    // App cleanup (flush a DB pool, say) that outlasts the SDK's 5 s exit deadline.
    sleep(6500).then(() => log('CLEANUP_DONE'));
  });
})();
`);
    expect(lines).toContain('CLEANUP_DONE');
    expect(status).toBe(0);
  }, 40000);

  // On a signal the app owns, the exporter must stay open until the app's drain has finished,
  // or spans created during the drain are dropped.
  describe.each(['SIGTERM', 'SIGINT'] as const)('%s handled by the app', (signal) => {
    const emit = `process.emit(${JSON.stringify(signal)}, ${JSON.stringify(signal)});`;

    test('a span created during the app drain is exported by its stopTracing()', () => {
      const { status, lines } = runToExit(`
(async () => {
  await sdk.init({ ...base, exporter: exporter(20) });
  process.on(${JSON.stringify(signal)}, async () => {
    await sleep(300);            // draining in-flight work...
    endSpan('during-drain');     // ...which still produces a span
    await sdk.stopTracing();
    log('APP_DONE');
    process.exit(0);
  });
  ${emit}
})();
`);
      expect(lines).toContain('EXPORTED during-drain');
      expect(lines.indexOf('EXPORTED during-drain')).toBeLessThan(lines.indexOf('APP_DONE'));
      expect(status).toBe(0);
    });

    test('with a one-shot handler, a span created during the drain is exported', () => {
      const { status, lines } = runToExit(`
(async () => {
  await sdk.init({ ...base, exporter: exporter(20) });
  const keepAlive = setInterval(() => {}, 1000);
  process.once(${JSON.stringify(signal)}, async () => {
    await sleep(300);
    endSpan('during-drain');
    await sdk.stopTracing();
    clearInterval(keepAlive);
    log('APP_DONE');
    process.exit(7);
  });
  ${emit}
})();
`);
      expect(lines).toContain('EXPORTED during-drain');
      expect(status).toBe(7);
    });
  });
});
