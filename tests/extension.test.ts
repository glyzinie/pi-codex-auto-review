import { describe, expect, test } from "bun:test";

import { createContext, createExtension, deferred, deny, message, toolEvent } from "./helpers.ts";

describe("tool_call hook", () => {
  test("registers lifecycle hooks and allows a low-risk call without a dialog", async () => {
    const h = createContext(true);
    const ext = createExtension();
    expect([...ext.hooks.keys()].sort()).toEqual(["session_shutdown", "session_start", "tool_call"]);
    await ext.start(h.ctx);
    expect(await ext.call(h.ctx)).toBeUndefined();
    expect(h.complete).toHaveBeenCalledTimes(1);
    expect(h.confirm).not.toHaveBeenCalled();
    expect(h.setStatus.mock.calls.at(-1)).toEqual(["codex-auto-review", undefined]);
  });

  test("allows a low-risk call in print/JSON mode", async () => {
    const h = createContext();
    expect(await createExtension().call(h.ctx)).toBeUndefined();
    expect(h.confirm).not.toHaveBeenCalled();
    expect(h.setStatus).not.toHaveBeenCalled();
  });

  test.each([deny, "invalid"])("blocks non-allow results without UI (%#)", async (text) => {
    const h = createContext();
    h.complete.mockResolvedValue(message(text));
    expect(await createExtension().call(h.ctx)).toMatchObject({ block: true });
    expect(h.confirm).not.toHaveBeenCalled();
  });

  test("removes terminal controls from non-interactive block reasons", async () => {
    const h = createContext();
    h.complete.mockResolvedValue(message(JSON.stringify({
      outcome: "deny", risk_level: "high", rationale: "\u001b[2J\u009bunsafe",
    })));
    const result = await createExtension().call(h.ctx);
    expect(result?.block).toBe(true);
    expect(result?.reason).not.toContain("\u001b");
    expect(result?.reason).not.toContain("\u009b");
  });

  test("blocks errors and secret-bearing calls without UI", async () => {
    const h = createContext();
    h.complete.mockRejectedValue(new Error("network failure"));
    const ext = createExtension();
    expect(await ext.call(h.ctx)).toMatchObject({ block: true });
    expect(await ext.call(h.ctx, toolEvent("bash", { command: "TOKEN=example true" }))).toMatchObject({ block: true });
    expect(h.complete).toHaveBeenCalledTimes(1);
  });

  test.each([true, false])("uses explicit one-call human approval: %s", async (approved) => {
    const h = createContext(true);
    h.complete.mockResolvedValue(message(deny));
    h.confirm.mockResolvedValue(approved);
    const result = await createExtension().call(h.ctx);
    expect(result).toEqual(approved ? undefined : { block: true, reason: "Codex auto-review: Not approved by the user." });
    expect(h.confirm.mock.calls[0]?.[1]).toContain("git status --short");
    expect(h.confirm.mock.calls[0]?.[2]).toMatchObject({ timeout: 60_000 });
    expect(h.confirm.mock.calls[0]?.[2]?.signal).toBeInstanceOf(AbortSignal);
  });

  test("falls back to confirmation on a provider error, without leaking raw errors", async () => {
    const h = createContext(true);
    h.complete.mockRejectedValue(new Error("SECRET_ERROR"));
    h.confirm.mockResolvedValue(true);
    expect(await createExtension().call(h.ctx)).toBeUndefined();
    expect(h.confirm.mock.calls[0]?.[1]).not.toContain("SECRET_ERROR");
  });

  test("does not include rejected evidence or raw terminal controls in confirmation", async () => {
    const h = createContext(true);
    const ext = createExtension();
    await ext.call(h.ctx, toolEvent("write", { content: "sk-" + "x".repeat(30) }));
    expect(h.complete).not.toHaveBeenCalled();
    expect(h.confirm.mock.calls[0]?.[1]).toContain("Input omitted");
    expect(h.confirm.mock.calls[0]?.[1]).not.toContain("sk-");

    h.complete.mockResolvedValue(message(JSON.stringify({
      outcome: "deny", risk_level: "high", rationale: "\u001b[2Junsafe",
    })));
    await ext.call(h.ctx);
    expect(h.confirm.mock.calls[1]?.[1]).not.toContain("\u001b");

    await ext.call(h.ctx, toolEvent("tool\u009bname", { command: "printf '\u009b2J'" }));
    expect(h.confirm.mock.calls[2]?.[0]).not.toContain("\u009b");
    expect(h.confirm.mock.calls[2]?.[1]).not.toContain("\u009b");
  });

  test("reviews unknown/custom tools and nested calls by default", async () => {
    const h = createContext();
    const event = { ...toolEvent("mcp__example__delete"), toolCallId: "parent/1", parentToolCallId: "parent" };
    await createExtension().call(h.ctx, event);
    expect(h.complete).toHaveBeenCalledTimes(1);
    expect(h.complete.mock.calls[0]?.[1].messages[0]?.content).toContain("mcp__example__delete");
  });

  test("supports exact tool filters and a custom deadline", async () => {
    const h = createContext();
    const ext = createExtension({ "codex-auto-review-tools": "bash, write", "codex-auto-review-timeout-ms": "1000" });
    expect(await ext.call(h.ctx, toolEvent("read", { path: "README.md" }))).toBeUndefined();
    expect(h.complete).not.toHaveBeenCalled();
    await ext.call(h.ctx);
    expect(h.complete.mock.calls[0]?.[2]?.timeoutMs).toBe(1_000);
  });

  test.each([
    { "codex-auto-review-tools": "" },
    { "codex-auto-review-tools": "bash," },
    { "codex-auto-review-tools": "*,bash" },
    { "codex-auto-review-tools": "bash*" },
    { "codex-auto-review-tools": true },
    { "codex-auto-review-timeout-ms": "NaN" },
    { "codex-auto-review-timeout-ms": "0" },
    { "codex-auto-review-timeout-ms": "120001" },
    { "codex-auto-review-timeout-ms": "100.5" },
  ])("fails closed on invalid flags (%#)", async (flags) => {
    const h = createContext(true);
    expect(await createExtension(flags).call(h.ctx)).toMatchObject({ block: true });
    expect(h.complete).not.toHaveBeenCalled();
    expect(h.confirm).not.toHaveBeenCalled();
  });

  test("does not cache an earlier human approval", async () => {
    const h = createContext(true);
    h.complete.mockResolvedValue(message(deny));
    h.confirm.mockResolvedValue(true);
    const ext = createExtension();
    await ext.call(h.ctx);
    await ext.call(h.ctx);
    expect(h.confirm).toHaveBeenCalledTimes(2);
    expect(h.complete).toHaveBeenCalledTimes(2);
  });

  test("serializes confirmations for overlapping nested tool calls", async () => {
    const h = createContext(true);
    h.complete.mockResolvedValue(message(deny));
    const firstDialog = deferred<boolean>();
    const shown = deferred<void>();
    h.confirm.mockImplementationOnce(async () => { shown.resolve(); return firstDialog.promise; });
    h.confirm.mockResolvedValueOnce(false);
    const ext = createExtension();
    const nested = { ...toolEvent(), parentToolCallId: "parent" };
    const first = ext.call(h.ctx, { ...nested, toolCallId: "parent/1" });
    const second = ext.call(h.ctx, { ...nested, toolCallId: "parent/2" });
    await shown.promise;
    expect(h.complete).toHaveBeenCalledTimes(2);
    expect(h.confirm).toHaveBeenCalledTimes(1);
    firstDialog.resolve(true);
    expect(await first).toBeUndefined();
    expect(await second).toMatchObject({ block: true });
    expect(h.confirm).toHaveBeenCalledTimes(2);
  });

  test("a failed dialog does not poison later confirmations", async () => {
    const h = createContext(true);
    h.complete.mockResolvedValue(message(deny));
    h.confirm.mockRejectedValueOnce(new Error("UI failure"));
    h.confirm.mockResolvedValueOnce(true);
    const ext = createExtension();
    expect(await ext.call(h.ctx)).toMatchObject({ block: true });
    expect(await ext.call(h.ctx)).toBeUndefined();
  });

  test("does not review or prompt after cancellation", async () => {
    const h = createContext(true);
    h.ctx.signal = AbortSignal.abort();
    expect(await createExtension().call(h.ctx)).toMatchObject({ block: true });
    expect(h.complete).not.toHaveBeenCalled();
    expect(h.confirm).not.toHaveBeenCalled();
  });

  test("never accepts a late approval after cancellation", async () => {
    const h = createContext(true);
    h.complete.mockResolvedValue(message(deny));
    const controller = new AbortController();
    h.ctx.signal = controller.signal;
    h.confirm.mockImplementation(async () => { controller.abort(); return true; });
    expect(await createExtension().call(h.ctx)).toMatchObject({ block: true, reason: "Codex auto-review: Cancelled." });
  });

  test("does not open a queued dialog after cancellation", async () => {
    const firstContext = createContext(true);
    const secondContext = createContext(true);
    firstContext.complete.mockResolvedValue(message(deny));
    secondContext.complete.mockResolvedValue(message(deny));
    const controller = new AbortController();
    secondContext.ctx.signal = controller.signal;
    const shown = deferred<void>();
    const dialog = deferred<boolean>();
    firstContext.confirm.mockImplementation(async () => { shown.resolve(); return dialog.promise; });
    const ext = createExtension();
    const first = ext.call(firstContext.ctx);
    const second = ext.call(secondContext.ctx);
    await shown.promise;
    controller.abort();
    dialog.resolve(false);
    await first;
    expect(await second).toMatchObject({ block: true });
    expect(secondContext.confirm).not.toHaveBeenCalled();
  });

  test("aborts in-flight work on shutdown and works after a new session starts", async () => {
    const h = createContext(true);
    const pending = deferred<ReturnType<typeof message>>();
    h.complete.mockReturnValueOnce(pending.promise);
    const ext = createExtension();
    const result = ext.call(h.ctx);
    await ext.shutdown(h.ctx);
    expect(await result).toMatchObject({ block: true });
    expect(h.complete.mock.calls[0]?.[2]?.signal?.aborted).toBe(true);
    expect(h.confirm).not.toHaveBeenCalled();
    pending.resolve(message());
    await ext.start(h.ctx);
    expect(await ext.call(h.ctx)).toBeUndefined();
  });
});
