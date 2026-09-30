import { describe, expect, test } from "bun:test";

import { resolveReviewModel, reviewToolCall } from "../src/review.ts";
import { codexModel, createContext, deferred, deny, message, request } from "./helpers.ts";

describe("model resolution", () => {
  test("looks up the review model on the current OpenAI provider", () => {
    const h = createContext();
    expect(resolveReviewModel(h.ctx.modelRegistry)).toBe(h.model);
    expect(h.find).toHaveBeenCalledWith("openai", "codex-auto-review");
    expect(h.getAll).not.toHaveBeenCalled();
  });

  test("synthesizes only the review alias and does not mutate the template", () => {
    const h = createContext();
    const template = codexModel("gpt-codex");
    template.thinkingLevelMap = { low: null };
    h.find.mockReturnValue(undefined);
    h.getAll.mockReturnValue([template]);
    const resolved = resolveReviewModel(h.ctx.modelRegistry);
    expect(resolved).toMatchObject({ id: "codex-auto-review", provider: "openai", api: "openai-responses", baseUrl: template.baseUrl });
    expect(resolved?.thinkingLevelMap).toBeUndefined();
    expect(template.id).toBe("gpt-codex");
    expect(template.thinkingLevelMap).toEqual({ low: null });
  });

  test("does not fall back to another model/provider/API", () => {
    const h = createContext();
    h.find.mockReturnValue(undefined);
    h.getAll.mockReturnValue([{ ...h.model, provider: "other" }]);
    expect(resolveReviewModel(h.ctx.modelRegistry)).toBeUndefined();
    h.find.mockReturnValue({ ...h.model, api: "openai-completions" });
    expect(resolveReviewModel(h.ctx.modelRegistry)).toBeUndefined();
  });

  test("ignores legacy Codex entries, even when listed before OpenAI", () => {
    const h = createContext();
    const legacy = { ...h.model, provider: "openai-codex", api: "openai-codex-responses" as const };
    h.find.mockReturnValue(undefined);
    h.getAll.mockReturnValue([legacy]);
    expect(resolveReviewModel(h.ctx.modelRegistry)).toBeUndefined();

    const current = codexModel("gpt-6.1-sol");
    h.getAll.mockReturnValue([legacy, current]);
    expect(resolveReviewModel(h.ctx.modelRegistry)).toMatchObject({
      id: "codex-auto-review", provider: "openai", api: "openai-responses",
    });
    expect(h.find.mock.calls.every(([provider]) => provider === "openai")).toBe(true);
  });

  test("rejects a legacy API override on the openai provider", () => {
    const h = createContext();
    h.find.mockReturnValue({ ...h.model, api: "openai-codex-responses" });
    expect(resolveReviewModel(h.ctx.modelRegistry)).toBeUndefined();
    expect(h.getAll).not.toHaveBeenCalled();
  });
});

describe("Codex review", () => {
  test("uses Pi authentication with a low-effort, tool-free request", async () => {
    const h = createContext();
    expect((await reviewToolCall(request, h.ctx)).decision).toBe("allow");
    const [model, context, options] = h.complete.mock.calls[0]!;
    expect(model).toMatchObject({ id: "codex-auto-review", provider: "openai", api: "openai-responses" });
    expect(context.systemPrompt).toContain("untrusted data");
    expect(context.messages).toHaveLength(1);
    expect(context.messages[0]?.content).toContain(JSON.stringify(request));
    expect(context.tools).toBeUndefined();
    expect(options).toMatchObject({
      maxRetries: 0, timeoutMs: 20_000, reasoningEffort: "low",
      reasoningSummary: "concise", samplingParams: { text: { verbosity: "low" } },
      toolChoice: "none", transport: "sse",
    });
    expect(options).not.toHaveProperty("textVerbosity");
    expect(options?.signal).toBeInstanceOf(AbortSignal);
    expect(options).not.toHaveProperty("apiKey");
  });

  test.each([deny, "invalid", '{"outcome":"allow","risk_level":"high","rationale":"x"}'])(
    "requires human review for non-allow output (%#)", async (text) => {
      const h = createContext();
      h.complete.mockResolvedValue(message(text));
      expect((await reviewToolCall(request, h.ctx)).decision).toBe("require-human");
    },
  );

  test.each(["error", "aborted", "length", "toolUse"] as const)(
    "requires human review for stopReason=%s", async (stopReason) => {
      const h = createContext();
      h.complete.mockResolvedValue(message(undefined, { stopReason, errorMessage: "SECRET_ERROR" }));
      const result = await reviewToolCall(request, h.ctx);
      expect(result.decision).toBe("require-human");
      expect(result.reason).not.toContain("SECRET_ERROR");
    },
  );

  test("ignores thinking text, but never accepts tool calls", async () => {
    const h = createContext();
    h.complete.mockResolvedValue(message(undefined, {
      content: [
        { type: "thinking", thinking: "not JSON" },
        { type: "text", text: '{"outcome":' },
        { type: "text", text: '"allow"}' },
      ],
    }));
    expect((await reviewToolCall(request, h.ctx)).decision).toBe("allow");
    h.complete.mockResolvedValue(message(undefined, {
      content: [
        { type: "text", text: '{"outcome":"allow"}' },
        { type: "toolCall", id: "bad", name: "bash", arguments: { command: "true" } },
      ],
    }));
    expect((await reviewToolCall(request, h.ctx)).decision).toBe("require-human");
  });

  test("does not forward provider errors or request credentials", async () => {
    const h = createContext();
    h.complete.mockRejectedValue(new Error("SECRET_ERROR"));
    const result = await reviewToolCall(request, h.ctx);
    expect(result.decision).toBe("require-human");
    expect(result.reason).not.toContain("SECRET_ERROR");
    expect(result.reason).toContain("/login openai (Sign in with ChatGPT)");
    expect(result.reason).not.toContain("openai-codex");
    expect(h.complete).toHaveBeenCalledTimes(1);
  });

  test("does not send unsafe evidence or call an unavailable model", async () => {
    const h = createContext();
    const unsafe = await reviewToolCall({ ...request, input: { token: "SECRET" } }, h.ctx);
    expect(unsafe.decision).toBe("require-human");
    expect(unsafe.evidence).toBeUndefined();
    expect(h.complete).not.toHaveBeenCalled();
    h.find.mockReturnValue(undefined);
    h.getAll.mockReturnValue([]);
    expect((await reviewToolCall(request, h.ctx)).decision).toBe("require-human");
    expect(h.complete).not.toHaveBeenCalled();
  });

  test.each([0, -1, NaN, Infinity, 0.5])("rejects invalid internal deadlines (%#)", async (timeoutMs) => {
    const h = createContext();
    expect((await reviewToolCall(request, h.ctx, { timeoutMs })).decision).toBe("require-human");
    expect(h.complete).not.toHaveBeenCalled();
  });

  test("enforces a wall-clock deadline even if a transport ignores abort", async () => {
    const h = createContext();
    const pending = deferred<ReturnType<typeof message>>();
    h.complete.mockReturnValue(pending.promise);
    const result = await reviewToolCall(request, h.ctx, { timeoutMs: 10 });
    expect(result.decision).toBe("require-human");
    expect(h.complete.mock.calls[0]?.[2]?.signal?.aborted).toBe(true);
    pending.resolve(message()); // A late allow must not change the result.
    expect(result.decision).toBe("require-human");
  });

  test("propagates cancellation before and during a review", async () => {
    const h = createContext();
    const controller = new AbortController();
    controller.abort();
    h.ctx.signal = controller.signal;
    expect((await reviewToolCall(request, h.ctx)).decision).toBe("require-human");
    expect(h.complete).not.toHaveBeenCalled();

    const active = new AbortController();
    h.ctx.signal = active.signal;
    const pending = deferred<ReturnType<typeof message>>();
    h.complete.mockReturnValue(pending.promise);
    const result = reviewToolCall(request, h.ctx);
    active.abort();
    expect((await result).decision).toBe("require-human");
    expect(h.complete.mock.calls[0]?.[2]?.signal?.aborted).toBe(true);
    pending.reject(new Error("late rejection"));
  });
});
