import { readFile } from "node:fs/promises";
import type { ConversationEvent } from "@agent-replay/core";

export interface TranscriptCursor {
  transcriptPath: string;
  lineCount: number;
  turnId?: string;
  entryId?: string;
  adoptionBoundary?: boolean;
}

export async function ingestTranscript(
  adapter: "codex" | "claude" | "pi",
  transcriptPath: string,
  previousLineCount: number,
): Promise<{ events: ConversationEvent[]; lineCount: number; entryId?: string }> {
  const text = await readFile(transcriptPath, "utf8");
  const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const events: ConversationEvent[] = [];
  let entryId: string | undefined;
  for (const line of lines.slice(previousLineCount)) {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    const record = value as Record<string, unknown>;
    if (typeof record.id === "string") entryId = record.id;
    if (adapter === "codex") events.push(...normalizeCodex(record));
    else if (adapter === "claude") events.push(...normalizeClaude(record));
    else events.push(...normalizePi(record));
  }
  const result: { events: ConversationEvent[]; lineCount: number; entryId?: string } = {
    events,
    lineCount: lines.length,
  };
  if (entryId !== undefined) result.entryId = entryId;
  return result;
}

function normalizeCodex(record: Record<string, unknown>): ConversationEvent[] {
  const outerType = string(record.type);
  const payload = object(record.payload) ?? record;
  const type = string(payload.type) ?? outerType;
  if (outerType === "response_item" || type === "message") {
    const role = string(payload.role);
    const text = contentText(payload.content);
    if (text && role === "user") return [{ type: "user.message", text }];
    if (text && role === "assistant") return [{ type: "assistant.message", text }];
  }
  if (type === "user_message") {
    const text = string(payload.message) ?? string(payload.text);
    return text ? [{ type: "user.message", text }] : [];
  }
  if (type === "agent_message") {
    const text = string(payload.message) ?? string(payload.text);
    return text ? [{ type: "assistant.message", text }] : [];
  }
  if (type === "function_call") {
    return [
      {
        type: "tool.call",
        tool: string(payload.name) ?? "unknown",
        input: parseMaybeJson(payload.arguments),
        ...(typeof payload.call_id === "string" ? { nativeId: payload.call_id } : {}),
      },
    ];
  }
  if (type === "function_call_output") {
    return [
      {
        type: "tool.result",
        tool: null,
        output: payload.output,
        ...(typeof payload.call_id === "string" ? { nativeId: payload.call_id } : {}),
      },
    ];
  }
  return [];
}

function normalizeClaude(record: Record<string, unknown>): ConversationEvent[] {
  const type = string(record.type);
  if (type !== "user" && type !== "assistant") return [];
  const message = object(record.message) ?? record;
  const role = string(message.role) ?? type;
  const content = message.content;
  const events: ConversationEvent[] = [];
  if (typeof content === "string") {
    events.push(role === "user" ? { type: "user.message", text: content } : { type: "assistant.message", text: content });
    return events;
  }
  if (!Array.isArray(content)) return events;
  for (const block of content) {
    const item = object(block);
    if (!item) continue;
    const blockType = string(item.type);
    if (blockType === "text" && typeof item.text === "string") {
      events.push(
        role === "user"
          ? { type: "user.message", text: item.text }
          : { type: "assistant.message", text: item.text },
      );
    } else if (blockType === "tool_use") {
      events.push({
        type: "tool.call",
        tool: string(item.name) ?? "unknown",
        input: item.input,
        ...(typeof item.id === "string" ? { nativeId: item.id } : {}),
      });
    } else if (blockType === "tool_result") {
      events.push({
        type: "tool.result",
        tool: null,
        output: item.content,
        ...(typeof item.tool_use_id === "string" ? { nativeId: item.tool_use_id } : {}),
      });
    }
  }
  return events;
}

function normalizePi(record: Record<string, unknown>): ConversationEvent[] {
  if (string(record.type) !== "message") return [];
  const message = object(record.message);
  if (!message) return [];
  const role = string(message.role);
  const events: ConversationEvent[] = [];
  const text = contentText(message.content);
  if (role === "user" && text) events.push({ type: "user.message", text });
  if (role === "assistant") {
    if (text) events.push({ type: "assistant.message", text });
    if (Array.isArray(message.content)) {
      for (const value of message.content) {
        const block = object(value);
        if (string(block?.type) !== "toolCall") continue;
        events.push({
          type: "tool.call",
          tool: string(block?.name) ?? "unknown",
          input: block?.arguments,
          ...(typeof block?.id === "string" ? { nativeId: block.id } : {}),
        });
      }
    }
  }
  if (role === "toolResult") {
    events.push({
      type: "tool.result",
      tool: string(message.toolName),
      output: message.content,
      ...(typeof message.toolCallId === "string" ? { nativeId: message.toolCallId } : {}),
    });
  }
  return events;
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((item) => {
      const block = object(item);
      if (!block) return "";
      return typeof block.text === "string" ? block.text : "";
    })
    .filter(Boolean)
    .join("\n");
}

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function string(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function parseMaybeJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}
