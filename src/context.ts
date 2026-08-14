/**
 * context.ts — Extract parent conversation context for subagent inheritance.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Extract text from a message content block array. */
export function extractText(content: unknown[]): string {
  return content
    .filter((c: any) => c.type === "text")
    .map((c: any) => c.text ?? "")
    .join("\n");
}

/**
 * Build a text representation of the parent conversation context.
 * Used when inherit_context is true to give the subagent visibility
 * into what has been discussed/done so far.
 */
function formatParentContext(
  entries: ReturnType<ExtensionContext["sessionManager"]["getBranch"]>,
): string {
  if (!entries || entries.length === 0) return "";

  const parts: string[] = [];

  for (const entry of entries) {
    if (entry.type === "message") {
      const msg = entry.message;
      if (msg.role === "user") {
        const text = typeof msg.content === "string"
          ? msg.content
          : extractText(msg.content);
        if (text.trim()) parts.push(`[User]: ${text.trim()}`);
      } else if (msg.role === "assistant") {
        const text = extractText(msg.content);
        if (text.trim()) parts.push(`[Assistant]: ${text.trim()}`);
      }
      // Skip toolResult messages — too verbose for context
    } else if (entry.type === "compaction") {
      // Include compaction summaries — they're already condensed
      if (entry.summary) {
        parts.push(`[Summary]: ${entry.summary}`);
      }
    }
  }

  if (parts.length === 0) return "";

  return `# Parent Conversation Context
The following is the conversation history from the parent session that spawned you.
Use this context to understand what has been discussed and decided so far.

${parts.join("\n\n")}

---
# Your Task (below)
`;
}

export function buildParentContext(ctx: ExtensionContext): string {
  return formatParentContext(ctx.sessionManager.getBranch());
}

export interface ParentContextCapture {
  sourceSessionId: string;
  promptPrefix: string;
}

/** Capture the source session and optional parent conversation without yielding. */
export function captureParentContext(
  ctx: ExtensionContext,
  inheritContext: boolean,
): ParentContextCapture {
  const sessionManager = ctx.sessionManager;
  const sourceSessionId = sessionManager.getSessionId();
  if (typeof sourceSessionId !== "string" || sourceSessionId.length === 0) {
    throw new Error("Cannot capture subagent context without a source session ID");
  }

  return {
    sourceSessionId,
    promptPrefix: inheritContext
      ? formatParentContext(sessionManager.getBranch())
      : "",
  };
}
