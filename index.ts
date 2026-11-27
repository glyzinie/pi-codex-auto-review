import type { ExtensionAPI, ToolCallEventResult } from "@earendil-works/pi-coding-agent";

import { DEFAULT_TIMEOUT_MS, reviewToolCall, type ReviewResult } from "./src/review.ts";

const STATUS_KEY = "codex-auto-review";
const CONFIRM_TIMEOUT_MS = 60_000;

function block(reason: string): ToolCallEventResult {
  return { block: true, reason: displayText(`Codex auto-review: ${reason}`) };
}

function displayText(text: string): string {
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "�");
}

function confirmationMessage(result: ReviewResult): string {
  const evidence = result.evidence;
  const preview = evidence
    ? evidence.length <= 6_000
      ? evidence
      : evidence.slice(0, 6_000) + "\n[Preview truncated. Inspect the complete original tool call before approving.]"
    : "[Input omitted from review. Inspect the complete original tool call before approving.]";
  // Model text is untrusted, including terminal control sequences.
  const reason = result.reason.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
  return displayText(`${reason}\n\n${preview}\n\nAllow this call once?`);
}

export default function codexAutoReview(pi: ExtensionAPI): void {
  pi.registerFlag("codex-auto-review-tools", {
    type: "string",
    default: "*",
    description: "Exact comma-separated tool names to review, or * for all tools (default).",
  });
  pi.registerFlag("codex-auto-review-timeout-ms", {
    type: "string",
    default: String(DEFAULT_TIMEOUT_MS),
    description: "Codex review deadline in milliseconds (100–120000; default: 20000).",
  });

  let lifetime = new AbortController();
  let pendingReviews = 0;
  let confirmations: Promise<unknown> = Promise.resolve();

  pi.on("session_start", () => {
    lifetime.abort();
    lifetime = new AbortController();
    pendingReviews = 0;
  });
  pi.on("session_shutdown", (_event, ctx) => {
    lifetime.abort();
    if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
  });

  pi.on("tool_call", async (event, ctx) => {
    const toolsFlag = pi.getFlag("codex-auto-review-tools") ?? "*";
    const names = typeof toolsFlag === "string" ? toolsFlag.split(",").map((name) => name.trim()) : [];
    const timeoutMs = Number(pi.getFlag("codex-auto-review-timeout-ms") ?? DEFAULT_TIMEOUT_MS);
    if (
      names.length === 0 || names.some((name) => !name || (name.includes("*") && name !== "*")) ||
      (names.includes("*") && names.length !== 1) ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 120_000
    ) {
      return block("Invalid extension flags; check --codex-auto-review-tools and --codex-auto-review-timeout-ms.");
    }
    if (!names.includes("*") && !names.includes(event.toolName)) return undefined;

    const session = lifetime;
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, session.signal]) : session.signal;
    if (signal.aborted) return block("Cancelled.");

    const updateStatus = () => {
      if (ctx.hasUI && session === lifetime && !session.signal.aborted) {
        ctx.ui.setStatus(STATUS_KEY, pendingReviews > 0 ? `Codex review: ${pendingReviews}` : undefined);
      }
    };
    pendingReviews += 1;
    updateStatus();
    let result: ReviewResult;
    try {
      result = await reviewToolCall(
        { toolName: event.toolName, cwd: ctx.cwd, input: event.input },
        ctx,
        { timeoutMs, signal },
      );
    } finally {
      if (session === lifetime) pendingReviews -= 1;
      updateStatus();
    }

    if (signal.aborted) return block("Cancelled.");
    if (result.decision === "allow") return undefined;
    if (!ctx.hasUI) return block(result.reason + " No UI is available for confirmation.");

    // Nested tool calls can overlap even though Pi preflights top-level siblings in order.
    const confirmation = confirmations.then(async () => {
      if (signal.aborted) return block("Cancelled.");
      try {
        const approved = await ctx.ui.confirm(
          displayText(`Codex auto-review: ${JSON.stringify(event.toolName)}`),
          confirmationMessage(result),
          { signal, timeout: CONFIRM_TIMEOUT_MS },
        );
        if (signal.aborted) return block("Cancelled.");
        return approved ? undefined : block("Not approved by the user.");
      } catch {
        return block("User confirmation failed.");
      }
    });
    confirmations = confirmation.catch(() => undefined);
    return confirmation;
  });
}
