/**
 * Governance hooks framework.
 *
 * Hooks are observers. They run when a span starts (onBeforeExecute) and
 * when it ends (onAfterExecute), dispatched by GovernanceEnrichmentProcessor
 * through the tracer provider. Span start is synchronous, so an async hook
 * is started but not awaited: it cannot delay or block the traced work.
 * Errors and rejections from hooks are swallowed. To allow or deny an
 * action, use govern() or governedToolCall(), not hooks.
 */

import { ISpan } from '../types';

export interface GovernanceHook {
  /** Called when a span starts, before the traced work runs. */
  onBeforeExecute?(span: ISpan, schema?: any): void | Promise<void>;
  /** Called when a span ends, after enrichment and before export. */
  onAfterExecute?(span: ISpan, schema?: any, result?: any): void | Promise<void>;
  onPolicyViolation?(span: ISpan, error: Error): void | Promise<void>;
}

/** Run a hook without letting a throw or a rejected promise escape. */
function runSafely(call: () => void | Promise<void>): void {
  try {
    const result = call();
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
    for (const hook of this.hooks) {
      runSafely(() => hook.onBeforeExecute?.(span, schema));
    }
  }

  public triggerAfterExecute(span: ISpan, schema?: any, result?: any): void {
    for (const hook of this.hooks) {
      runSafely(() => hook.onAfterExecute?.(span, schema, result));
    }
  }

  public triggerPolicyViolation(span: ISpan, error: Error): void {
    for (const hook of this.hooks) {
      runSafely(() => hook.onPolicyViolation?.(span, error));
    }
  }
}

export const governanceHooks = new GovernanceManager();
