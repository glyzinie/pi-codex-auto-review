export interface ReviewRequest {
  toolName: string;
  cwd: string;
  input: Record<string, unknown>;
}

export const MAX_EVIDENCE_BYTES = 32_000;
const SECRET_KEY = /password|passwd|secret|token|api[_-]?key|authorization|cookie|credential/i;
const SECRET_TEXT = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\bBearer\s+\S+|\bsk-[A-Za-z0-9_-]{16,}|\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})|(?:^|[\s;&])\w*(?:TOKEN|SECRET|PASSWORD|API_KEY|APIKEY)\s*=\s*[^\s;&]+|["']?(?:password|passwd|secret|token|api[_-]?key|authorization|cookie|credential)["']?\s*:\s*["'][^"']+["']|https?:\/\/[^\s/:]+:[^\s/@]+@/im;

/** Validate the complete evidence; never approve a truncated or redacted call. */
export function serializeEvidence(request: ReviewRequest): string {
  let nodes = 0;
  let bytes = 0;
  const ancestors = new Set<object>();

  function inspect(value: unknown, depth: number): void {
    if (++nodes > 2_000 || depth > 16) throw new Error("Review evidence is too complex.");
    if (typeof value === "string") {
      bytes += Buffer.byteLength(value, "utf8");
      if (bytes > MAX_EVIDENCE_BYTES) throw new Error("Review evidence is too large.");
      if (SECRET_TEXT.test(value)) throw new Error("Possible secret in review evidence.");
      return;
    }
    if (value === null || typeof value === "boolean") return;
    if (typeof value === "number" && Number.isFinite(value)) return;
    if (typeof value !== "object" || value === null) {
      throw new Error("Review evidence contains a non-JSON value.");
    }
    if (ancestors.has(value)) throw new Error("Review evidence contains a cycle.");
    const proto: unknown = Object.getPrototypeOf(value);
    if (!Array.isArray(value) && proto !== Object.prototype && proto !== null) {
      throw new Error("Review evidence must contain plain JSON objects.");
    }

    ancestors.add(value);
    try {
      if (Array.isArray(value)) {
        if (value.length > 2_000) throw new Error("Review evidence is too complex.");
        if (proto !== Array.prototype || Reflect.ownKeys(value).length !== value.length + 1) {
          throw new Error("Review evidence contains a non-JSON array.");
        }
        for (let index = 0; index < value.length; index += 1) {
          const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
          if (!descriptor?.enumerable || !("value" in descriptor)) {
            throw new Error("Review evidence contains a sparse array or accessor.");
          }
          inspect(descriptor.value, depth + 1);
        }
      } else {
        const keys = Reflect.ownKeys(value);
        if (keys.length > 2_000) throw new Error("Review evidence is too complex.");
        for (const key of keys) {
          if (typeof key !== "string") throw new Error("Review evidence contains a symbol key.");
          const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
          if (!descriptor.enumerable || !("value" in descriptor)) {
            throw new Error("Review evidence contains a non-JSON property.");
          }
          if (SECRET_KEY.test(key)) throw new Error("Possible secret in review evidence.");
          inspect(key, depth + 1);
          inspect(descriptor.value, depth + 1);
        }
      }
    } finally {
      ancestors.delete(value);
    }
  }

  inspect(request, 0);
  const serialized = JSON.stringify(request);
  if (Buffer.byteLength(serialized, "utf8") > MAX_EVIDENCE_BYTES) {
    throw new Error("Review evidence is too large.");
  }
  return serialized;
}
