
import { getTracer } from '../auto';
import { SpanStatus } from '../types';
import { ATTR_GUARDRAIL_TRIGGERED, ATTR_GUARDRAIL_NAME, ATTR_GUARDRAIL_CATEGORY } from '../guardrails/constants';
import { enforceToolCall, noteRetrievalAttributes, rememberToolResult } from '../governance/pep';
import { spanLocalRootId } from '../governance/evidence';

export interface ObserveOptions {
    name?: string;
    attributes?: Record<string, unknown>;
    type?: 'span' | 'tool' | 'llm' | 'guardrail';
    /** Alias of `type`. Matches Python `as_type=`. */
    asType?: 'span' | 'tool' | 'llm' | 'guardrail';
    as_type?: 'span' | 'tool' | 'llm' | 'guardrail';
    skipArgs?: string[];
    skip_args?: string[];
    skipResult?: boolean;
    skip_result?: boolean;
    tags?: string[];
    guardrailName?: string;
    guardrailCategory?: string;
}

import { safeSerializeArgs, safeStringify } from './serialization';
export { safeSerializeArgs, safeStringify };

/**
 * Decorator/Wrapper to create spans around functions.
 *
 * Usage:
 * 1. As Method Decorator:
 *    class MyClass {
 *      @observe({ name: 'my-method' })
 *      method() { ... }
 *    }
 *
 * 2. As Function Wrapper:
 *    const protectedFunc = observe({ name: 'my-func' })(originalFunc);
 */
export function observe(options: ObserveOptions = {}) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return function (
        target: any,
        propertyKey?: string,
        descriptor?: PropertyDescriptor
    ): any {
        // Case 1: Method Decorator
        if (descriptor && typeof descriptor.value === 'function') {
            const originalMethod = descriptor.value;
            descriptor.value = createWrapper(
                originalMethod,
                options,
                propertyKey || options.name || 'method'
            );
            return descriptor;
        }

        // Case 2: Function Wrapper (target is the function itself)
        if (typeof target === 'function' && !propertyKey && !descriptor) {
            return createWrapper(target, options, options.name || target.name || 'function');
        }

        // Fallback/Error
        return target;
    };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function createWrapper(fn: any, options: ObserveOptions, defaultName: string) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return function (this: any, ...args: any[]) {
        const tracer = getTracer('default');
        const name = options.name || defaultName;

        const spanType = options.asType || options.as_type || options.type || 'span';
        const attributes: Record<string, unknown> = {
            ...(options.attributes || {}),
            'span.type': spanType,
        };

        if (options.tags && options.tags.length > 0) {
            attributes['span.tags'] = options.tags;
        }

        // Capture arguments safely
        const skipArgsList = options.skipArgs || options.skip_args;
        try {
            const serializedArgs = safeSerializeArgs(fn, args, skipArgsList);
            if (serializedArgs !== undefined) {
                attributes['function.args'] = serializedArgs;
            }
        } catch {
            // Telemetry capture failures must not stop ordinary application execution
        }

        // Auto-set guardrail attributes if type is guardrail
        if (options.type === 'guardrail') {
            if (options.guardrailName) {
                attributes[ATTR_GUARDRAIL_NAME] = options.guardrailName;
            }
            if (options.guardrailCategory) {
                attributes[ATTR_GUARDRAIL_CATEGORY] = options.guardrailCategory;
            }
        }

        return tracer.startActiveSpan(name, async (span) => {
            // Set initial attributes
            for (const [key, value] of Object.entries(attributes)) {
                span.setAttribute(key, value);
            }

            try {
                const toolArgs =
                    args.length === 1 && args[0] && typeof args[0] === 'object' && !Array.isArray(args[0])
                        ? (args[0] as Record<string, unknown>)
                        : { args };
                if (spanType === 'tool') {
                    await enforceToolCall(name, toolArgs);
                }
                const result = await fn.apply(this, args);
                if (spanType === 'tool') {
                    rememberToolResult(name, result, toolArgs);
                }
                noteRetrievalAttributes(span.context?.traceId, span.attributes, spanLocalRootId(span));

                // Auto-set guardrail.triggered if type is guardrail and result is boolean
                if (spanType === 'guardrail' && typeof result === 'boolean') {
                    span.setAttribute(ATTR_GUARDRAIL_TRIGGERED, result);
                }

                // Capture result
                if (!options.skipResult && !options.skip_result) {
                    try {
                        const resStr = typeof result === 'string' ? result : JSON.stringify(result);
                        span.setAttribute('result', resStr.slice(0, 1000));
                    } catch {
                        span.setAttribute('result', String(result).slice(0, 1000));
                    }
                }

                return result;
            } catch (error) {
                if (error instanceof Error) {
                    span.recordException(error);
                    span.status = SpanStatus.ERROR;
                    if (error.message) {
                        span.statusDescription = error.message;
                    }
                }
                throw error;
            } finally {
                span.end();
            }
        });
    };
}
