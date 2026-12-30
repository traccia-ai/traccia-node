/**
 * Governance hooks framework.
 *
 * Hooks are observers. They run when a span starts (onBeforeExecute) and
 * when it ends (onAfterExecute), dispatched by GovernanceEnrichmentProcessor
 * through the tracer provider. Span start is synchronous, so an async hook
 * is started but not awaited: it cannot delay or block the traced work.
 * Errors and rejections from hooks are swallowed. To allow or deny an
 * action, use govern() or governedToolCall(), not hooks.
 *
 * Spans a hook starts, directly or after an await, do not run hooks again,
 * so a hook that traces its own work cannot trigger itself.
 */

import { AsyncLocalStorage } from 'async_hooks';
import { ISpan } from '../types';

export interface GovernanceHook {
  /** Called when a span starts, before the traced work runs. */
  onBeforeExecute?(span: ISpan, schema?: any): void | Promise<void>;
  /** Called when a span ends, after enrichment and before export. */
  onAfterExecute?(span: ISpan, schema?: any, result?: any): void | Promise<void>;
  onPolicyViolation?(span: ISpan, error: Error): void | Promise<void>;
}

const HOOK_SCOPE_KEY = Symbol.for('traccia.governanceHookScope');

/**
 * Marks code running inside a hook, including its async continuations.
 * Shared on globalThis like the span context, so the CLI bundle and the
 * public SDK agree on it.
 */
function hookScope(): AsyncLocalStorage<true> {
  const host = globalThis as typeof globalThis & { [HOOK_SCOPE_KEY]?: AsyncLocalStorage<true> };
  if (!host[HOOK_SCOPE_KEY]) host[HOOK_SCOPE_KEY] = new AsyncLocalStorage<true>();
  return host[HOOK_SCOPE_KEY];
}

function inHook(): boolean {
  return hookScope().getStore() === true;
}

/** Spans started inside a hook. They skip hooks at end too, wherever they end. */
const hookSpans = new WeakSet<ISpan>();

/**
 * Run a hook inside the hook scope, without letting a throw or a rejected
 * promise escape.
 */
function runSafely(call: () => void | Promise<void>): void {
  try {
    const result = hookScope().run(true, call);
    if (result) {
      result.then(undefined, () => {
        // Swallow async hook failures
      });
    }
  } catch {
    // Swallow sync hook failures
  }
}

/**
 * Registry for governance hooks.
 */
export class GovernanceManager {
  private hooks: GovernanceHook[] = [];

  public registerHooks(hook: GovernanceHook): void {
    this.hooks.push(hook);
  }

  public getHooks(): GovernanceHook[] {
    return this.hooks;
  }

  public triggerBeforeExecute(span: ISpan, schema?: any): void {
    if (inHook()) {
      hookSpans.add(span);
      return;
    }
    for (const hook of this.hooks) {
      runSafely(() => hook.onBeforeExecute?.(span, schema));
    }
  }

  public triggerAfterExecute(span: ISpan, schema?: any, result?: any): void {
    if (inHook() || hookSpans.has(span)) return;
    for (const hook of this.hooks) {
      runSafely(() => hook.onAfterExecute?.(span, schema, result));
    }
  }

  public triggerPolicyViolation(span: ISpan, error: Error): void {
    if (inHook() || hookSpans.has(span)) return;
    for (const hook of this.hooks) {
      runSafely(() => hook.onPolicyViolation?.(span, error));
    }
  }
}

export const governanceHooks = new GovernanceManager();
