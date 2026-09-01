import { AgentReplayError, type Project, type Timeline } from "@agent-replay/core";
import { detectSource } from "@agent-replay/storage";
import { relative, resolve, sep } from "node:path";
import type { ParsedArgs } from "./args.js";
import { optionString } from "./args.js";
import type { Services } from "./services.js";

export async function currentProject(services: Services, required: true): Promise<Project>;
export async function currentProject(services: Services, required: false): Promise<Project | null>;
export async function currentProject(services: Services, required: boolean): Promise<Project | null> {
  const detected = await detectSource(process.cwd());
  let project = await services.repository.findProjectByRoot(detected.rootPath);
  if (!project) {
    const cwd = resolve(process.cwd());
    const workspace = (await services.repository.listWorkspaces())
      .filter((candidate) => within(cwd, candidate.path))
      .sort((left, right) => right.path.length - left.path.length)[0];
    project = workspace ? await services.repository.getProject(workspace.projectId) : null;
    if (!project) {
      project = (await services.repository.listProjects())
        .filter((candidate) => within(cwd, candidate.rootPath))
        .sort((left, right) => right.rootPath.length - left.rootPath.length)[0] ?? null;
    }
  }
  if (!project && required) {
    throw new AgentReplayError(
      "project_not_found",
      "This directory has not been launched with agr yet.",
    );
  }
  return project;
}

function within(path: string, root: string): boolean {
  const child = relative(resolve(root), path);
  return child === "" || (child !== ".." && !child.startsWith(`..${sep}`));
}

export async function resolveTimeline(
  services: Services,
  parsed: ParsedArgs,
): Promise<{ project: Project; timeline: Timeline }> {
  const project = await currentProject(services, true);
  const timelinePrefix = optionString(parsed, "timeline");
  const timelines = await services.repository.listTimelines(project.id);
  const timeline = timelinePrefix
    ? uniquePrefix(timelines, timelinePrefix, (value) => value.id, "Timeline")
    : timelines[0];
  if (!timeline) {
    throw new AgentReplayError("timeline_not_found", "This project has no Timeline yet.");
  }
  return { project, timeline };
}

function uniquePrefix<T>(
  items: T[],
  prefix: string,
  key: (item: T) => string,
  label: string,
): T {
  const matches = items.filter((item) => {
    const id = key(item);
    return id.startsWith(prefix) || id.split("_").at(-1)?.startsWith(prefix);
  });
  if (matches.length !== 1) {
    throw new AgentReplayError(
      `${label.toLowerCase()}_prefix`,
      `${label} prefix ${prefix} matched ${matches.length} records.`,
    );
  }
  return matches[0]!;
}
