import { ATTR_AGENT_SPAN_TYPE, ATTR_AGENT_TOOL_NAME, ATTR_SPAN_TYPE } from "./constants";

/**
 * True for the spans the SDK's HTTP instrumentation makes (fetch, axios, Express,
 * Fastify, prompt fetch). They are typed "TOOL" but are plain requests, not tools
 * the agent chose to call. The match is exact on "TOOL" and stops at any tool
 * name, so a real tool that records HTTP attributes is still a tool.
 */
function isSdkHttpSpan(attrs: Record<string, unknown>): boolean {
  return (
    attrs[ATTR_SPAN_TYPE] === "TOOL" &&
    Boolean(attrs["http.method"]) &&
    ![ATTR_AGENT_SPAN_TYPE, ATTR_AGENT_TOOL_NAME, "tool.name", "tool"].some((k) => attrs[k])
  );
}

/**
 * Lowercase span type for tool-use checks; empty for the SDK's own HTTP spans.
 */
export function toolCheckSpanType(attrs: Record<string, unknown>): string {
  if (isSdkHttpSpan(attrs)) {
    return "";
  }
  return String(attrs[ATTR_SPAN_TYPE] || attrs[ATTR_AGENT_SPAN_TYPE] || "").toLowerCase();
}
