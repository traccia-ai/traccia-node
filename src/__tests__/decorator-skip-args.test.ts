import { observe } from '../instrumentation/decorator';
import { applySkipArgs, parameterNames } from '../instrumentation/skip-args';

const mockSpan = {
    setAttribute: jest.fn(),
    recordException: jest.fn(),
    end: jest.fn(),
    status: 0,
};

const mockTracer = {
    startActiveSpan: jest.fn((_name, fn) => fn(mockSpan)),
};

jest.mock('../auto', () => ({
    getTracer: jest.fn(() => mockTracer),
}));

/** The parsed `function.args` attribute recorded on the mock span. */
function recordedArgs(): unknown[] {
    const call = mockSpan.setAttribute.mock.calls.find(([key]) => key === 'function.args');
    expect(call).toBeDefined();
    return JSON.parse(call![1] as string);
}

describe('observe({ skipArgs })', () => {
    beforeEach(() => jest.clearAllMocks());

    it('drops a skipped key from a single object argument', async () => {
        const fn = jest.fn(async (_input: { query: string; apiKey: string }) => 'ok');
        const wrapped = observe({ skipArgs: ['apiKey'] })(fn);

        await wrapped({ query: 'weather', apiKey: 'sk-secret' });

        expect(recordedArgs()).toEqual([{ query: 'weather' }]);
        expect(JSON.stringify(mockSpan.setAttribute.mock.calls)).not.toContain('sk-secret');
        // The function itself still gets the full argument.
        expect(fn).toHaveBeenCalledWith({ query: 'weather', apiKey: 'sk-secret' });
    });

    it('drops skipped positional arguments by parameter name', async () => {
        const wrapped = observe({ skipArgs: ['token', 'email'] })(
            async (userId: string, token: string, email: string, limit: number) =>
                `${userId}${token}${email}${limit}`
        );

        await wrapped('u1', 'tok-123', 'a@b.c', 5);

        expect(recordedArgs()).toEqual(['u1', 5]);
    });
});

describe('parameterNames', () => {
    const names = (fn: unknown) => parameterNames(fn)!.map((p) => p && (p.rest ? `...${p.name}` : p.name));

    it('reads plain, default, rest and destructured parameters', () => {
        /* eslint-disable @typescript-eslint/no-unused-vars */
        function f(a: number, b = '(,)', { c }: { c: number } = { c: 1 }, ...rest: unknown[]) {
            return a;
        }
        /* eslint-enable @typescript-eslint/no-unused-vars */
        expect(names(f)).toEqual(['a', 'b', null, '...rest']);
    });

    it('keeps a "//" inside a default value, which is not a comment', () => {
        /* eslint-disable @typescript-eslint/no-unused-vars */
        function f(token: unknown, url = 'https://api', /* a, */ n = 1) {
            return token;
        }
        /* eslint-enable @typescript-eslint/no-unused-vars */
        expect(names(f)).toEqual(['token', 'url', 'n']);
    });

    it('returns null for a function whose source cannot be read, such as a bound one', () => {
        function f(token: unknown) {
            return token;
        }
        expect(parameterNames(f.bind(null))).toBeNull();
    });
});

describe('applySkipArgs', () => {
    it('drops every argument collected by a skipped rest parameter', () => {
        const params = [{ name: 'a', rest: false }, { name: 'more', rest: true }];
        expect(applySkipArgs([1, 2, 3], ['more'], params)).toEqual([1]);
    });

    it('strips keys from every object argument, like a framework\'s execute(input, options)', () => {
        const arg = { secret: 1, q: 'x' };
        expect(applySkipArgs([arg, { toolCallId: 'c' }], ['secret'], [])).toEqual([{ q: 'x' }, { toolCallId: 'c' }]);
        expect(arg).toEqual({ secret: 1, q: 'x' });
    });

    it('records no positional value when the parameter names are unknown', () => {
        expect(applySkipArgs(['tok-secret', { secret: 1, q: 'x' }], ['token', 'secret'], null)).toEqual([{ q: 'x' }]);
    });
});
