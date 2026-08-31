import { spawn } from "node:child_process";
import type { LaunchSpec } from "@agent-replay/core";

export class ProcessRuntime {
  async launch(spec: LaunchSpec): Promise<number> {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const [key, value] of Object.entries(spec.envPatch)) {
      if (value === null) delete env[key];
      else env[key] = value;
    }
    return new Promise((resolve, reject) => {
      const child = spawn(spec.executable, spec.args, {
        cwd: spec.cwd,
        env,
        stdio: "inherit",
        windowsHide: false,
      });
      const forward = (signal: NodeJS.Signals) => {
        if (!child.killed) child.kill(signal);
      };
      const onInterrupt = () => forward("SIGINT");
      const onTerminate = () => forward("SIGTERM");
      const onHangup = () => forward("SIGHUP");
      const cleanup = () => {
        process.off("SIGINT", onInterrupt);
        process.off("SIGTERM", onTerminate);
        if (process.platform !== "win32") process.off("SIGHUP", onHangup);
      };
      process.on("SIGINT", onInterrupt);
      process.on("SIGTERM", onTerminate);
      if (process.platform !== "win32") process.on("SIGHUP", onHangup);
      child.on("error", (error) => {
        cleanup();
        reject(error);
      });
      child.on("exit", (code, signal) => {
        cleanup();
        if (typeof code === "number") resolve(code);
        else resolve(signal ? 128 : 1);
      });
    });
  }
}
