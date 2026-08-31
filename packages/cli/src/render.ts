import { shortId, type HistoryNode, type StateRepository } from "@agent-replay/core";

export function renderHistory(
  root: HistoryNode | null,
  activeMomentId: string | null,
  repository: StateRepository,
): string {
  if (!root) return "No Moments recorded.";
  const lines: string[] = [];
  const walk = (node: HistoryNode, prefix: string, last: boolean, rootNode: boolean): void => {
    const execution = repository.getExecution(node.moment.executionId);
    const connector = rootNode ? "" : last ? "└── " : "├── ";
    const current = node.moment.id === activeMomentId ? "  ← current" : "";
    lines.push(
      `${prefix}${connector}${shortId(node.moment.id)}  ${node.moment.trigger}  ${execution?.agentId ?? "unknown"}${current}`,
    );
    const childPrefix = rootNode ? "" : `${prefix}${last ? "    " : "│   "}`;
    node.children.forEach((child, index) =>
      walk(child, childPrefix, index === node.children.length - 1, false),
    );
  };
  walk(root, "", true, true);
  return lines.join("\n");
}

export function formatTime(timestamp: number): string {
  return new Date(timestamp).toISOString();
}
