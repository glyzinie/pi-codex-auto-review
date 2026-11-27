import { describe, expect, mock, test } from "bun:test";
import { createModels, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";

import { reviewToolCall } from "../src/review.ts";
import { createContext, request } from "./helpers.ts";

function reviewResponse(): Response {
  const text = '{"outcome":"allow"}';
  const item = {
    id: "msg-test", type: "message", role: "assistant", status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };
  const events = [
    { type: "response.created", response: { id: "resp-test", status: "in_progress" } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
    { type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: item.id, delta: text },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: {
      id: "resp-test", status: "completed", output: [item],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    } },
  ];
  const body = events.map((event, sequence_number) =>
    `event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number })}\n\n`,
  ).join("");
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

async function providerContext(authType: "oauth" | "api_key", response: () => Response) {
  // Isolated credentials and an injected fetch: no user auth or network is accessed.
  const credential = authType === "oauth"
    ? { type: "oauth" as const, access: "test-chatgpt-token", refresh: "unused", expires: Date.now() + 3_600_000 }
    : { type: "api_key" as const, key: "sk-test-api-key" };
  const credentials = new InMemoryCredentialStore();
  await credentials.modify("openai", async () => credential);
  const models = createModels({
    credentials,
    authContext: { env: async () => undefined, fileExists: async () => false },
  });
  models.setProvider(openaiProvider());
  const captured: Request[] = [];
  const fetchMock = mock(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    captured.push(new Request(input, init));
    return response();
  });
  const h = createContext();
  h.getProvider.mockImplementation((id) => models.getProvider(id));
  h.complete.mockImplementation((model, context, options) => models.complete(model, context, {
    ...options, fetch: fetchMock as unknown as typeof fetch,
  }));
  return { ...h, captured };
}

describe("OpenAI Responses provider integration (mock HTTP)", () => {
  test.each(["oauth", "api_key"] as const)("uses %s auth for openai/codex-auto-review", async (authType) => {
    const h = await providerContext(authType, reviewResponse);
    expect((await reviewToolCall(request, h.ctx)).decision).toBe("allow");
    expect(h.captured).toHaveLength(1);
    const sent = h.captured[0]!;
    expect(sent.url).toBe("https://api.openai.com/v1/responses");
    expect(sent.method).toBe("POST");
    expect(sent.headers.get("authorization")).toBe(
      authType === "oauth" ? "Bearer test-chatgpt-token" : "Bearer sk-test-api-key",
    );
    const payload = await sent.json();
    expect(payload).toMatchObject({
      model: "codex-auto-review", stream: true, store: false, tool_choice: "none",
      reasoning: { effort: "low", summary: "concise" }, text: { verbosity: "low" },
    });
    expect(payload).not.toHaveProperty("tools");
    expect(payload).not.toHaveProperty("textVerbosity");
    expect(payload).not.toHaveProperty("max_output_tokens");
    expect(h.getProvider.mock.calls).toEqual([["openai"]]);
  });

  test("reports an unavailable model without leaking the provider error or retrying", async () => {
    const h = await providerContext("oauth", () => Response.json({
      error: { message: "PRIVATE_PROVIDER_DETAIL", type: "invalid_request_error", code: "model_not_found" },
    }, { status: 404 }));
    const result = await reviewToolCall(request, h.ctx);
    expect(result.decision).toBe("require-human");
    expect(result.reason).toContain("/login openai");
    expect(result.reason).toContain("codex-auto-review");
    expect(result.reason).not.toContain("PRIVATE_PROVIDER_DETAIL");
    expect(h.complete).toHaveBeenCalledTimes(1);
    expect(h.captured).toHaveLength(1);
    expect(h.captured[0]?.url).toBe("https://api.openai.com/v1/responses");
  });
});
