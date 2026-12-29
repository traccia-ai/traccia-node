import { startTracing, runWithAutoTrace, stopTracing, initSDK, getTracer, isTracciaEndpoint } from '../auto';
import { OtlpExporter } from '../exporter/otlp-exporter';
import { HttpExporter } from '../exporter/http-exporter';
import { ConsoleExporter } from '../exporter/console-exporter';
import { FileExporter } from '../exporter/file-exporter';
import { ISpanExporter } from '../types';
import { setSessionId, setUserId } from '../config/runtime-config';

// Mock dependencies
jest.mock('../exporter/otlp-exporter');
jest.mock('../exporter/http-exporter');
jest.mock('../exporter/console-exporter', () => {
    return {
        ConsoleExporter: jest.fn().mockImplementation(() => {
            return {
                export: jest.fn().mockResolvedValue(true),
                shutdown: jest.fn().mockResolvedValue(undefined)
            };
        })
    };
});
jest.mock('../exporter/file-exporter');

jest.mock('../config/config', () => ({
    loadConfig: jest.fn().mockReturnValue({
        tracing: { use_otlp: true },
        exporters: { enable_console: false },
        instrumentation: { enable_patching: false },
        rate_limiting: {},
        runtime: {},
        logging: {},
        advanced: {},
    }),
    findConfigFile: jest.fn().mockReturnValue(undefined),
    ENV_VAR_MAPPING: {},
}));

describe('Auto Instrumentation', () => {
    beforeEach(async () => {
        await stopTracing();
        jest.clearAllMocks();
    });

    it('should use OtlpExporter by default', async () => {
        await startTracing({ apiKey: 'test' });
        expect(OtlpExporter).toHaveBeenCalled();
        expect(HttpExporter).not.toHaveBeenCalled();
    });

    it('should use HttpExporter when useOtlp is false', async () => {
        await startTracing({ apiKey: 'test', useOtlp: false });
        expect(OtlpExporter).not.toHaveBeenCalled();
        expect(HttpExporter).toHaveBeenCalled();
    });

    describe('with no API key', () => {
        let warn: jest.SpyInstance;
        const savedEnv: Record<string, string | undefined> = {};
        const CRED_ENV = ['TRACCIA_API_KEY', 'TRACCIA_ENDPOINT', 'AGENT_DASHBOARD_API_KEY', 'AGENT_DASHBOARD_ENDPOINT'];

        beforeEach(() => {
            for (const name of CRED_ENV) {
                savedEnv[name] = process.env[name];
                delete process.env[name];
            }
            warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        });

        afterEach(() => {
            warn.mockRestore();
            for (const name of CRED_ENV) {
                if (savedEnv[name] !== undefined) process.env[name] = savedEnv[name];
            }
        });

        it('sends nothing to Traccia and keeps the console exporter', async () => {
            await startTracing({ enableConsoleExporter: true, loadEnv: false });
            expect(OtlpExporter).not.toHaveBeenCalled();
            expect(HttpExporter).not.toHaveBeenCalled();
            expect(ConsoleExporter).toHaveBeenCalled();
            expect(warn).toHaveBeenCalledWith(expect.stringContaining('no API key set'));
        });

        it('sends nothing to Traccia when useOtlp is false', async () => {
            await startTracing({ useOtlp: false, loadEnv: false });
            expect(OtlpExporter).not.toHaveBeenCalled();
            expect(HttpExporter).not.toHaveBeenCalled();
        });

        it('sends nothing to an explicit Traccia endpoint', async () => {
            await startTracing({ endpoint: 'https://api.traccia.ai/v2/traces', loadEnv: false });
            expect(OtlpExporter).not.toHaveBeenCalled();
        });

        it('still exports to a custom endpoint', async () => {
            await startTracing({ endpoint: 'http://localhost:4318/v1/traces', loadEnv: false });
            expect(OtlpExporter).toHaveBeenCalledWith(
                expect.objectContaining({ endpoint: 'http://localhost:4318/v1/traces' }),
            );
            expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('no API key set'));
        });
    });

    it.each([
        [undefined, true],
        ['', true],
        ['https://api.traccia.ai/v2/traces', true],
        ['https://traccia.ai/v2/traces', true],
        ['http://localhost:4318/v1/traces', false],
        ['https://traccia.ai.example.com/v1/traces', false],
        ['https://nottraccia.ai/v1/traces', false],
        ['not a url', false],
    ])('isTracciaEndpoint(%p) is %p', (url, expected) => {
        expect(isTracciaEndpoint(url)).toBe(expected);
    });

    it('should use custom exporter if provided', async () => {
        const customExporter: ISpanExporter = {
            export: jest.fn().mockResolvedValue(true),
            shutdown: jest.fn().mockResolvedValue(undefined)
        };
        await startTracing({ exporter: customExporter });
        expect(OtlpExporter).not.toHaveBeenCalled();
        expect(HttpExporter).not.toHaveBeenCalled();
    });

    it('should initialize ConsoleExporter if requested', async () => {
        await startTracing({ enableConsoleExporter: true });
        expect(ConsoleExporter).toHaveBeenCalled();
    });

    it('should initialize FileExporter if requested', async () => {
        await startTracing({ enableFileExporter: true });
        expect(FileExporter).toHaveBeenCalled();
    });

    it('initSDK alias works', async () => {
        const provider = await startTracing();
        expect(initSDK()).toBe(provider);
    });

    it('CompositeExporter delegates shutdown', async () => {
        await startTracing({ enableConsoleExporter: true });
        // The mock was instantiated
        const MockConsoleExporter = require('../exporter/console-exporter').ConsoleExporter;
        const mockInstance = MockConsoleExporter.mock.results[0].value;
        
        await stopTracing();
        expect(mockInstance.shutdown).toHaveBeenCalled();
    });

    it('runWithAutoTrace should create a root span', async () => {
        await startTracing({ apiKey: 'test' });

        const result = await runWithAutoTrace('test-root', async () => {
            const tracer = getTracer('test');
            const span = tracer.startSpan('child');
            span.end();
            return 'success';
        });

        expect(result).toBe('success');
    });

    it('does not re-initialize on second startTracing', async () => {
        const p1 = await startTracing();
        const p2 = await startTracing();
        expect(p1).toBe(p2);
    });

    it('can be safely stopped without initialization', async () => {
        await stopTracing(); // Should not throw
    });

    it('enables HIPAA enrichment and default PII redaction', async () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        await startTracing({
            apiKey: 'test',
            compliance: { frameworks: ['hipaa'] },
        });
        expect(OtlpExporter).toHaveBeenCalled();
        warn.mockRestore();
    });

    it('allows explicit redactPii false with HIPAA', async () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        await startTracing({
            apiKey: 'test',
            redactPii: false,
            compliance: { frameworks: ['hipaa'] },
        });
        expect(OtlpExporter).toHaveBeenCalled();
        warn.mockRestore();
    });

    it('sets EU risk tier when eu_ai_act enabled', async () => {
        await startTracing({
            apiKey: 'test',
            compliance: { frameworks: ['eu_ai_act'], risk_tier: 'high' },
        });
        expect(OtlpExporter).toHaveBeenCalled();
    });

    it('logs spans only after redaction when redactPii and span logging are on', async () => {
        const customExporter: ISpanExporter = {
            export: jest.fn().mockResolvedValue(true),
            shutdown: jest.fn().mockResolvedValue(undefined)
        };
        // Snapshot at call time: later processors mutate the same attributes object.
        const lines: string[] = [];
        const log = jest.spyOn(console, 'log').mockImplementation((...args) => { lines.push(JSON.stringify(args)); });
        await startTracing({ exporter: customExporter, redactPii: true, enableSpanLogging: true });
        const span = getTracer('test').startSpan('pii');
        span.setAttribute('llm.prompt', 'mail x@y.io');
        span.end();
        const logged = lines.join(' ');
        log.mockRestore();
        expect(logged).toContain('[Span] pii');
        expect(logged).not.toContain('x@y.io');
    });

    it('writes session.id and user.id on spans, including after a setter call made after init()', async () => {
        const exporter: ISpanExporter = {
            export: jest.fn().mockResolvedValue(true),
            shutdown: jest.fn().mockResolvedValue(undefined)
        };
        try {
            await startTracing({ exporter, sessionId: 'session-init', userId: 'user-init' });
            const first = getTracer('test').startSpan('first');
            first.end();
            setSessionId('session-later');
            setUserId('user-later');
            const second = getTracer('test').startSpan('second');
            second.end();

            expect(first.attributes).toMatchObject({ 'session.id': 'session-init', 'user.id': 'user-init' });
            expect(second.attributes).toMatchObject({ 'session.id': 'session-later', 'user.id': 'user-later' });
        } finally {
            setSessionId(undefined);
            setUserId(undefined);
        }
    });
});
