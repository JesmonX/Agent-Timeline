#!/usr/bin/env node

import { fileURLToPath } from "node:url";

const defaultWarningListeners = process.listeners("warning");
process.removeAllListeners("warning");
process.on("warning", (warning) => {
  const isSqliteExperimentalWarning =
    warning.name === "ExperimentalWarning"
    && warning.message.includes("SQLite is an experimental feature");
  if (isSqliteExperimentalWarning) return;
  for (const listener of defaultWarningListeners) {
    listener.call(process, warning);
  }
});

process.argv[1] = fileURLToPath(import.meta.url);
await import("./dist/agr.js");
