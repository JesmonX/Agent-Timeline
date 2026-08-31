import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ConversationEvent, Moment } from "@agent-replay/core";

export interface HandoffPacket {
  packetPath: string;
  fullTranscriptPath: string;
}

export async function createHandoffPacket(
  stateDir: string,
  executionId: string,
  moment: Moment,
  sourceAgent: string,
  targetAgent: string,
  events: ConversationEvent[],
  recentByteLimit = 128 * 1024,
): Promise<HandoffPacket> {
  const directory = join(stateDir, "handoffs", executionId);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const fullTranscriptPath = join(directory, "conversation.md");
  const packetPath = join(directory, "bootstrap.md");
  const rendered = events.map(renderEvent);
  const full = [
    "# Agent Replay conversation transcript",
    "",
    `Source Moment: ${moment.id}`,
    `Source agent: ${sourceAgent}`,
    `Target agent: ${targetAgent}`,
    "",
    ...rendered,
  ].join("\n");
  await writeFile(fullTranscriptPath, full, { mode: 0o600 });

  const firstUser = rendered.find((entry) => entry.startsWith("## User")) ?? "";
  const recent: string[] = [];
  let bytes = 0;
  for (const entry of [...rendered].reverse()) {
    const size = Buffer.byteLength(entry, "utf8");
    if (bytes + size > recentByteLimit) break;
    recent.push(entry);
    bytes += size;
  }
  recent.reverse();
  const bootstrap = [
    "# Agent Replay handoff context",
    "",
    "You are continuing an existing coding task from an immutable Agent Replay Moment.",
    `The exact workspace snapshot has already been restored. Source Moment: ${moment.id}.`,
    `The complete normalized transcript is stored at: ${fullTranscriptPath}`,
    "Consult that file when the recent context below omits needed details.",
    "Do not claim this is a native resume; it is reconstructed context.",
    "",
    "## Original task",
    firstUser || "No normalized user message was available.",
    "",
    "## Recent context",
    ...recent,
  ].join("\n");
  await writeFile(packetPath, bootstrap, { mode: 0o600 });
  return { packetPath, fullTranscriptPath };
}

function renderEvent(event: ConversationEvent): string {
  switch (event.type) {
    case "user.message":
      return `## User\n\n${event.text}`;
    case "assistant.message":
      return `## Assistant\n\n${event.text}`;
    case "tool.call":
      return `## Tool call: ${event.tool}\n\n\`\`\`json\n${safeJson(event.input)}\n\`\`\``;
    case "tool.result":
      return `## Tool result${event.tool ? `: ${event.tool}` : ""}\n\n\`\`\`text\n${truncate(
        typeof event.output === "string" ? event.output : safeJson(event.output),
        4096,
      )}\n\`\`\``;
    case "handoff.boundary":
      return `## Handoff\n\n${event.sourceAgent} → ${event.targetAgent} from ${event.sourceMomentId}`;
    case "system.event":
      return `## System event: ${event.name}\n\n${event.data === undefined ? "" : safeJson(event.data)}`;
  }
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function truncate(value: string, limit: number): string {
  if (value.length <= limit) return value;
  return `${value.slice(0, limit)}\n… [truncated in bootstrap; full event remains in object store]`;
}
