import type { ConversationEvent } from "./types.js";

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      const child = source[key];
      if (child !== undefined) result[key] = canonicalize(child);
    }
    return result;
  }
  return value;
}

export function conversationEventIdentity(event: ConversationEvent): string {
  const value = { ...event } as Record<string, unknown>;
  delete value.createdAt;
  return JSON.stringify(canonicalize(value));
}

export function suffixPrefixOverlap(prior: readonly string[], captured: readonly string[]): number {
  if (prior.length === 0 || captured.length === 0) return 0;
  const prefix = new Array<number>(captured.length).fill(0);
  for (let index = 1; index < captured.length; index += 1) {
    let matched = prefix[index - 1]!;
    while (matched > 0 && captured[index] !== captured[matched]) matched = prefix[matched - 1]!;
    if (captured[index] === captured[matched]) matched += 1;
    prefix[index] = matched;
  }

  let matched = 0;
  for (const event of prior) {
    while (matched > 0 && (matched === captured.length || event !== captured[matched])) {
      matched = prefix[matched - 1]!;
    }
    if (event === captured[matched]) matched += 1;
  }
  return matched;
}
