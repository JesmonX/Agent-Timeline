import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import type { StateLayout } from "@agent-replay/storage";

export async function appendLifecycleLog(
  layout: StateLayout,
  executionId: string,
  event: string,
  data: Record<string, unknown> = {},
): Promise<void> {
  await appendFile(
    join(layout.logs, `execution-${executionId}.jsonl`),
    `${JSON.stringify({ timestamp: new Date().toISOString(), executionId, event, ...data })}\n`,
    { mode: 0o600 },
  );
}
