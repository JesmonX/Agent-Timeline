import type { AgentAdapter } from "@agent-replay/core";
import { ClaudeAdapter } from "./claude.js";
import { CodexAdapter } from "./codex.js";
import { PiAdapter } from "./pi.js";

export class AdapterRegistry {
  private readonly adapters = new Map<string, AgentAdapter>();

  constructor(adapters: AgentAdapter[] = [new CodexAdapter(), new ClaudeAdapter(), new PiAdapter()]) {
    for (const adapter of adapters) this.adapters.set(adapter.id, adapter);
  }

  get(id: string): AgentAdapter {
    const adapter = this.adapters.get(id);
    if (!adapter) throw new Error(`Unsupported agent: ${id}`);
    return adapter;
  }

  list(): AgentAdapter[] {
    return [...this.adapters.values()];
  }
}
