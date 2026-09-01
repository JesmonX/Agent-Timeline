import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToString } from "ink";
import { HomeView, parseAgentArgumentLine } from "../packages/cli/dist/tui/app.js";
import { effectiveLanguage, translator } from "../packages/cli/dist/tui/i18n.js";
import {
  filterConversations,
  relativeTime,
  visibleWindow,
} from "../packages/cli/dist/tui/view-model.js";

const model = {
  rootPath: "/project",
  projectId: "prj_test",
  agents: [],
  diagnostics: [],
  conversations: [
    {
      kind: "managed",
      timelineId: "tl_one",
      title: "Authentication refactor",
      agentId: "codex",
      lastActivity: 120_000,
      momentCount: 7,
      running: false,
      failedCaptureCount: 0,
    },
    {
      kind: "native",
      ref: "native.jsonl",
      nativeSessionId: "native-one",
      agentId: "pi",
      title: "Parser cleanup",
      preview: "Clean up parser state",
      cwd: "/project",
      updatedAt: 60_000,
      adoptable: true,
    },
  ],
};

test("TUI helpers filter conversations, localize, and keep the selection visible", () => {
  assert.deepEqual(filterConversations(model.conversations, "parser").map((item) => item.kind), ["native"]);
  assert.deepEqual(visibleWindow(20, 18, 5), { start: 15, end: 20 });
  assert.equal(relativeTime(0, 3_600_000), "1h");
  assert.equal(effectiveLanguage("auto", { LANG: "zh_CN.UTF-8" }), "zh-CN");
  assert.equal(effectiveLanguage("auto", { LANG: "en_US.UTF-8" }), "en");
});

test("TUI parses passthrough arguments without invoking a shell", () => {
  assert.deepEqual(
    parseAgentArgumentLine('--model "large model" --flag C:\\work\\tree empty=""'),
    ["--model", "large model", "--flag", "C:\\work\\tree", "empty="],
  );
  assert.throws(() => parseAgentArgumentLine('--model "unterminated'), /Unclosed quote/);
});

test("home screen renders managed and discoverable native conversations at wide and narrow widths", () => {
  const t = translator("en");
  const entries = [{ kind: "new" }, ...model.conversations];
  const wide = renderToString(React.createElement(HomeView, {
    model,
    entries,
    selected: 1,
    compact: false,
    height: 20,
    t,
    query: "",
  }), { columns: 120 });
  assert.match(wide, /New conversation/);
  assert.match(wide, /Authentication refactor/);
  assert.match(wide, /Native conversations/);
  assert.match(wide, /Parser cleanup/);

  const narrow = renderToString(React.createElement(HomeView, {
    model,
    entries,
    selected: 2,
    compact: true,
    height: 12,
    t,
    query: "parser",
  }), { columns: 60 });
  assert.match(narrow, /Search: parser/);
  assert.match(narrow, /unmanaged/);
});
