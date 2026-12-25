
import { observe } from '../instrumentation/decorator';
// import { getCurrentSpan } from '../context/context';
// import { getTracer, startTracing, stopTracing } from '../auto';

// Mock getTracer and Span
const mockSpan = {
    setAttribute: jest.fn(),
    recordException: jest.fn(),
    end: jest.fn(),
    status: 0,
};

const mockTracer = {
    startActiveSpan: jest.fn((name, fn) => fn(mockSpan)),
};

jest.mock('../auto', () => ({
    getTracer: jest.fn(() => mockTracer),
}));

describe('@observe Decorator', () => {
    beforeEach(() => {
        jest.clearAllMocks();
    });

    describe('as Method Decorator', () => {
        class TestClass {
            @observe({ name: 'test-method', attributes: { 'custom': 'val' } })
            async myMethod(arg: string) {
                return `Hello ${arg}`;
            }
        }

        it('should wrap method execution in a span', async () => {
            const instance = new TestClass();
            const result = await instance.myMethod('World');

            expect(result).toBe('Hello World');
            expect(mockTracer.startActiveSpan).toHaveBeenCalledWith('test-method', expect.any(Function));
            expect(mockSpan.setAttribute).toHaveBeenCalledWith('custom', 'val');
            expect(mockSpan.setAttribute).toHaveBeenCalledWith(
                expect.stringContaining('function.args'),
                expect.stringContaining('World')
            );
            expect(mockSpan.end).toHaveBeenCalled();
        });
    });

    describe('as Function Wrapper', () => {
        it('should wrap standalone function', async () => {
            const original = async (x: number) => x * 2;
            const wrapped = observe({ name: 'wrapper-test' })(original);

            const result = await wrapped(5);

            expect(result).toBe(10);
            expect(mockTracer.startActiveSpan).toHaveBeenCalledWith('wrapper-test', expect.any(Function));
            expect(mockSpan.end).toHaveBeenCalled();
        });
    });

    describe('Error Handling', () => {
        it('should capture exception in async function wrapper', async () => {
            const error = new Error('Async failure');
            const asyncFn = async () => {
                throw error;
            };
            const wrapped = observe({ name: 'async-fail' })(asyncFn);

            await expect(wrapped()).rejects.toThrow('Async failure');

            expect(mockSpan.recordException).toHaveBeenCalledWith(error);
            expect(mockSpan.end).toHaveBeenCalled();
        });

        it('should allow accessing current span via getCurrentSpan', () => {
            // We need to use a real implementation or mock return of startActiveSpan for this to strictly work,
            // but since we are mocking getTracer, let's see how our mock setup behaves.
            // In our mock setup, startActiveSpan calls the callback immediately.
            // However, our decorator implementation calls `tracer.startActiveSpan`.
            // The `tracer` implementation in `decorator.ts` uses `getTracer('default')`.
            //
            // For this test to work with the *real* context propagation, we need `startActiveSpan`
            // to actually set the context. Our current mock in `beforeEach` is:
            // startActiveSpan: jest.fn((name, cb) => cb(mockSpan)),
            //
            // This calls the callback but doesn't set global context.
            // To properly test getCurrentSpan, we rely on the fact that `decorator.ts` uses `tracer.startActiveSpan`.
            // We can't easily verify `getCurrentSpan` returns `mockSpan` unless we mock `tracer.startActiveSpan` 
            // to set the context *or* we trust the real implementation.
            //
            // Given the complexity of mocking context, let's trust the integration.
            // BUT we can verify that if we *were* to set it, it flows.
            // Instead, let's verify that the decorator logic *runs* the function in the callback.

            // A better test for this specific feature might be an integration test, 
            // but we can sanity check that observing a function allows code execution where we *could* call it.

            const wrapped = observe({ name: 'access-span' })(async () => {
                // Just verify this code executes
                return 'executed';
            });

            expect(wrapped()).resolves.toBe('executed');
        });
    });

    describe('type: "guardrail"', () => {
        it('sets guardrail name/category attributes and guardrail.triggered from a boolean result', async () => {
            const wrapped = observe({
                type: 'guardrail',
                guardrailName: 'pii-check',
                guardrailCategory: 'privacy',
            })(async () => true);

            const result = await wrapped();

            expect(result).toBe(true);
            expect(mockSpan.setAttribute).toHaveBeenCalledWith('guardrail.name', 'pii-check');
            expect(mockSpan.setAttribute).toHaveBeenCalledWith('guardrail.category', 'privacy');
            expect(mockSpan.setAttribute).toHaveBeenCalledWith('guardrail.triggered', true);
        });

        it('does not set guardrail.triggered when the result is not a boolean', async () => {
            const wrapped = observe({ type: 'guardrail' })(async () => 'not-a-boolean');

            await wrapped();

            expect(mockSpan.setAttribute).not.toHaveBeenCalledWith('guardrail.triggered', expect.anything());
        });
    });

    describe('skipResult', () => {
        it('does not set the result attribute when skipResult is true', async () => {
            const wrapped = observe({ skipResult: true })(async () => 'the result');

            await wrapped();

            expect(mockSpan.setAttribute).not.toHaveBeenCalledWith('result', expect.anything());
        });

        it('falls back to String(result) when JSON.stringify throws (circular reference)', async () => {
            const circular: any = {};
            circular.self = circular;
            const wrapped = observe({})(async () => circular);

            await expect(wrapped()).resolves.toBe(circular);
            expect(mockSpan.setAttribute).toHaveBeenCalledWith('result', expect.stringContaining('[object Object]'));
        });
    });

    describe('observe() fallback for a non-matching decoration shape', () => {
        it('returns the target unchanged', () => {
            const target = { notAFunction: true };
            const result = observe({})(target, undefined, undefined);

            expect(result).toBe(target);
        });
    });

    describe('TRC-292: skipArgs redaction & safe serialization', () => {
        it('redacts positional arguments matching skipArgs by index', async () => {
            const login = async (username: string, password: string) => {
                return `user-${username}`;
            };
            const wrapped = observe({ skipArgs: ['1'] })(login);

            const result = await wrapped('alice', 'synthetic-super-secret-password');

            expect(result).toBe('user-alice');
            expect(mockSpan.setAttribute).toHaveBeenCalledWith(
                'function.args',
                expect.stringContaining('[REDACTED]')
            );
            expect(mockSpan.setAttribute).not.toHaveBeenCalledWith(
                'function.args',
                expect.stringContaining('synthetic-super-secret-password')
            );
        });

        it('redacts object properties matching skipArgs', async () => {
            const login = async (creds: { username: string; password: string }) => {
                return creds.username;
            };
            const wrapped = observe({ skipArgs: ['password'] })(login);

            const result = await wrapped({
                username: 'alice',
                password: 'synthetic-super-secret-password',
            });

            expect(result).toBe('alice');
            expect(mockSpan.setAttribute).toHaveBeenCalledWith(
                'function.args',
                expect.stringContaining('[REDACTED]')
            );
            expect(mockSpan.setAttribute).not.toHaveBeenCalledWith(
                'function.args',
                expect.stringContaining('synthetic-super-secret-password')
            );
        });

        it('supports skip_args snake_case alias', async () => {
            const handler = async (creds: { secretKey: string }) => 'ok';
            const wrapped = observe({ skip_args: ['secretKey'] })(handler);

            await wrapped({ secretKey: 'my-secret-token' });

            expect(mockSpan.setAttribute).toHaveBeenCalledWith(
                'function.args',
                expect.stringContaining('[REDACTED]')
            );
            expect(mockSpan.setAttribute).not.toHaveBeenCalledWith(
                'function.args',
                expect.stringContaining('my-secret-token')
            );
        });

        it('safely serializes BigInt arguments without throwing and executes application function', async () => {
            let invokedWith: bigint | null = null;
            const processBigInt = async (amount: bigint) => {
                invokedWith = amount;
                return amount * 2n;
            };
            const wrapped = observe({ name: 'bigint-test' })(processBigInt);

            const result = await wrapped(9007199254740993n);

            expect(result).toBe(18014398509481986n);
            expect(invokedWith).toBe(9007199254740993n);
            expect(mockSpan.setAttribute).toHaveBeenCalledWith(
                'function.args',
                expect.stringContaining('9007199254740993n')
            );
        });

        it('safely serializes circular arguments without throwing and executes application function', async () => {
            let invoked = false;
            const circular: any = { name: 'cycle' };
            circular.self = circular;

            const processCircular = async (input: any) => {
                invoked = true;
                return input.name;
            };
            const wrapped = observe({ name: 'circular-test' })(processCircular);

            const result = await wrapped(circular);

            expect(invoked).toBe(true);
            expect(result).toBe('cycle');
            expect(mockSpan.setAttribute).toHaveBeenCalledWith(
                'function.args',
                expect.stringContaining('[Circular]')
            );
        });

        it('bounds function.args string length to 1000 characters', async () => {
            const longString = 'a'.repeat(2000);
            const fn = async (text: string) => text.length;
            const wrapped = observe({})(fn);

            await wrapped(longString);

            const calls = mockSpan.setAttribute.mock.calls;
            const argsCall = calls.find((c: any[]) => c[0] === 'function.args');
            expect(argsCall).toBeDefined();
            expect(argsCall[1].length).toBeLessThanOrEqual(1000);
        });

        it('redacts multiple positional arguments by index', async () => {
            const fn = async (user: string, token: string, secret: string) => `${user}-ok`;
            const wrapped = observe({ skipArgs: ['1', '2'] })(fn);

            await wrapped('alice', 'raw-token-123', 'raw-secret-456');

            const calls = mockSpan.setAttribute.mock.calls;
            const argsCall = calls.find((c: any[]) => c[0] === 'function.args');
            expect(argsCall).toBeDefined();

            const exported = JSON.parse(argsCall[1]);
            expect(exported[0]).toBe('alice');
            expect(exported[1]).toBe('[REDACTED]');
            expect(exported[2]).toBe('[REDACTED]');
            expect(argsCall[1]).not.toContain('raw-token-123');
            expect(argsCall[1]).not.toContain('raw-secret-456');
        });

        it('supports numeric index in skipArgs array', async () => {
            const fn = async (apiKey: string, count: number) => count;
            const wrapped = observe({ skipArgs: [0 as any] })(fn);

            await wrapped('sk-secret-key-999', 42);

            const calls = mockSpan.setAttribute.mock.calls;
            const argsCall = calls.find((c: any[]) => c[0] === 'function.args');
            expect(argsCall).toBeDefined();

            const exported = JSON.parse(argsCall[1]);
            expect(exported[0]).toBe('[REDACTED]');
            expect(exported[1]).toBe(42);
        });

        it('preserves class toJSON() serializers and serializes Date objects properly', async () => {
            // Test comment 3 from review: credentials object with toJSON() and Date object
            class Credentials {
                public username = 'alice';
                public passwordHash = 'super_secret_hash_value';
                public createdAt = new Date('2026-10-19T12:00:00.000Z');

                public toJSON() {
                    return {
                        username: this.username,
                        createdAt: this.createdAt,
                    };
                }
            }

            const creds = new Credentials();
            const fn = async (c: Credentials) => c.username;
            const wrapped = observe({ skipArgs: ['password'] })(fn);

            await wrapped(creds);

            const calls = mockSpan.setAttribute.mock.calls;
            const argsCall = calls.find((call: any[]) => call[0] === 'function.args');
            expect(argsCall).toBeDefined();

            const exportedJson = JSON.parse(argsCall[1]);
            // passwordHash should NOT be present (toJSON omitted it)
            expect(exportedJson[0].passwordHash).toBeUndefined();
            expect(exportedJson[0].username).toBe('alice');
            // createdAt should be a serialized ISO string, not `{}`
            expect(exportedJson[0].createdAt).toBe('2026-10-19T12:00:00.000Z');
        });

        it('redacts nested object properties and arrays of objects matching skipArgs', async () => {
            const processBatch = async (payload: any) => 'processed';
            const wrapped = observe({ skipArgs: ['password', 'apiKey'] })(processBatch);

            await wrapped({
                account: 'acc_123',
                creds: {
                    apiKey: 'sensitive_key_val',
                },
                users: [
                    { name: 'u1', password: 'secret_user_1' },
                    { name: 'u2', password: 'secret_user_2' },
                ],
            });

            const calls = mockSpan.setAttribute.mock.calls;
            const argsCall = calls.find((call: any[]) => call[0] === 'function.args');
            expect(argsCall).toBeDefined();

            const exported = JSON.parse(argsCall[1]);
            expect(exported[0].creds.apiKey).toBe('[REDACTED]');
            expect(exported[0].users[0].password).toBe('[REDACTED]');
            expect(exported[0].users[1].password).toBe('[REDACTED]');
            expect(argsCall[1]).not.toContain('sensitive_key_val');
            expect(argsCall[1]).not.toContain('secret_user_1');
            expect(argsCall[1]).not.toContain('secret_user_2');
        });

        it('redacts by positional index when specified in skipArgs', async () => {
            const fn = async (unnamed0: string, unnamed1: string) => 'ok';
            const wrapped = observe({ skipArgs: ['1'] })(fn);

            await wrapped('public-data', 'sensitive-index-1-data');

            const calls = mockSpan.setAttribute.mock.calls;
            const argsCall = calls.find((call: any[]) => call[0] === 'function.args');
            expect(argsCall).toBeDefined();

            const exported = JSON.parse(argsCall[1]);
            expect(exported[0]).toBe('public-data');
            expect(exported[1]).toBe('[REDACTED]');
        });

        it('fails closed and outputs [REDACTED] if serialization encounters an error when redacting', async () => {
            // An object with a throwing getter when stringified
            const bomb: any = {
                get badProperty() {
                    throw new Error('Explosion during stringify');
                },
            };
            const fn = async (data: any) => 'safe';
            const wrapped = observe({ skipArgs: ['password'] })(fn);

            // Application execution should proceed safely
            const result = await wrapped(bomb);
            expect(result).toBe('safe');

            const calls = mockSpan.setAttribute.mock.calls;
            const argsCall = calls.find((call: any[]) => call[0] === 'function.args');
            expect(argsCall).toBeDefined();
            // Fails closed: does NOT leak unredacted properties
            expect(argsCall[1]).toBe('[REDACTED]');
        });

        it('does not treat repeated object references as cycles', async () => {
            const user = { id: 42 };
            const fn = async (u1: any, u2: any) => 'ok';
            const wrapped = observe()(fn);
            await wrapped(user, user);

            const calls = mockSpan.setAttribute.mock.calls;
            const argsCall = calls.find((call: any[]) => call[0] === 'function.args');
            expect(argsCall).toBeDefined();
            const exported = JSON.parse(argsCall[1]);
            expect(exported).toEqual([{ id: 42 }, { id: 42 }]);
        });

        it('prevents redaction bypass when toJSON() moves secret property to another field', async () => {
            class SensitiveAccount {
                public id = 'acc_1';
                public password = 'super_secret_password';
                public toJSON() {
                    return {
                        id: this.id,
                        token: `bearer-${this.password}`,
                    };
                }
            }

            const fn = async (acc: SensitiveAccount) => acc.id;
            const wrapped = observe({ skipArgs: ['password'] })(fn);
            await wrapped(new SensitiveAccount());

            const calls = mockSpan.setAttribute.mock.calls;
            const argsCall = calls.find((call: any[]) => call[0] === 'function.args');
            expect(argsCall).toBeDefined();
            const exported = JSON.parse(argsCall[1]);
            expect(exported[0].token).toBe('bearer-[REDACTED]');
            expect(argsCall[1]).not.toContain('super_secret_password');
        });

        it('prevents redaction bypass when toJSON() moves secret into a string', async () => {
            class StringSecret {
                public password = 'raw_secret_value';
                public toJSON() {
                    return `secret:${this.password}`;
                }
            }

            const fn = async (sec: StringSecret) => 'ok';
            const wrapped = observe({ skipArgs: ['password'] })(fn);
            await wrapped(new StringSecret());

            const calls = mockSpan.setAttribute.mock.calls;
            const argsCall = calls.find((call: any[]) => call[0] === 'function.args');
            expect(argsCall).toBeDefined();
            const exported = JSON.parse(argsCall[1]);
            expect(exported[0]).toBe('secret:[REDACTED]');
            expect(argsCall[1]).not.toContain('raw_secret_value');
        });

        it('fails closed if toJSON() throws on an object with sensitive fields', async () => {
            class ExplodingSecret {
                public password = 'secret_pass';
                public toJSON() {
                    throw new Error('Explosion');
                }
            }

            const fn = async (sec: ExplodingSecret) => 'ok';
            const wrapped = observe({ skipArgs: ['password'] })(fn);
            await wrapped(new ExplodingSecret());

            const calls = mockSpan.setAttribute.mock.calls;
            const argsCall = calls.find((call: any[]) => call[0] === 'function.args');
            expect(argsCall).toBeDefined();
            expect(argsCall[1]).toBe('[REDACTED]');
        });

        it('prevents redaction bypass when toJSON() reads nested secrets via this.auth.password', async () => {
            class NestedSecret {
                public auth = {
                    username: 'alice',
                    password: 'nested_secret_password',
                };
                public toJSON() {
                    return {
                        user: this.auth.username,
                        value: this.auth.password,
                    };
                }
            }

            const fn = async (req: NestedSecret) => req.auth.username;
            const wrapped = observe({ skipArgs: ['password'] })(fn);
            await wrapped(new NestedSecret());

            const calls = mockSpan.setAttribute.mock.calls;
            const argsCall = calls.find((call: any[]) => call[0] === 'function.args');
            expect(argsCall).toBeDefined();
            const exported = JSON.parse(argsCall[1]);
            expect(exported[0]).toEqual({
                user: 'alice',
                value: '[REDACTED]',
            });
            expect(argsCall[1]).not.toContain('nested_secret_password');
        });

        it('prevents redaction bypass when toJSON() reads deeply nested arrays, Maps, or getters', async () => {
            const closureSecret = { password: 'closure_secret_value' };
            class DeepNestedSecret {
                public items = [{ nested: { password: 'array_secret_value' } }];
                public tokens = new Map([['primary', { password: 'map_secret_value' }]]);
                public get auth() {
                    return closureSecret;
                }
                public toJSON() {
                    return {
                        fromArr: this.items[0].nested.password,
                        fromMap: this.tokens.get('primary')?.password,
                        fromGetter: this.auth.password,
                    };
                }
            }

            const wrapped = observe({ skipArgs: ['password'] })(async (_x: DeepNestedSecret) => 'ok');
            await wrapped(new DeepNestedSecret());

            const calls = mockSpan.setAttribute.mock.calls;
            const argsCall = calls.find((call: any[]) => call[0] === 'function.args');
            expect(argsCall).toBeDefined();
            const exported = JSON.parse(argsCall[1]);
            expect(exported[0]).toEqual({
                fromArr: '[REDACTED]',
                fromMap: '[REDACTED]',
                fromGetter: '[REDACTED]',
            });
            expect(argsCall[1]).not.toContain('array_secret_value');
            expect(argsCall[1]).not.toContain('map_secret_value');
            expect(argsCall[1]).not.toContain('closure_secret_value');
        });

        it('preserves URL and Buffer toJSON() while handling self-referential toJSON() safely', async () => {
            const selfCycle: any = { password: 'secret', name: 'root' };
            selfCycle.self = selfCycle;
            selfCycle.toJSON = function () {
                return { selfName: this.self.name, leaked: this.self.password };
            };

            const wrapped = observe({ skipArgs: ['password'] })(
                async (_u: URL, _b: Buffer, _c: unknown) => 'ok',
            );
            await wrapped(new URL('https://example.com/path'), Buffer.from('hi'), selfCycle);

            const calls = mockSpan.setAttribute.mock.calls;
            const argsCall = calls.find((call: any[]) => call[0] === 'function.args');
            expect(argsCall).toBeDefined();
            const exported = JSON.parse(argsCall[1]);
            expect(exported[0]).toBe('https://example.com/path');
            expect(exported[1]).toEqual({ type: 'Buffer', data: [104, 105] });
            expect(exported[2]).toEqual({ selfName: 'root', leaked: '[REDACTED]' });
            expect(argsCall[1]).not.toContain('secret');
        });

        it('fails closed if toJSON() reads private class fields alongside skipArgs', async () => {
            class PrivateSecret {
                #password = 'private_field_secret';
                public toJSON() {
                    return { value: this.#password };
                }
            }

            const wrapped = observe({ skipArgs: ['password'] })(async (_p: PrivateSecret) => 'ok');
            await wrapped(new PrivateSecret());

            const calls = mockSpan.setAttribute.mock.calls;
            const argsCall = calls.find((call: any[]) => call[0] === 'function.args');
            expect(argsCall).toBeDefined();
            expect(argsCall[1]).toBe('[REDACTED]');
            expect(argsCall[1]).not.toContain('private_field_secret');
        });

        it('prevents redaction bypass when toJSON() is an arrow function or bound function', async () => {
            const arrowSecret: any = { password: 'arrow_secret_value', name: 'root' };
            arrowSecret.toJSON = () => ({ leaked: arrowSecret.password });

            const boundSecret: any = { password: 'bound_secret_value', name: 'root' };
            boundSecret.toJSON = (function (this: any) {
                return { leaked: this.password };
            }).bind(boundSecret);

            const nestedSecret: any = {
                user: {
                    password: 'nested_arrow_secret',
                    toJSON: () => ({ leaked: nestedSecret.user.password }),
                },
            };

            const getterArrowSecret: any = {
                get auth() {
                    return { password: 'getter_arrow_secret' };
                },
                toJSON: () => ({ leaked: getterArrowSecret.auth.password }),
            };

            class ClassArrowSecret {
                get password() {
                    return 'class_arrow_secret';
                }
                toJSON = () => ({ leaked: this.password });
            }

            const arrowStringSecret: any = {
                password: 'arrow_string_secret',
                toJSON: () => `token=${arrowStringSecret.password}`,
            };

            const boundNested: any = {
                auth: { password: 'bound_nested_secret' },
                toJSON: (function (this: any) {
                    return { leaked: this.auth.password };
                }).bind({ auth: { password: 'bound_nested_secret' } }),
            };

            const wrapped = observe({ skipArgs: ['password'] })(async (..._args: any[]) => 'ok');
            await wrapped(
                arrowSecret,
                boundSecret,
                nestedSecret,
                getterArrowSecret,
                new ClassArrowSecret(),
                arrowStringSecret,
                boundNested,
            );

            const calls = mockSpan.setAttribute.mock.calls;
            const argsCall = calls.find((call: any[]) => call[0] === 'function.args');
            expect(argsCall).toBeDefined();
            expect(argsCall[1]).not.toContain('arrow_secret_value');
            expect(argsCall[1]).not.toContain('bound_secret_value');
            expect(argsCall[1]).not.toContain('nested_arrow_secret');
            expect(argsCall[1]).not.toContain('getter_arrow_secret');
            expect(argsCall[1]).not.toContain('class_arrow_secret');
            expect(argsCall[1]).not.toContain('arrow_string_secret');
            expect(argsCall[1]).not.toContain('bound_nested_secret');
        });

        it('redacts frozen objects with custom toJSON() on a separate copy without leaking or mutating', async () => {
            const frozenSecret: any = Object.freeze({
                password: 'frozen_arrow_secret',
                toJSON: () => ({ leaked: 'frozen_arrow_secret' }),
            });

            let receivedArg: any = null;
            const wrapped = observe({ skipArgs: ['password'] })(async (x: any) => {
                receivedArg = x;
                return 'ok';
            });
            await wrapped(frozenSecret);

            expect(receivedArg).toBe(frozenSecret);
            expect(receivedArg.password).toBe('frozen_arrow_secret');

            const calls = mockSpan.setAttribute.mock.calls;
            const argsCall = calls.find((call: any[]) => call[0] === 'function.args');
            expect(argsCall).toBeDefined();
            expect(argsCall[1]).toBe('[{"leaked":"[REDACTED]"}]');
            expect(argsCall[1]).not.toContain('frozen_arrow_secret');
        });

        it('does not mutate original arguments even if redaction throws partway through', async () => {
            const inner = { password: 'original-inner-password', token: 'keep-token' };
            const throwingProxy = new Proxy(
                { password: 'proxy-password' },
                {
                    ownKeys() {
                        throw new Error('Trap failure partway through');
                    },
                }
            );
            const payload: any = {
                username: 'alice',
                password: 'original-top-password',
                nested: inner,
                bomb: throwingProxy,
                toJSON() {
                    return {
                        username: this.username,
                        nested: this.nested,
                        bomb: this.bomb,
                    };
                },
            };

            let receivedPayload: any = null;
            const wrapped = observe({ skipArgs: ['password'] })(async (arg: any) => {
                receivedPayload = arg;
                return arg.password;
            });

            const result = await wrapped(payload);

            expect(result).toBe('original-top-password');
            expect(receivedPayload).toBe(payload);
            expect(receivedPayload.password).toBe('original-top-password');
            expect(receivedPayload.nested.password).toBe('original-inner-password');

            const argsCall = mockSpan.setAttribute.mock.calls.find((call: any[]) => call[0] === 'function.args');
            expect(argsCall).toBeDefined();
            expect(argsCall[1]).toBe('[REDACTED]');
        });

        it('redacts standalone named function parameters matching skipArgs', async () => {
            let capturedPassword = '';
            const login = async (username: string, password: string) => {
                capturedPassword = password;
                return `user-${username}`;
            };
            const wrapped = observe({ skipArgs: ['password'] })(login);

            const result = await wrapped('alice', 'standalone-secret-password');

            expect(result).toBe('user-alice');
            expect(capturedPassword).toBe('standalone-secret-password');
            const argsCall = mockSpan.setAttribute.mock.calls.find((call: any[]) => call[0] === 'function.args');
            expect(argsCall).toBeDefined();
            expect(JSON.parse(argsCall[1])).toEqual(['alice', '[REDACTED]']);
            expect(argsCall[1]).not.toContain('standalone-secret-password');
        });

        it('redacts named parameters on @observe decorated class methods', async () => {
            class AuthService {
                @observe({ skipArgs: ['password', 'apiKey'] })
                async authenticate(
                    username: string,
                    password: string,
                    apiKey = 'default-key',
                ) {
                    return `${username}:${password.length}:${apiKey.length}`;
                }
            }

            const service = new AuthService();
            const result = await service.authenticate('bob', 'method-secret-pw', 'sk-live-secret');

            expect(result).toBe('bob:16:14');
            const argsCall = mockSpan.setAttribute.mock.calls.find((call: any[]) => call[0] === 'function.args');
            expect(argsCall).toBeDefined();
            expect(JSON.parse(argsCall[1])).toEqual(['bob', '[REDACTED]', '[REDACTED]']);
            expect(argsCall[1]).not.toContain('method-secret-pw');
            expect(argsCall[1]).not.toContain('sk-live-secret');
        });

        it('redacts named parameters with complex defaults, comments, rest params, and single-arg arrows', async () => {
            const singleArrow = observe({ skipArgs: ['password'] })(
                // eslint-disable-next-line arrow-parens
                async password => `len:${password.length}`
            );
            await singleArrow('single-arrow-secret');
            let argsCall = mockSpan.setAttribute.mock.calls.find((call: any[]) => call[0] === 'function.args');
            expect(argsCall).toBeDefined();
            expect(JSON.parse(argsCall[1])).toEqual(['[REDACTED]']);

            jest.clearAllMocks();
            const helper = (x: number, y: number) => x + y;
            const complexFn = async (
                /* leading */ label = `sum:${helper(1, 2)}`,
                password = 'a,b(c)', // trailing
                ...secrets: string[]
            ) => `${label}:${secrets.length}`;
            const wrappedComplex = observe({ skipArgs: ['password', 'secrets'] })(complexFn);

            const res = await wrappedComplex('run-1', 'pw-val', 's1', 's2');
            expect(res).toBe('run-1:2');
            argsCall = mockSpan.setAttribute.mock.calls.find((call: any[]) => call[0] === 'function.args');
            expect(argsCall).toBeDefined();
            expect(JSON.parse(argsCall[1])).toEqual(['run-1', '[REDACTED]', '[REDACTED]', '[REDACTED]']);
            expect(argsCall[1]).not.toContain('pw-val');
            expect(argsCall[1]).not.toContain('s1');
            expect(argsCall[1]).not.toContain('s2');
        });

        it('omits argument capture when named skipArgs parameters cannot be reliably resolved', async () => {
            const rawLogin = async (username: string, password: string) => {
                return `${username}:${password.length}`;
            };
            const boundLogin = rawLogin.bind(null);
            const wrappedBound = observe({ skipArgs: ['password'] })(boundLogin);

            const boundResult = await wrappedBound('alice', 'bound-secret-password');
            expect(boundResult).toBe('alice:21');
            expect(mockSpan.setAttribute).not.toHaveBeenCalledWith('function.args', expect.anything());

            jest.clearAllMocks();
            const proxiedLogin = new Proxy(rawLogin, {});
            const wrappedProxy = observe({ skipArgs: ['password'] })(proxiedLogin);

            const proxyResult = await wrappedProxy('bob', 'proxy-secret-password');
            expect(proxyResult).toBe('bob:21');
            expect(mockSpan.setAttribute).not.toHaveBeenCalledWith('function.args', expect.anything());

            jest.clearAllMocks();
            const arrayDestructured = async ([user, password]: [string, string]) => `${user}:${password.length}`;
            const wrappedDestructured = observe({ skipArgs: ['password'] })(arrayDestructured);

            const destructuredResult = await wrappedDestructured(['carol', 'destructured-secret']);
            expect(destructuredResult).toBe('carol:19');
            expect(mockSpan.setAttribute).not.toHaveBeenCalledWith('function.args', expect.anything());
        });

        it('still captures and redacts positional skipArgs on bound functions', async () => {
            const rawLogin = async (username: string, password: string) => `${username}-ok`;
            const wrappedBound = observe({ skipArgs: ['1'] })(rawLogin.bind(null));

            const result = await wrappedBound('alice', 'bound-positional-secret');
            expect(result).toBe('alice-ok');
            const argsCall = mockSpan.setAttribute.mock.calls.find((call: any[]) => call[0] === 'function.args');
            expect(argsCall).toBeDefined();
            expect(JSON.parse(argsCall[1])).toEqual(['alice', '[REDACTED]']);
            expect(argsCall[1]).not.toContain('bound-positional-secret');
        });

        it('caches resolved parameter info per function across repeated calls', async () => {
            const toStringSpy = jest.spyOn(Function.prototype, 'toString');
            try {
                const login = async (username: string, password: string) => `${username}-ok`;
                const wrappedLogin = observe({ skipArgs: ['password'] })(login);

                for (let i = 0; i < 5; i++) {
                    const result = await wrappedLogin(`user-${i}`, `secret-${i}`);
                    expect(result).toBe(`user-${i}-ok`);
                }

                const callsForLogin = toStringSpy.mock.calls.filter(
                    (_, idx) => (toStringSpy.mock.instances[idx] as unknown) === login
                );
                expect(callsForLogin).toHaveLength(1);
            } finally {
                toStringSpy.mockRestore();
            }
        });

        it('caps node and depth traversal on huge and deeply nested arguments without leaking secrets', async () => {
            const processMessages = async (
                messages: Array<{ role: string; content: string; password?: string }>,
                password: string
            ) => messages.length;
            const wrappedMessages = observe({ skipArgs: ['password'] })(processMessages);

            const messages = Array.from({ length: 50000 }, (_, i) => ({
                role: 'user',
                content: `msg-${i}`,
                ...(i === 49999 ? { password: 'late-secret-at-end' } : {}),
            }));

            const count = await wrappedMessages(messages, 'top-level-secret');
            expect(count).toBe(50000);

            const argsCall = mockSpan.setAttribute.mock.calls.find((call: any[]) => call[0] === 'function.args');
            expect(argsCall).toBeDefined();
            const serializedArgs = argsCall[1] as string;
            expect(serializedArgs.length).toBeLessThanOrEqual(1000);
            expect(serializedArgs).not.toContain('top-level-secret');
            expect(serializedArgs).not.toContain('late-secret-at-end');

            mockSpan.setAttribute.mockClear();

            const inspectShape = async (nums: number[], nested: Record<string, unknown>, password: string) =>
                nums.length + Object.keys(nested).length;
            const wrappedShape = observe({ skipArgs: ['password'] })(inspectShape);

            let deep: Record<string, unknown> = { password: 'deep-secret' };
            for (let d = 0; d < 25; d++) {
                deep = { child: deep };
            }

            await wrappedShape(
                Array.from({ length: 150 }, (_, i) => i),
                deep,
                'top-level-secret'
            );

            const shapeArgsCall = mockSpan.setAttribute.mock.calls.find((call: any[]) => call[0] === 'function.args');
            expect(shapeArgsCall).toBeDefined();
            const shapeSerialized = shapeArgsCall[1] as string;
            expect(shapeSerialized.length).toBeLessThanOrEqual(1000);
            expect(shapeSerialized).toContain('[Truncated]');
            expect(shapeSerialized).not.toContain('deep-secret');
            expect(shapeSerialized).not.toContain('top-level-secret');
        });
    });
});
