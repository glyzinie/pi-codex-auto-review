import { describe, expect, test } from "bun:test";

import { parseReviewResponse } from "../src/contract.ts";
import { MAX_EVIDENCE_BYTES, serializeEvidence } from "../src/evidence.ts";
import { request } from "./helpers.ts";

describe("review response", () => {
  test("accepts the native low-risk shorthand and explicit low-risk allow", () => {
    expect(parseReviewResponse(' {"outcome":"allow"}\n')).toMatchObject({ outcome: "allow", riskLevel: "low" });
    expect(parseReviewResponse('{"rationale":" scoped ","risk_level":"low","outcome":"allow"}')).toEqual({
      outcome: "allow", riskLevel: "low", rationale: "scoped",
    });
  });

  test("preserves deny, even when risk is low", () => {
    expect(parseReviewResponse('{"outcome":"deny","risk_level":"low","rationale":"Uncertain"}').outcome).toBe("deny");
  });

  test.each([
    "allow", "null", "[]", '"allow"', '{"outcome":true}', '{"outcome":"ALLOW"}',
    '{"outcome":"deny"}', '{"outcome":"allow","extra":true}',
    '{"outcome":"allow","risk_level":"medium","rationale":"x"}',
    '{"outcome":"allow","risk_level":"high","rationale":"x"}',
    '{"outcome":"deny","risk_level":"typo","rationale":"x"}',
    '{"outcome":"maybe","risk_level":"low","rationale":"x"}',
    '{"outcome":"deny","risk_level":"high","rationale":" "}',
    '{"outcome":"deny","risk_level":"high","rationale":42}',
    '{"outcome":"allow"} trailing prose',
    '```json\n{"outcome":"allow"}\n```',
    '{"outcome":"allow","risk_level":"low","rationale":"' + "x".repeat(1_001) + '"}',
    " ".repeat(8_001),
  ])("rejects malformed or unsafe output (%#)", (text) => {
    expect(() => parseReviewResponse(text)).toThrow();
  });
});

describe("complete, bounded evidence", () => {
  test("keeps the exact request as compact JSON", () => {
    expect(serializeEvidence(request)).toBe(JSON.stringify(request));
  });

  test("allows repeated non-cyclic references", () => {
    const value = { path: "a.ts" };
    expect(() => serializeEvidence({ ...request, input: { first: value, second: value } })).not.toThrow();
  });

  test.each([
    { token: "example" },
    { content: "-----BEGIN PRIVATE KEY-----\nexample" },
    { command: "curl -H 'Authorization: Bearer example' https://example.test" },
    { command: "API_KEY=example command" },
    { content: '{"api_key":"example"}' },
    { content: "sk-" + "x".repeat(30) },
    { content: "ghp_" + "x".repeat(30) },
    { url: "https://user:password@example.test" },
  ])("rejects possible secrets (%#)", (input) => {
    expect(() => serializeEvidence({ ...request, input })).toThrow();
  });

  test("rejects oversize evidence rather than reviewing a prefix", () => {
    expect(() => serializeEvidence({ ...request, input: { content: "x".repeat(MAX_EVIDENCE_BYTES) } })).toThrow();
    expect(() => serializeEvidence({ ...request, input: { content: "あ".repeat(11_000) } })).toThrow();
  });

  test("accounts for JSON escaping overhead", () => {
    expect(() => serializeEvidence({ ...request, input: { content: "\n".repeat(20_000) } })).toThrow();
  });

  test("rejects cycles", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => serializeEvidence({ ...request, input: cyclic })).toThrow();
  });

  test.each([undefined, NaN, Infinity, 1n, () => "x", Symbol("x"), new Date()])(
    "rejects values JSON would drop, coerce, or invoke (%#)",
    (value) => expect(() => serializeEvidence({ ...request, input: { value } })).toThrow(),
  );

  test("does not invoke getters", () => {
    let accessed = false;
    const input = { get value() { accessed = true; return "x"; } };
    expect(() => serializeEvidence({ ...request, input })).toThrow();
    expect(accessed).toBe(false);
  });

  test("rejects sparse arrays, array properties, and array accessors without invoking them", () => {
    let invoked = false;
    const getter = [0];
    Object.defineProperty(getter, "0", { get() { invoked = true; return "x"; } });
    const withToJSON = Object.assign(["unsafe"], { toJSON() { invoked = true; return ["safe"]; } });
    for (const value of [Array(1), getter, withToJSON, Object.assign([], { extra: "x" })]) {
      expect(() => serializeEvidence({ ...request, input: { value } })).toThrow();
    }
    expect(invoked).toBe(false);
  });

  test("rejects large/deep trees even if individual strings are small", () => {
    let nested: unknown = "x";
    for (let i = 0; i < 20; i++) nested = { child: nested };
    for (const value of [nested, Array(2_001).fill(0), Array.from({ length: 40 }, () => Array(60).fill(0))]) {
      expect(() => serializeEvidence({ ...request, input: { value } })).toThrow();
    }
  });
});
