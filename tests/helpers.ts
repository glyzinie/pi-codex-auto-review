import { mock } from "bun:test";
import type { Api, AssistantMessage, Context, Model, ModelsApiStreamOptions, Provider } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ExtensionUIDialogOptions, ToolCallEvent, ToolCallEventResult } from "@earendil-works/pi-coding-agent";

import extension from "../index.ts";

export function codexModel(id = "codex-auto-review"): Model<"openai-responses"> {
  return {
    id, name: id, api: "openai-responses", provider: "openai",
    baseUrl: "https://example.invalid",
    reasoning: true, input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32_000, maxTokens: 4_000,
  };
}

export function message(text = '{"outcome":"allow"}', overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-responses",
    provider: "openai",
    model: "codex-auto-review",
    stopReason: "stop",
    timestamp: Date.now(),
    usage: {
      input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    ...overrides,
  };
}

export function createContext(hasUI = false) {
  const model = codexModel();
  const complete = mock(async (_model: Model<Api>, _context: Context, _options?: ModelsApiStreamOptions<Api>) => message());
  const getModels = mock((): Model<Api>[] => [model]);
  const getProvider = mock((id: string): Pick<Provider, "baseUrl" | "getModels"> | undefined =>
    id === "openai" ? { baseUrl: model.baseUrl, getModels } : undefined);
  const confirm = mock(async (_title: string, _message: string, _options?: ExtensionUIDialogOptions) => false);
  const setStatus = mock((_key: string, _text: string | undefined) => {});
  const ctx = {
    hasUI, cwd: "/workspace", mode: hasUI ? "tui" : "print", signal: undefined,
    modelRegistry: { getProvider, complete },
    ui: { confirm, setStatus },
  } as unknown as ExtensionContext;
  return { ctx, model, complete, getProvider, getModels, confirm, setStatus };
}

export function toolEvent(toolName = "bash", input: Record<string, unknown> = { command: "git status --short" }): ToolCallEvent {
  return { type: "tool_call", toolCallId: "call-1", toolName, input };
}

export function createExtension(flags: Record<string, string | boolean | undefined> = {}) {
  type Hook = (event: unknown, ctx: ExtensionContext) => Promise<ToolCallEventResult | undefined> | void;
  const hooks = new Map<string, Hook>();
  const defaults = new Map<string, string | boolean>();
  const api = {
    on(name: string, handler: Hook) { hooks.set(name, handler); },
    registerFlag(name: string, options: { default: string | boolean }) { defaults.set(name, options.default); },
    getFlag(name: string) { return flags[name] ?? defaults.get(name); },
  } as unknown as ExtensionAPI;
  extension(api);
  return {
    hooks,
    call: (ctx: ExtensionContext, event = toolEvent()) => hooks.get("tool_call")!(event, ctx),
    start: (ctx: ExtensionContext) => hooks.get("session_start")!({ type: "session_start" }, ctx),
    shutdown: (ctx: ExtensionContext) => hooks.get("session_shutdown")!({ type: "session_shutdown" }, ctx),
  };
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

export const request = { toolName: "bash", cwd: "/workspace", input: { command: "git status --short" } };
export const deny = '{"outcome":"deny","risk_level":"high","rationale":"Potentially destructive."}';
