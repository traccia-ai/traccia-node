/**
 * Spans are exported when the process ends without an explicit stopTracing():
 * on natural exit (the event loop runs out of work) and on SIGINT/SIGTERM, which must also
 * still terminate the process. These run the built CommonJS SDK in a child Node process,
 * because beforeExit and signals only happen in a real process lifecycle.
 */
import { spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const SDK = path.join(__dirname, '../../dist/index.js');

/** Prologue for child scripts: an in-memory exporter that logs what it receives. */
function prologue(label = 'A'): string {
  return `
const sdk = require(${JSON.stringify(SDK)});
function exporter(label) {
  return {
    export: async (spans) => {
      await new Promise((r) => setTimeout(r, 20)); // real async I/O, like a network export
      console.log('EXPORTED ' + label + ' ' + spans.length);
      return true;
    },
    shutdown: async () => console.log('SHUTDOWN ' + label),
  };
}
const base = { loadEnv: false, enableCostTracking: false, enableTokenCounting: false };
const initWith = (label) => sdk.init({ ...base, exporter: exporter(label ?? ${JSON.stringify(label)}) });
const endSpan = (name) => sdk.getTracer('lifecycle').startSpan(name).end();
`;
}

function writeScript(body: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'traccia-lifecycle-'));
  const file = path.join(dir, 'main.cjs');
  fs.writeFileSync(file, prologue() + body);
  return file;
}

function runToExit(body: string): {
  status: number | null;
  signal: NodeJS.Signals | null;
  lines: string[];
  stderr: string;
} {
  const result = spawnSync(process.execPath, [writeScript(body)], { encoding: 'utf8', timeout: 30000 });
  return {
    status: result.status,
    signal: result.signal,
    lines: result.stdout.split(/\r?\n/).filter(Boolean),
    stderr: result.stderr,
  };
}

/**
 * Child-script prelude: a collector that accepts connections and never answers (an unreachable
 * or wedged endpoint). Its own handles are unreferenced, so only the SDK's export holds the
 * process open. Runs `body` once listening, with `endpoint` in scope.
 */
function withHangingCollector(body: string): string {
  return `
const net = require('net');
const collector = net.createServer((socket) => socket.unref());
collector.listen(0, '127.0.0.1', async () => {
  collector.unref();
  const endpoint = 'http://127.0.0.1:' + collector.address().port + '/v1/traces';
  ${body}
});
`;
}

describe('process lifecycle', () => {
  beforeAll(() => {
    expect(fs.existsSync(SDK)).toBe(true);
  });

  test('natural exit exports ended spans once and shuts the exporter down', () => {
    const { status, lines, stderr } = runToExit(`
(async () => {
  await initWith();
  endSpan('natural-exit');
  console.log('SPAN_ENDED');
})();
`);
    expect(stderr).toBe('');
    expect(status).toBe(0);
    expect(lines).toEqual(['SPAN_ENDED', 'EXPORTED A 1', 'SHUTDOWN A']);
  });

  test('explicit stopTracing() is not followed by a second teardown at exit', () => {
    const { status, lines } = runToExit(`
(async () => {
  await initWith();
  endSpan('explicit-stop');
  await sdk.stopTracing();
  console.log('STOPPED');
})();
`);
    expect(status).toBe(0);
    expect(lines).toEqual(['EXPORTED A 1', 'SHUTDOWN A', 'STOPPED']);
  });

  test('concurrent stopTracing() calls tear down once', () => {
    const { status, lines } = runToExit(`
(async () => {
  await initWith();
  endSpan('concurrent-stop');
  await Promise.all([sdk.stopTracing(), sdk.stopTracing()]);
  console.log('STOPPED');
})();
`);
    expect(status).toBe(0);
    expect(lines).toEqual(['EXPORTED A 1', 'SHUTDOWN A', 'STOPPED']);
  });

  test('after stopTracing() and a second init(), exit flushes the new provider', () => {
    const { status, lines } = runToExit(`
(async () => {
  await initWith('A');
  await sdk.stopTracing();
  await initWith('B');
  endSpan('second-init');
})();
`);
    expect(status).toBe(0);
    expect(lines).toEqual(['SHUTDOWN A', 'EXPORTED B 1', 'SHUTDOWN B']);
  });

  test('init() while stopTracing() is running starts a fresh provider', () => {
    const { status, lines } = runToExit(`
(async () => {
  await initWith('A');
  const stopping = sdk.stopTracing();
  await initWith('B');
  await stopping;
  endSpan('after-race');
})();
`);
    expect(status).toBe(0);
    expect(lines).toEqual(['SHUTDOWN A', 'EXPORTED B 1', 'SHUTDOWN B']);
  });

  test('a provider swapped in during stopTracing() does not block the next init()', () => {
    const { status, lines } = runToExit(`
(async () => {
  await initWith('A');
  const stopping = sdk.stopTracing();
  sdk.setTracerProvider(new sdk.TracerProvider());
  await stopping;
  await initWith('B');
  endSpan('after-swap');
})();
`);
    expect(status).toBe(0);
    expect(lines).toEqual(['SHUTDOWN A', 'EXPORTED B 1', 'SHUTDOWN B']);
  });

  // The SDK bounds its own exporters' work at exit instead of calling process.exit(), so the
  // bound holds whether or not the app has beforeExit work of its own: a no-op beforeExit
  // listener must not switch the deadline off.
  describe.each([
    ['OTLP (default)', ''],
    ['HTTP', 'useOtlp: false,'],
  ])('%s exporter with a collector that never answers', (_label, exporterOption) => {
    test.each([
      ['no beforeExit listener', ''],
      ['a no-op app beforeExit listener', "process.on('beforeExit', () => {});"],
    ])('natural exit is delayed only up to exitFlushTimeoutMs, with %s', (_l, appListener) => {
      const started = Date.now();
      const { status, lines } = runToExit(
        withHangingCollector(`
  await sdk.init({ ...base, endpoint, ${exporterOption} exitFlushTimeoutMs: 1000 });
  ${appListener}
  endSpan('unreachable');
  process.exitCode = 3;
  console.log('ENDED');
`),
      );
      const elapsed = Date.now() - started;
      expect(lines).toEqual(['ENDED']);
      expect(status).toBe(3); // a natural exit, so the app's exit code is kept
      // Both exporters would otherwise wait 10 s per attempt (their own request timeout).
      expect(elapsed).toBeLessThan(6000);
    }, 30000);
  });

  test.each([
    ['unset', '', 5],
    ['2000', 'exitFlushTimeoutMs: 2000,', 2],
    ['invalid (-1)', 'exitFlushTimeoutMs: -1,', 5],
    ['above the timer limit', 'exitFlushTimeoutMs: 1e10,', 2147484],
  ])('a custom exporter is given the exit deadline (exitFlushTimeoutMs %s)', (_l, option, seconds) => {
    const { status, lines } = runToExit(`
(async () => {
  await sdk.init({ ...base, ${option} exporter: {
    setExportDeadline: (deadline) => console.log('DEADLINE ' + Math.round((deadline - Date.now()) / 1000)),
    export: async () => true,
    shutdown: async () => {},
  } });
  endSpan('deadline');
})();
`);
    expect(status).toBe(0);
    expect(lines).toEqual([`DEADLINE ${seconds}`]);
  });

  // Windows has no catchable POSIX signals: child.kill() there always terminates at once.
  const posix = process.platform === 'win32' ? describe.skip : describe;

  type Exit = { code: number | null; signal: NodeJS.Signals | null; lines: string[] };

  /** Start a child, send `signals` (one per READY/...) once it prints READY, wait for exit. */
  async function signalChild(body: string, signals: NodeJS.Signals[]): Promise<Exit> {
    const child = spawn(process.execPath, [writeScript(body)]);
    let stdout = '';
    let sent = false;
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
      if (!sent && stdout.includes('READY')) {
        sent = true;
        signals.forEach((sig, i) => setTimeout(() => child.kill(sig), i * 300));
      }
    });
    return new Promise<Exit>((resolve) => {
      const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
      child.on('exit', (code, sig) => {
        clearTimeout(timer);
        resolve({ code, signal: sig, lines: stdout.split(/\r?\n/).filter(Boolean) });
      });
    });
  }

  posix.each(['SIGINT', 'SIGTERM'] as const)('%s', (signal) => {
    test('flushes, then terminates by the signal even with a referenced handle alive', async () => {
      const exit = await signalChild(
        `
(async () => {
  await initWith();
  setInterval(() => {}, 1000); // keeps the event loop alive, like a server
  endSpan('signal');
  console.log('READY');
})();
`,
        [signal],
      );
      expect(exit).toEqual({ code: null, signal, lines: ['READY', 'EXPORTED A 1', 'SHUTDOWN A'] });
    }, 20000);

    test('leaves termination to the app when it handles the signal itself', async () => {
      const exit = await signalChild(
        `
(async () => {
  await initWith();
  const keepAlive = setInterval(() => {}, 1000);
  process.on(${JSON.stringify(signal)}, () => {
    // An app draining connections: it exits on its own schedule.
    setTimeout(() => { clearInterval(keepAlive); console.log('APP_EXIT'); process.exit(7); }, 500);
  });
  endSpan('app-handler');
  console.log('READY');
})();
`,
        [signal],
      );
      expect(exit.code).toBe(7);
      // Flushed, but the exporter is left open: shutting it down is the app's call.
      expect(exit.lines).toEqual(['READY', 'EXPORTED A 1', 'APP_EXIT']);
    }, 20000);

    test('a second signal terminates while an export hangs', async () => {
      const exit = await signalChild(
        `
(async () => {
  await sdk.init({ ...base, exporter: {
    export: () => new Promise(() => console.log('HANGING')),
    shutdown: async () => console.log('SHUTDOWN'),
  } });
  setInterval(() => {}, 1000);
  endSpan('hang');
  console.log('READY');
})();
`,
        [signal, signal],
      );
      expect(exit.signal).toBe(signal);
      expect(exit.lines).toEqual(['READY', 'HANGING']);
    }, 20000);
  });

  // A process.once() handler removes itself as soon as the signal is delivered, so the SDK has
  // to decide whether the app owns termination when the signal arrives, not after its flush.
  // process.emit() delivers the signal to the listeners the way Node does, on every platform.
  describe.each(['SIGINT', 'SIGTERM'] as const)('%s with a one-shot app handler', (signal) => {
    const appHandler = `
  const keepAlive = setInterval(() => {}, 1000);
  process.once(${JSON.stringify(signal)}, () => {
    setTimeout(() => { clearInterval(keepAlive); console.log('APP_EXIT'); process.exit(7); }, 500);
  });`;

    test.each([
      ['registered after init()', `await initWith();${appHandler}`],
      ['registered before init()', `${appHandler}\n  await initWith();`],
    ])('the app finishes draining when its handler is %s', (_label, setup) => {
      const { status, lines } = runToExit(`
(async () => {
  ${setup}
  endSpan('once');
  process.emit(${JSON.stringify(signal)}, ${JSON.stringify(signal)});
})();
`);
      expect(status).toBe(7);
      // Flushed, but the exporter is left open: shutting it down is the app's call.
      expect(lines).toEqual(['EXPORTED A 1', 'APP_EXIT']);
    });
  });

  // Without the SDK, a second signal after a process.once() handler has fired terminates the
  // process, because no listener is left. A hung drain must not make the app impossible to stop.
  posix.each(['SIGINT', 'SIGTERM'] as const)('%s after a one-shot handler whose drain hangs', (signal) => {
    test('a second signal terminates the process', () => {
      const sig = JSON.stringify(signal);
      const r = runToExit(`
(async () => {
  await initWith();
  const keepAlive = setInterval(() => {}, 1000);
  setTimeout(() => { console.log('STILL_RUNNING'); process.exit(9); }, 4000);
  process.once(${sig}, () => { /* the drain never finishes */ });
  process.emit(${sig}, ${sig});
  setTimeout(() => process.emit(${sig}, ${sig}), 300);
})();
`);
      expect(r.lines).not.toContain('STILL_RUNNING');
      expect(r.signal).toBe(signal);
    });
  });

  // A handler the app registers while the SDK is flushing missed this signal, so the SDK
  // re-raises it: the new handler receives it rather than the signal being lost.
  posix.each(['SIGINT', 'SIGTERM'] as const)('%s with a handler registered during the flush', (signal) => {
    test('the late handler receives the re-raised signal', () => {
      const sig = JSON.stringify(signal);
      const r = runToExit(`
(async () => {
  await sdk.init({ ...base, exporter: { export: async () => { await new Promise((r) => setTimeout(r, 500)); return true; }, shutdown: async () => {} } });
  const keepAlive = setInterval(() => {}, 1000);
  setTimeout(() => { console.log('STILL_RUNNING'); process.exit(9); }, 4000);
  endSpan('late-handler');
  process.emit(${sig}, ${sig});
  setTimeout(() => process.once(${sig}, () => { console.log('APP_HANDLED'); process.exit(7); }), 100);
})();
`);
      expect(r.lines).toContain('APP_HANDLED');
      expect(r.status).toBe(7);
    });
  });

  // signal-exit (used by execa, ora, inquirer) re-raises a signal only when its own listener is
  // the last one left, so it and the SDK must not each wait for the other to terminate.
  posix.each(['SIGINT', 'SIGTERM'] as const)('%s with signal-exit loaded', (signal) => {
    test('the process still terminates by the signal', () => {
      const sig = JSON.stringify(signal);
      const r = runToExit(`
(async () => {
  const onExit = require(${JSON.stringify(require.resolve('signal-exit'))});
  await initWith();
  onExit(() => {});
  const keepAlive = setInterval(() => {}, 1000);
  setTimeout(() => { console.log('STILL_RUNNING'); process.exit(9); }, 4000);
  endSpan('signal-exit');
  process.emit(${sig}, ${sig});
})();
`);
      expect(r.lines).not.toContain('STILL_RUNNING');
      expect(r.signal).toBe(signal);
    });
  });

  // App ownership of a signal lasts for the shutdown it is handling, not for the rest of the
  // process: once the app gives the signal back, a later one terminates again.
  describe.each(['SIGINT', 'SIGTERM'] as const)('%s after the app gives the signal back', (signal) => {
    const sig = JSON.stringify(signal);
    // On Windows process.kill() ends the process with an exit code rather than by the signal.
    const expectTerminatedBySignal = (r: { status: number | null; signal: NodeJS.Signals | null }) => {
      if (process.platform === 'win32') {
        expect(r.status).not.toBe(9);
      } else {
        expect(r.signal).toBe(signal);
      }
    };

    test('a handler the app removed no longer stops the next signal terminating', () => {
      const r = runToExit(`
(async () => {
  await initWith();
  const keepAlive = setInterval(() => {}, 1000);
  setTimeout(() => { console.log('STILL_RUNNING'); process.exit(9); }, 4000);
  const handler = () => console.log('APP_HANDLED');
  process.on(${sig}, handler);
  process.emit(${sig}, ${sig});            // the app owns this one: the process keeps running
  setTimeout(() => {
    process.removeListener(${sig}, handler);
    endSpan('after-removal');
    process.emit(${sig}, ${sig});          // nobody handles it now: flush, then terminate
  }, 300);
})();
`);
      expect(r.lines).toEqual(['APP_HANDLED', 'EXPORTED A 1', 'SHUTDOWN A']);
      expectTerminatedBySignal(r);
    });

    test('after a one-shot handler\'s shutdown has stopped tracing, the next signal terminates', () => {
      const r = runToExit(`
(async () => {
  await initWith();
  const keepAlive = setInterval(() => {}, 1000);
  setTimeout(() => { console.log('STILL_RUNNING'); process.exit(9); }, 4000);
  process.once(${sig}, async () => {
    await new Promise((r) => setTimeout(r, 200));
    await sdk.stopTracing();               // the app's shutdown is done, but it keeps running
    console.log('APP_STOPPED');
    process.emit(${sig}, ${sig});
  });
  process.emit(${sig}, ${sig});
})();
`);
      expect(r.lines).toEqual(['SHUTDOWN A', 'APP_STOPPED']);
      expectTerminatedBySignal(r);
    });
  });
});
