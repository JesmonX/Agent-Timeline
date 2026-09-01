import { invariant } from "./errors.js";
import type { Moment, MomentId, Timeline, TimelineId } from "./types.js";
import type { StateRepository } from "./repository.js";

export interface HistoryNode {
  moment: Moment;
  children: HistoryNode[];
}

export class TimelineService {
  constructor(private readonly repository: StateRepository) {}

  async switchActive(timelineId: TimelineId, momentId: MomentId): Promise<Timeline> {
    const running = await this.repository.findRunningExecution(timelineId);
    invariant(
      running === null,
      "timeline_running",
      `Timeline ${timelineId} has a running execution; exit it before switching Moments.`,
    );
    await this.repository.setActiveMoment(timelineId, momentId);
    const timeline = await this.repository.getTimeline(timelineId);
    invariant(timeline, "timeline_not_found", `Timeline ${timelineId} does not exist.`);
    return timeline;
  }

  async tree(timelineId: TimelineId): Promise<HistoryNode | null> {
    const timeline = await this.repository.getTimeline(timelineId);
    invariant(timeline, "timeline_not_found", `Timeline ${timelineId} does not exist.`);
    if (timeline.rootMomentId === null) return null;

    const moments = await this.repository.listMoments(timelineId);
    const nodes = new Map<string, HistoryNode>();
    for (const moment of moments) nodes.set(moment.id, { moment, children: [] });
    for (const moment of moments) {
      if (moment.parentId === null) continue;
      const parent = nodes.get(moment.parentId);
      invariant(parent, "history_corrupt", `Moment ${moment.id} has a missing parent.`);
      parent.children.push(nodes.get(moment.id)!);
    }
    for (const node of nodes.values()) {
      node.children.sort((a, b) => a.moment.createdAt - b.moment.createdAt);
    }
    return nodes.get(timeline.rootMomentId) ?? null;
  }
}
