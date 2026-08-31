import type { HomeConversationItem } from "./application.js";

export function filterConversations(
  conversations: HomeConversationItem[],
  query: string,
): HomeConversationItem[] {
  const normalized = query.trim().toLocaleLowerCase();
  if (!normalized) return conversations;
  return conversations.filter((item) => {
    const values = item.kind === "managed"
      ? [item.title, item.agentId ?? ""]
      : [item.title ?? "", item.preview ?? "", item.agentId];
    return values.some((value) => value.toLocaleLowerCase().includes(normalized));
  });
}

export function clampIndex(index: number, length: number): number {
  if (length <= 0) return 0;
  return Math.min(Math.max(index, 0), length - 1);
}

export function moveIndex(index: number, length: number, delta: number): number {
  if (length <= 0) return 0;
  return (index + delta + length) % length;
}

export function relativeTime(timestamp: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.floor((now - timestamp) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  return `${days}d`;
}

export function truncate(value: string, width: number): string {
  if (width <= 0) return "";
  const characters = Array.from(value);
  if (characters.length <= width) return value;
  if (width === 1) return "…";
  return `${characters.slice(0, width - 1).join("")}…`;
}

export function visibleWindow(length: number, selected: number, capacity: number): {
  start: number;
  end: number;
} {
  if (length <= 0 || capacity <= 0) return { start: 0, end: 0 };
  const bounded = clampIndex(selected, length);
  const size = Math.min(length, capacity);
  const preferred = bounded - Math.floor(size / 2);
  const start = Math.min(Math.max(0, preferred), length - size);
  return { start, end: start + size };
}
