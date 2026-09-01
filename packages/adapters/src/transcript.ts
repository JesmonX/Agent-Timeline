import { open, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import type { ConversationEvent, RawTranscriptDelta } from "@agent-replay/core";
import { AgentReplayError } from "@agent-replay/core";

const READ_BUFFER_BYTES = 64 * 1024;
const MAX_RECORD_BYTES = 32 * 1024 * 1024;

export interface TranscriptCursor {
  transcriptPath: string;
  lineCount: number;
  byteOffset?: number;
  fileIdentity?: string;
  fileSize?: number;
  turnId?: string;
  entryId?: string;
  adoptionBoundary?: boolean;
}

export async function ingestTranscript(
  adapter: "codex" | "claude" | "pi",
  transcriptPath: string,
  previous: number | TranscriptCursor,
): Promise<{
  events: ConversationEvent[];
  lineCount: number;
  byteOffset: number;
  fileIdentity: string;
  fileSize: number;
  entryId?: string;
  rawDelta?: RawTranscriptDelta;
}> {
  const metadata = await stat(transcriptPath);
  const fileIdentity = `${metadata.dev}:${metadata.ino}`;
  const prior: Partial<TranscriptCursor> & { lineCount: number } = typeof previous === "number"
    ? { lineCount: previous }
    : previous;
  let byteOffset = 0;
  let lineCount = 0;
  if (
    prior.byteOffset !== undefined &&
    prior.fileIdentity === fileIdentity &&
    metadata.size >= prior.byteOffset
  ) {
    byteOffset = prior.byteOffset;
    lineCount = prior.lineCount;
  } else if (prior.lineCount > 0) {
    byteOffset = await byteOffsetAfterNonEmptyLines(transcriptPath, metadata.size, prior.lineCount);
    lineCount = prior.lineCount;
  }
  const events: ConversationEvent[] = [];
  let entryId: string | undefined;
  let completedLineCount = 0;
  let committedOffset = byteOffset;
  const rawHash = createHash("sha256");
  const handle = await open(transcriptPath, "r");
  try {
    const opened = await handle.stat();
    const openedIdentity = `${opened.dev}:${opened.ino}`;
    if (openedIdentity !== fileIdentity) {
      throw new AgentReplayError(
        "transcript_replaced_during_capture",
        `Transcript ${transcriptPath} was replaced while it was being captured.`,
      );
    }
    const buffer = Buffer.allocUnsafe(READ_BUFFER_BYTES);
    let position = byteOffset;
    let pending: Buffer[] = [];
    let pendingBytes = 0;
    while (position < metadata.size) {
      const requested = Math.min(buffer.length, metadata.size - position);
      const { bytesRead } = await handle.read(buffer, 0, requested, position);
      if (bytesRead === 0) break;
      let segmentStart = 0;
      for (let index = 0; index < bytesRead; index += 1) {
        if (buffer[index] !== 0x0a) continue;
        const segment = buffer.subarray(segmentStart, index);
        pendingBytes += segment.length;
        if (pendingBytes > MAX_RECORD_BYTES) throw recordTooLarge(transcriptPath);
        if (segment.length > 0) pending.push(Buffer.from(segment));
        const line = pending.length === 0 ? Buffer.alloc(0) : Buffer.concat(pending, pendingBytes);
        rawHash.update(line);
        rawHash.update(Buffer.from([0x0a]));
        const end = line.length > 0 && line[line.length - 1] === 0x0d ? line.length - 1 : line.length;
        const text = line.subarray(0, end).toString("utf8");
        if (text.trim().length > 0) {
          completedLineCount += 1;
          try {
            const record = JSON.parse(text) as Record<string, unknown>;
            if (typeof record.id === "string") entryId = record.id;
            if (adapter === "codex") events.push(...normalizeCodex(record));
            else if (adapter === "claude") events.push(...normalizeClaude(record));
            else events.push(...normalizePi(record));
          } catch {
            // The complete native record remains available through rawDelta.
          }
        }
        pending = [];
        pendingBytes = 0;
        segmentStart = index + 1;
        committedOffset = position + index + 1;
      }
      const tail = buffer.subarray(segmentStart, bytesRead);
      pendingBytes += tail.length;
      if (pendingBytes > MAX_RECORD_BYTES) throw recordTooLarge(transcriptPath);
      if (tail.length > 0) pending.push(Buffer.from(tail));
      position += bytesRead;
    }
  } finally {
    await handle.close();
  }
  const result: {
    events: ConversationEvent[];
    lineCount: number;
    byteOffset: number;
    fileIdentity: string;
    fileSize: number;
    entryId?: string;
    rawDelta?: RawTranscriptDelta;
  } = {
    events,
    lineCount: lineCount + completedLineCount,
    byteOffset: committedOffset,
    fileIdentity,
    fileSize: metadata.size,
  };
  if (entryId !== undefined) result.entryId = entryId;
  if (committedOffset > byteOffset) {
    result.rawDelta = {
      adapterId: adapter,
      transcriptPath,
      fileIdentity,
      startOffset: byteOffset,
      endOffset: committedOffset,
      contentSha256: rawHash.digest("hex"),
    };
  }
  return result;
}

async function byteOffsetAfterNonEmptyLines(path: string, size: number, count: number): Promise<number> {
  const handle = await open(path, "r");
  let lines = 0;
  let hasContent = false;
  let position = 0;
  const buffer = Buffer.allocUnsafe(READ_BUFFER_BYTES);
  try {
    while (position < size) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - position), position);
      if (bytesRead === 0) break;
      for (let index = 0; index < bytesRead; index += 1) {
        const byte = buffer[index]!;
        if (byte === 0x0a) {
          if (hasContent) lines += 1;
          hasContent = false;
          if (lines === count) return position + index + 1;
        } else if (byte !== 0x0d && byte !== 0x20 && byte !== 0x09) {
          hasContent = true;
        }
      }
      position += bytesRead;
    }
    if (hasContent) lines += 1;
    return size;
  } finally {
    await handle.close();
  }
}

function recordTooLarge(path: string): AgentReplayError {
  return new AgentReplayError(
    "transcript_record_too_large",
    `Transcript ${path} contains a record larger than ${MAX_RECORD_BYTES} bytes.`,
  );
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
        ...toolResultState(payload),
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
        ...toolResultState(item),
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
      ...toolResultState(message),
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

function toolResultState(value: Record<string, unknown>): { status?: string; isError?: boolean } {
  const status = string(value.status);
  const explicitError = value.is_error ?? value.isError;
  const isError = typeof explicitError === "boolean"
    ? explicitError
    : status === "error" || status === "failed" || status === "failure";
  return {
    ...(status ? { status } : {}),
    ...(typeof explicitError === "boolean" || isError ? { isError } : {}),
  };
}
