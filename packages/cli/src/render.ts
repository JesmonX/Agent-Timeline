import { shortId, type HistoryNode, type StateRepository } from "@agent-replay/core";

export async function renderHistory(
  root: HistoryNode | null,
  activeMomentId: string | null,
  repository: StateRepository,
): Promise<string> {
  if (!root) return "No Moments recorded.";
  const lines: string[] = [];
  const nodes: HistoryNode[] = [];
  const collect = (node: HistoryNode): void => {
    nodes.push(node);
    node.children.forEach(collect);
  };
  collect(root);
  const executions = new Map(
    await Promise.all(nodes.map(async (node) => [
      node.moment.executionId,
      await repository.getExecution(node.moment.executionId),
    ] as const)),
  );
  const walk = (node: HistoryNode, prefix: string, last: boolean, rootNode: boolean): void => {
    const execution = executions.get(node.moment.executionId);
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
