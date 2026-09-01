import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  Box,
  Text,
  useApp,
  useInput,
  useWindowSize,
} from "ink";
import { shortId, type AgentProbe } from "@agent-replay/core";
import type {
  HomeModel,
  NativeConversationItem,
  TimelineDetailModel,
  MomentDetailModel,
  TuiApplication,
  LanguagePreference,
} from "./application.js";
import { effectiveLanguage, translator, type TranslationKey } from "./i18n.js";
import {
  clampIndex,
  filterConversations,
  moveIndex,
  relativeTime,
  truncate,
  visibleWindow,
} from "./view-model.js";

type Screen =
  | { kind: "home" }
  | { kind: "timeline"; timelineId: string }
  | { kind: "native"; session: NativeConversationItem }
  | {
      kind: "agents";
      action:
        | { kind: "new" }
        | { kind: "continue"; timelineId: string; momentId: string };
    }
  | { kind: "settings" }
  | { kind: "help"; returnTo: Exclude<Screen, { kind: "help" }> };

type InputMode =
  | { kind: "search"; value: string }
  | { kind: "rename"; value: string; timelineId: string }
  | {
      kind: "continuePrompt";
      value: string;
      timelineId: string;
      momentId: string;
      agentId: string;
    }
  | {
      kind: "continueArgs";
      value: string;
      timelineId: string;
      momentId: string;
      agentId: string;
      initialPrompt?: string;
    }
  | null;

interface AppProps {
  application: TuiApplication;
}

export function App({ application }: AppProps) {
  const { exit, suspendTerminal } = useApp();
  const { columns, rows } = useWindowSize();
  const [home, setHome] = useState<HomeModel | null>(null);
  const [screen, setScreen] = useState<Screen>({ kind: "home" });
  const [selected, setSelected] = useState(0);
  const [momentSelected, setMomentSelected] = useState(0);
  const [agentSelected, setAgentSelected] = useState(0);
  const [timeline, setTimeline] = useState<TimelineDetailModel | null>(null);
  const [momentDetail, setMomentDetail] = useState<MomentDetailModel | null>(null);
  const [inputMode, setInputMode] = useState<InputMode>(null);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(true);
  const [message, setMessage] = useState<{ kind: "info" | "error"; text: string } | null>(null);
  const [languagePreference, setLanguagePreference] = useState<LanguagePreference>("auto");
  const language = effectiveLanguage(languagePreference);
  const t = translator(language);
  const compact = columns < 100;
  const contentHeight = Math.max(8, rows - 7);

  const refreshHome = useCallback(async (focusTimelineId?: string, forceRefresh = false) => {
    setBusy(true);
    try {
      const model = await application.loadHome(forceRefresh);
      setHome(model);
      if (focusTimelineId) {
        const index = model.conversations.findIndex(
          (item) => item.kind === "managed" && item.timelineId === focusTimelineId,
        );
        if (index >= 0) setSelected(index + 1);
      }
    } catch (error) {
      setMessage({ kind: "error", text: errorText(error) });
    } finally {
      setBusy(false);
    }
  }, [application]);

  const openTimeline = useCallback(async (timelineId: string, focusMomentId?: string) => {
    try {
      const model = await application.loadTimeline(timelineId);
      setTimeline(model);
      const focus = focusMomentId ?? model.timeline.activeMomentId;
      const index = model.moments.findIndex((moment) => moment.id === focus);
      setMomentSelected(index >= 0 ? index : Math.max(0, model.moments.length - 1));
      setScreen({ kind: "timeline", timelineId });
    } catch (error) {
      setMessage({ kind: "error", text: errorText(error) });
    }
  }, [application]);

  useEffect(() => { void refreshHome(); }, [refreshHome]);

  useEffect(() => {
    void application.languagePreference().then(setLanguagePreference);
  }, [application]);

  useEffect(() => {
    if (!message || busy) return;
    const timeout = setTimeout(() => setMessage(null), 4_000);
    return () => clearTimeout(timeout);
  }, [busy, message]);

  useEffect(() => {
    if (screen.kind !== "timeline" || !timeline) return;
    const moment = timeline.moments[momentSelected];
    if (!moment) {
      setMomentDetail(null);
      return;
    }
    let active = true;
    setMomentDetail(null);
    void application.loadMoment(moment.id)
      .then((detail) => { if (active) setMomentDetail(detail); })
      .catch((error) => {
        if (active) setMessage({ kind: "error", text: errorText(error) });
      });
    return () => { active = false; };
  }, [application, momentSelected, screen, timeline]);

  const filtered = useMemo(
    () => filterConversations(home?.conversations ?? [], query),
    [home, query],
  );
  const homeEntries = useMemo(
    () => [{ kind: "new" as const }, ...filtered],
    [filtered],
  );

  const runAgent = useCallback(async (operation: () => Promise<{ timelineId: string; exitCode: number }>) => {
    setBusy(true);
    setMessage({ kind: "info", text: t("busy") });
    try {
      const holder: { outcome?: { timelineId: string; exitCode: number } } = {};
      await suspendTerminal(async () => {
        holder.outcome = await operation();
      });
      const outcome = holder.outcome;
      if (!outcome) throw new Error("Agent execution did not return a result.");
      await refreshHome(outcome.timelineId, true);
      await openTimeline(outcome.timelineId);
      setMessage({
        kind: outcome.exitCode === 0 ? "info" : "error",
        text: `${t("exited")} (${outcome.exitCode})`,
      });
    } catch (error) {
      setMessage({ kind: "error", text: `${t("failed")}: ${errorText(error)}` });
    } finally {
      setBusy(false);
    }
  }, [openTimeline, refreshHome, suspendTerminal, t]);

  useInput((input, key) => {
    if (key.ctrl && input === "c") {
      exit();
      return;
    }
    if (busy) return;
    if (inputMode) {
      if (key.escape) {
        if (inputMode.kind === "search") setQuery("");
        setInputMode(null);
        return;
      }
      if (key.return) {
        if (inputMode.kind === "search") {
          setQuery(inputMode.value);
          setSelected(0);
        } else if (inputMode.kind === "rename") {
          try {
            void application.renameTimeline(inputMode.timelineId, inputMode.value)
              .then(() => openTimeline(inputMode.timelineId))
              .then(() => setMessage({ kind: "info", text: t("renamed") }))
              .catch((error) => setMessage({ kind: "error", text: errorText(error) }));
          } catch (error) {
            setInputMode(null);
            setMessage({ kind: "error", text: errorText(error) });
          }
        } else if (inputMode.kind === "continuePrompt") {
          const { value, ...target } = inputMode;
          setInputMode({
            kind: "continueArgs",
            value: "",
            timelineId: target.timelineId,
            momentId: target.momentId,
            agentId: target.agentId,
            ...(value ? { initialPrompt: value } : {}),
          });
          return;
        } else {
          try {
            const agentArgs = parseAgentArgumentLine(inputMode.value);
            const { timelineId, momentId, agentId, initialPrompt } = inputMode;
            setInputMode(null);
            void runAgent(() => application.continueMoment(timelineId, momentId, agentId, {
              ...(initialPrompt ? { initialPrompt } : {}),
              ...(agentArgs.length > 0 ? { agentArgs } : {}),
            }));
          } catch (error) {
            setInputMode(null);
            setMessage({ kind: "error", text: errorText(error) });
          }
          return;
        }
        setInputMode(null);
        return;
      }
      if (key.backspace || key.delete) {
        setInputMode({ ...inputMode, value: Array.from(inputMode.value).slice(0, -1).join("") });
        return;
      }
      if (input && !key.ctrl && !key.meta) {
        const value = `${inputMode.value}${input}`;
        setInputMode({ ...inputMode, value });
        if (inputMode.kind === "search") {
          setQuery(value);
          setSelected(0);
        }
      }
      return;
    }

    if (screen.kind === "home") {
      if (input === "q") return exit();
      if (input === "n") {
        setAgentSelected(firstReadyAgent(home?.agents ?? []));
        setScreen({ kind: "agents", action: { kind: "new" } });
        return;
      }
      if (input === "/") {
        setInputMode({ kind: "search", value: query });
        return;
      }
      if (input === ",") {
        setSelected(languagePreference === "auto" ? 0 : languagePreference === "zh-CN" ? 1 : 2);
        setScreen({ kind: "settings" });
        return;
      }
      if (input === "?") return setScreen({ kind: "help", returnTo: screen });
      if (input === "r") return void refreshHome(undefined, true);
      if (key.upArrow || input === "k") return setSelected((value) => moveIndex(value, homeEntries.length, -1));
      if (key.downArrow || input === "j") return setSelected((value) => moveIndex(value, homeEntries.length, 1));
      if (key.return) {
        const entry = homeEntries[clampIndex(selected, homeEntries.length)];
        if (!entry || entry.kind === "new") {
          setAgentSelected(firstReadyAgent(home?.agents ?? []));
          setScreen({ kind: "agents", action: { kind: "new" } });
        } else if (entry.kind === "managed") {
          void openTimeline(entry.timelineId);
        } else {
          setScreen({ kind: "native", session: entry });
        }
      }
      return;
    }

    if (screen.kind === "timeline" && timeline) {
      if (key.escape || input === "q") return setScreen({ kind: "home" });
      if (input === "?") return setScreen({ kind: "help", returnTo: screen });
      if (key.upArrow || input === "k") return setMomentSelected((value) => moveIndex(value, timeline.moments.length, -1));
      if (key.downArrow || input === "j") return setMomentSelected((value) => moveIndex(value, timeline.moments.length, 1));
      const moment = timeline.moments[momentSelected];
      if (!moment) return;
      if (input === "e") {
        setInputMode({ kind: "rename", value: timeline.timeline.title ?? "", timelineId: timeline.timeline.id });
        return;
      }
      if (input === "s") {
        try {
          void application.switchMoment(timeline.timeline.id, moment.id)
            .then(() => openTimeline(timeline.timeline.id, moment.id))
            .then(() => setMessage({ kind: "info", text: t("switched") }))
            .catch((error) => setMessage({ kind: "error", text: errorText(error) }));
        } catch (error) {
          setMessage({ kind: "error", text: errorText(error) });
        }
        return;
      }
      if (input === "a") {
        setAgentSelected(agentIndex(home?.agents ?? [], moment.agentId));
        setScreen({
          kind: "agents",
          action: { kind: "continue", timelineId: timeline.timeline.id, momentId: moment.id },
        });
        return;
      }
      if (input === "p") {
        setInputMode({
          kind: "continuePrompt",
          value: "",
          timelineId: timeline.timeline.id,
          momentId: moment.id,
          agentId: moment.agentId,
        });
        return;
      }
      if (key.return) {
        void runAgent(() => application.continueMoment(timeline.timeline.id, moment.id, moment.agentId));
      }
      return;
    }

    if (screen.kind === "native") {
      if (key.escape || input === "q") return setScreen({ kind: "home" });
      if (input === "?") return setScreen({ kind: "help", returnTo: screen });
      if (key.return && screen.session.adoptable && home) {
        void runAgent(() => application.adoptSession(home.rootPath, screen.session));
      }
      return;
    }

    if (screen.kind === "agents") {
      const agents = home?.agents ?? [];
      if (key.escape || input === "q") {
        return screen.action.kind === "new"
          ? setScreen({ kind: "home" })
          : setScreen({ kind: "timeline", timelineId: screen.action.timelineId });
      }
      if (key.upArrow || input === "k") return setAgentSelected((value) => moveIndex(value, agents.length, -1));
      if (key.downArrow || input === "j") return setAgentSelected((value) => moveIndex(value, agents.length, 1));
      if (key.return) {
        const agent = agents[clampIndex(agentSelected, agents.length)];
        if (!agent?.ready || !home) return;
        if (screen.action.kind === "new") {
          void runAgent(() => application.launchNew(home.rootPath, agent.agentId));
        } else {
          const action = screen.action;
          void runAgent(() => application.continueMoment(
            action.timelineId,
            action.momentId,
            agent.agentId,
          ));
        }
      }
      return;
    }

    if (screen.kind === "settings") {
      const options: LanguagePreference[] = ["auto", "zh-CN", "en"];
      if (key.escape || input === "q") return setScreen({ kind: "home" });
      if (key.upArrow || input === "k") return setSelected((value) => moveIndex(value, options.length, -1));
      if (key.downArrow || input === "j") return setSelected((value) => moveIndex(value, options.length, 1));
      if (key.return) {
        const value = options[clampIndex(selected, options.length)] ?? "auto";
        void application.setLanguagePreference(value)
          .catch((error) => setMessage({ kind: "error", text: errorText(error) }));
        setLanguagePreference(value);
        setScreen({ kind: "home" });
      }
      return;
    }

    if (screen.kind === "help" && (key.escape || key.return || input === "q" || input === "?")) {
      setScreen(screen.returnTo);
    }
  }, { isActive: true });

  const body = busy && !home
    ? <Centered height={contentHeight}><Text color="cyan">{t("loading")}</Text></Centered>
    : screen.kind === "home"
      ? <HomeView model={home} entries={homeEntries} selected={selected} compact={compact} height={contentHeight} t={t} query={query} />
      : screen.kind === "timeline"
        ? <TimelineView model={timeline} detail={momentDetail} selected={momentSelected} compact={compact} height={contentHeight} t={t} />
        : screen.kind === "native"
          ? <NativeView session={screen.session} height={contentHeight} t={t} />
          : screen.kind === "agents"
            ? <AgentView agents={home?.agents ?? []} selected={agentSelected} height={contentHeight} t={t} />
            : screen.kind === "settings"
              ? <SettingsView selected={selected} height={contentHeight} t={t} />
              : <HelpView height={contentHeight} t={t} />;

  return (
    <Box flexDirection="column" width={columns} height={rows}>
      <Header rootPath={home?.rootPath ?? process.cwd()} columns={columns} />
      {body}
      <Box height={1} paddingX={1}>
        {inputMode
          ? <Text color="cyan">{inputLabel(inputMode.kind, t)}: {inputMode.value}█</Text>
          : message
            ? <Text color={message.kind === "error" ? "red" : "green"}>{truncate(message.text, columns - 2)}</Text>
            : <Text dimColor>{footerFor(screen, t)}</Text>}
      </Box>
    </Box>
  );
}

function Header({ rootPath, columns }: { rootPath: string; columns: number }) {
  const pathWidth = Math.max(10, columns - 22);
  return (
    <Box height={3} paddingX={1} alignItems="center" justifyContent="space-between" borderStyle="single" borderColor="gray">
      <Text bold color="cyan">Agent Replay</Text>
      <Text dimColor>{truncate(rootPath, pathWidth)}</Text>
    </Box>
  );
}

type T = (key: TranslationKey) => string;

export function HomeView({ model, entries, selected, compact, height, t, query }: {
  model: HomeModel | null;
  entries: Array<{ kind: "new" } | HomeModel["conversations"][number]>;
  selected: number;
  compact: boolean;
  height: number;
  t: T;
  query: string;
}) {
  const window = visibleWindow(entries.length, selected, Math.max(1, height - 4));
  const visible = entries.slice(window.start, window.end);
  let section: string | null = null;
  return (
    <Box flexDirection="column" height={height} paddingX={1}>
      {query ? <Text color="yellow">{t("search")}: {query}</Text> : null}
      {visible.map((entry, localIndex) => {
        const index = window.start + localIndex;
        const active = index === clampIndex(selected, entries.length);
        if (entry.kind === "new") {
          return <ListLine key="new" active={active} text={`＋ ${t("newConversation")}`} accent />;
        }
        const nextSection = entry.kind === "managed" ? t("managed") : t("native");
        const heading = section !== nextSection ? nextSection : null;
        section = nextSection;
        const title = entry.kind === "managed"
          ? entry.title
          : entry.title ?? entry.preview ?? shortId(entry.nativeSessionId);
        const metadata = entry.kind === "managed"
          ? `${entry.agentId ?? "-"}  ${entry.momentCount} ${t("moments")}  ${relativeTime(entry.lastActivity)}${entry.running ? `  ${t("running")}` : ""}${entry.failedCaptureCount > 0 ? `  !${entry.failedCaptureCount}` : ""}`
          : `${entry.agentId}  ${t("unmanaged")}  ${relativeTime(entry.updatedAt)}`;
        return (
          <Box key={`${entry.kind}-${entry.kind === "managed" ? entry.timelineId : entry.nativeSessionId}`} flexDirection="column">
            {heading ? <Box marginTop={1}><Text bold dimColor>{heading}</Text></Box> : null}
            <ListLine
              active={active}
              text={compact ? `${title}  ${metadata}` : title}
              {...(!compact ? { metadata } : {})}
            />
          </Box>
        );
      })}
      {entries.length === 1 ? <Text dimColor>{t("noConversations")}</Text> : null}
      {model?.diagnostics.length
        ? <Box marginTop={1}><Text color="yellow">{t("diagnostics")}: {model.diagnostics[0]}</Text></Box>
        : null}
    </Box>
  );
}

export function TimelineView({ model, detail, selected, compact, height, t }: {
  model: TimelineDetailModel | null;
  detail: MomentDetailModel | null;
  selected: number;
  compact: boolean;
  height: number;
  t: T;
}) {
  if (!model) return <Centered height={height}><Text>{t("loading")}</Text></Centered>;
  const window = visibleWindow(model.moments.length, selected, Math.max(1, height - 3));
  const selectedMoment = model.moments[clampIndex(selected, model.moments.length)];
  const list = (
    <Box flexDirection="column" width={compact ? "100%" : "46%"} paddingRight={1}>
      <Text bold>{model.timeline.title ?? shortId(model.timeline.id)}</Text>
      {model.moments.slice(window.start, window.end).map((moment, localIndex) => (
        <ListLine
          key={moment.id}
          active={window.start + localIndex === selected}
          text={`${moment.treePrefix}${shortId(moment.id)}  ${moment.trigger}`}
          metadata={`${moment.agentId}${moment.active ? `  ${t("active")}` : ""}`}
        />
      ))}
    </Box>
  );
  if (compact) {
    return (
      <Box flexDirection="column" height={height} paddingX={1}>
        {list}
        <CompactMomentDetail
          detail={detail}
          t={t}
          action={selectedMoment?.active ? t("continue") : t("restart")}
        />
      </Box>
    );
  }
  return (
    <Box height={height} paddingX={1}>
      {list}
      <Box flexDirection="column" width="54%" borderStyle="single" borderColor="gray" paddingX={1}>
        <MomentDetail
          detail={detail}
          t={t}
          action={selectedMoment?.active ? t("continue") : t("restart")}
        />
      </Box>
    </Box>
  );
}

function MomentDetail({ detail, t, action }: { detail: MomentDetailModel | null; t: T; action?: string }) {
  if (!detail) return <Text dimColor>{t("loading")}</Text>;
  return (
    <>
      <Text bold>{t("detail")} · {shortId(detail.momentId)}</Text>
      {action ? <Text bold color="green">Enter · {action}</Text> : null}
      <Text>{t("recovery")}: <Text color={fidelityColor(detail.recovery?.fidelity)}>{detail.recovery?.fidelity ?? "unavailable"}</Text></Text>
      <Text>{t("files")}: {detail.fileCount}  {t("changedFiles")}: {detail.changedFiles.length}</Text>
      {detail.changedFiles.slice(0, 4).map((path) => <Text key={path} dimColor>  {path}</Text>)}
      <Box marginTop={1}><Text bold>{t("recentMessages")}</Text></Box>
      {detail.messages.length === 0
        ? <Text dimColor>{t("noMessages")}</Text>
        : detail.messages.map((message, index) => (
            <Text key={`${message.role}-${index}`} wrap="truncate-end">
              <Text color={message.role === "user" ? "cyan" : "green"}>{message.role === "user" ? t("user") : t("assistant")}:</Text> {message.text}
            </Text>
          ))}
    </>
  );
}

function CompactMomentDetail({ detail, t, action }: {
  detail: MomentDetailModel | null;
  t: T;
  action?: string;
}) {
  if (!detail) return null;
  return (
    <Box marginTop={1} flexDirection="column">
      {action ? <Text bold color="green">Enter · {action}</Text> : null}
      <Text>{t("recovery")}: <Text color={fidelityColor(detail.recovery?.fidelity)}>{detail.recovery?.fidelity ?? "unavailable"}</Text> · {t("changedFiles")}: {detail.changedFiles.length}</Text>
      <Text dimColor wrap="truncate-end">{detail.messages.at(-1)?.text ?? t("noMessages")}</Text>
    </Box>
  );
}

function NativeView({ session, height, t }: { session: NativeConversationItem; height: number; t: T }) {
  return (
    <Box flexDirection="column" height={height} paddingX={2} paddingTop={1}>
      <Text bold color="cyan">{session.title ?? session.preview ?? shortId(session.nativeSessionId)}</Text>
      <Text>{t("nativeSummary")}: {session.preview ?? "-"}</Text>
      <Text>{t("cwd")}: {session.cwd}</Text>
      <Text>{t("updated")}: {new Date(session.updatedAt).toLocaleString()}</Text>
      <Box marginTop={1}>
        <Text color={session.adoptable ? "green" : "yellow"} bold>
          {session.adoptable ? `Enter · ${t("adopt")}` : session.unavailableReason ?? t("unavailable")}
        </Text>
      </Box>
      <Text dimColor>{t("sourceUntouched")}</Text>
    </Box>
  );
}

function AgentView({ agents, selected, height, t }: {
  agents: AgentProbe[];
  selected: number;
  height: number;
  t: T;
}) {
  return (
    <Box flexDirection="column" height={height} paddingX={2} paddingTop={1}>
      <Text bold>{t("selectAgent")}</Text>
      <Box marginTop={1} flexDirection="column">
        {agents.map((agent, index) => (
          <ListLine
            key={agent.agentId}
            active={index === selected}
            text={agent.displayName}
            metadata={`${agent.version ?? "unknown"}  ${agent.ready ? t("ready") : t("unavailable")}`}
            disabled={!agent.ready}
          />
        ))}
      </Box>
      {agents[selected] && !agents[selected]!.ready
        ? <Text color="yellow">{agents[selected]!.diagnostics.at(-1)?.message}</Text>
        : null}
    </Box>
  );
}

function SettingsView({ selected, height, t }: { selected: number; height: number; t: T }) {
  const options = [t("automatic"), t("chinese"), t("english")];
  return (
    <Box flexDirection="column" height={height} paddingX={2} paddingTop={1}>
      <Text bold>{t("settings")}</Text>
      <Box marginTop={1} flexDirection="column">
        {options.map((option, index) => <ListLine key={option} active={index === selected} text={option} />)}
      </Box>
    </Box>
  );
}

function HelpView({ height, t }: { height: number; t: T }) {
  return (
    <Box flexDirection="column" height={height} paddingX={2} paddingTop={1}>
      <Text bold>{t("helpTitle")}</Text>
      <Box marginTop={1} flexDirection="column">
        <Text>{t("helpHome")}</Text>
        <Text>{t("helpTimeline")}</Text>
        <Text>{t("helpNative")}</Text>
      </Box>
      <Box marginTop={1}><Text dimColor>{t("pressEsc")}</Text></Box>
    </Box>
  );
}

function ListLine({ active, text, metadata, accent = false, disabled = false }: {
  active: boolean;
  text: string;
  metadata?: string;
  accent?: boolean;
  disabled?: boolean;
}) {
  const color = disabled ? "gray" as const : accent ? "cyan" as const : null;
  return (
    <Box height={1} justifyContent="space-between">
      <Text
        inverse={active}
        bold={active || accent}
        {...(color ? { color } : {})}
        wrap="truncate-end"
      >{active ? "› " : "  "}{text}</Text>
      {metadata
        ? <Text inverse={active} dimColor={!active} {...(disabled ? { color: "gray" as const } : {})}> {metadata}</Text>
        : null}
    </Box>
  );
}

function Centered({ height, children }: { height: number; children: React.ReactNode }) {
  return <Box height={height} alignItems="center" justifyContent="center">{children}</Box>;
}

function firstReadyAgent(agents: AgentProbe[]): number {
  const index = agents.findIndex((agent) => agent.ready);
  return index >= 0 ? index : 0;
}

function agentIndex(agents: AgentProbe[], id: string): number {
  const index = agents.findIndex((agent) => agent.agentId === id);
  return index >= 0 ? index : firstReadyAgent(agents);
}

function footerFor(screen: Screen, t: T): string {
  if (screen.kind === "home") return t("helpHome");
  if (screen.kind === "timeline") return t("helpTimeline");
  if (screen.kind === "native") return t("helpNative");
  return t("pressEsc");
}

function inputLabel(kind: NonNullable<InputMode>["kind"], t: T): string {
  if (kind === "search") return t("filterPrompt");
  if (kind === "rename") return t("titlePrompt");
  if (kind === "continuePrompt") return t("continuePrompt");
  return t("agentArgsPrompt");
}

export function parseAgentArgumentLine(line: string): string[] {
  const args: string[] = [];
  let value = "";
  let quote: "'" | '"' | null = null;
  let started = false;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index]!;
    if (!quote && /\s/.test(character)) {
      if (started) {
        args.push(value);
        value = "";
        started = false;
      }
      continue;
    }
    if (character === "'" || character === '"') {
      if (!quote) {
        quote = character;
        started = true;
        continue;
      }
      if (quote === character) {
        quote = null;
        continue;
      }
    }
    if (character === "\\" && quote !== "'") {
      const next = line[index + 1];
      if (next && (/\s/.test(next) || next === "\\" || next === "'" || next === '"')) {
        value += next;
        started = true;
        index += 1;
        continue;
      }
    }
    value += character;
    started = true;
  }
  if (quote) throw new Error("Unclosed quote in agent arguments.");
  if (started) args.push(value);
  return args;
}

function fidelityColor(value: string | undefined): "green" | "yellow" | "red" {
  return value === "native" ? "green" : value === "rehydrated" ? "yellow" : "red";
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
