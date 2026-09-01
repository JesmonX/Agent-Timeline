import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: Uint8Array | string;
  allowFailure?: boolean;
  timeoutMs?: number;
  maxOutputBytes?: number;
}

export interface RunResult {
  stdout: Buffer;
  stderr: Buffer;
  exitCode: number;
}

export async function runProcess(
  executable: string,
  args: readonly string[],
  options: RunOptions = {},
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let outputBytes = 0;
    let settled = false;
    let failure: Error | null = null;
    const maximum = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    const collect = (target: Buffer[], chunk: Buffer) => {
      outputBytes += chunk.byteLength;
      if (outputBytes > maximum && failure === null) {
        failure = new Error(`${executable} exceeded the ${maximum} byte output limit`);
        child.kill("SIGKILL");
        return;
      }
      target.push(chunk);
    };
    child.stdout.on("data", (chunk: Buffer) => collect(stdout, chunk));
    child.stderr.on("data", (chunk: Buffer) => collect(stderr, chunk));
    child.on("error", (error) => {
      failure = error;
    });
    const timeout = options.timeoutMs
      ? setTimeout(() => {
          failure = new Error(`${executable} ${args.join(" ")} timed out after ${options.timeoutMs}ms`);
          child.kill("SIGKILL");
        }, options.timeoutMs)
      : null;
    timeout?.unref();
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      if (failure) {
        reject(failure);
        return;
      }
      const result = {
        stdout: Buffer.concat(stdout),
        stderr: Buffer.concat(stderr),
        exitCode: code ?? 1,
      };
      if (result.exitCode !== 0 && !options.allowFailure) {
        const detail = result.stderr.toString("utf8").trim();
        reject(
          new Error(
            `${executable} ${args.join(" ")} exited with ${result.exitCode}${detail ? `: ${detail}` : ""}`,
          ),
        );
        return;
      }
      resolve(result);
    });
    if (options.input !== undefined) child.stdin.end(options.input);
    else child.stdin.end();
  });
}

export interface ProcessSpec {
  executable: string;
  args: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

/** Pipes stdout directly between two processes so large Git packs never enter Node memory. */
export async function pipeProcesses(
  source: ProcessSpec,
  destination: ProcessSpec,
  input: Uint8Array | string,
  timeoutMs = 120_000,
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const producer = spawn(source.executable, [...source.args], {
      cwd: source.cwd,
      env: source.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const consumer = spawn(destination.executable, [...destination.args], {
      cwd: destination.cwd,
      env: destination.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const producerStderr: Buffer[] = [];
    const consumerStdout: Buffer[] = [];
    const consumerStderr: Buffer[] = [];
    let producerCode: number | null = null;
    let consumerCode: number | null = null;
    let settled = false;

    producer.stdout.pipe(consumer.stdin);
    producer.stderr.on("data", (chunk: Buffer) => producerStderr.push(chunk));
    consumer.stdout.on("data", (chunk: Buffer) => consumerStdout.push(chunk));
    consumer.stderr.on("data", (chunk: Buffer) => consumerStderr.push(chunk));

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      producer.kill("SIGKILL");
      consumer.kill("SIGKILL");
      reject(error);
    };
    producer.on("error", fail);
    consumer.on("error", fail);
    const finish = () => {
      if (settled || producerCode === null || consumerCode === null) return;
      settled = true;
      clearTimeout(timeout);
      const stderr = Buffer.concat([...producerStderr, ...consumerStderr]);
      const exitCode = producerCode !== 0 ? producerCode : consumerCode;
      if (exitCode !== 0) {
        reject(
          new Error(
            `${source.executable} | ${destination.executable} exited with ${exitCode}: ${stderr
              .toString("utf8")
              .trim()}`,
          ),
        );
        return;
      }
      resolve({ stdout: Buffer.concat(consumerStdout), stderr, exitCode });
    };
    producer.on("close", (code) => {
      producerCode = code ?? 1;
      finish();
    });
    consumer.on("close", (code) => {
      consumerCode = code ?? 1;
      finish();
    });
    const timeout = setTimeout(
      () => fail(new Error(`Process pipeline timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
    timeout.unref();
    producer.stdin.end(input);
  });
}

export function splitNull(buffer: Buffer): string[] {
  return buffer
    .toString("utf8")
    .split("\0")
    .filter((value) => value.length > 0);
}

export async function readProcessRecords(
  executable: string,
  args: readonly string[],
  delimiter: "\0" | "\n",
  options: RunOptions = {},
): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const decoder = new StringDecoder("utf8");
    const records: string[] = [];
    const stderr: Buffer[] = [];
    let pending = "";
    let stderrBytes = 0;
    let failure: Error | null = null;
    let settled = false;
    const maximum = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    child.stdout.on("data", (chunk: Buffer) => {
      pending += decoder.write(chunk);
      let index = pending.indexOf(delimiter);
      while (index >= 0) {
        const record = pending.slice(0, index);
        if (record) records.push(record);
        pending = pending.slice(index + 1);
        index = pending.indexOf(delimiter);
      }
      if (Buffer.byteLength(pending) > maximum && !failure) {
        failure = new Error(`${executable} emitted a record larger than ${maximum} bytes`);
        child.kill("SIGKILL");
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes <= maximum) stderr.push(chunk);
      else if (!failure) {
        failure = new Error(`${executable} exceeded the ${maximum} byte stderr limit`);
        child.kill("SIGKILL");
      }
    });
    child.on("error", (error) => { failure = error; });
    const timeout = options.timeoutMs
      ? setTimeout(() => {
          failure = new Error(`${executable} ${args.join(" ")} timed out after ${options.timeoutMs}ms`);
          child.kill("SIGKILL");
        }, options.timeoutMs)
      : null;
    timeout?.unref();
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      pending += decoder.end();
      if (pending) records.push(pending);
      if (failure) {
        reject(failure);
        return;
      }
      const exitCode = code ?? 1;
      if (exitCode !== 0 && !options.allowFailure) {
        const detail = Buffer.concat(stderr).toString("utf8").trim();
        reject(new Error(`${executable} ${args.join(" ")} exited with ${exitCode}${detail ? `: ${detail}` : ""}`));
        return;
      }
      resolve(records);
    });
    if (options.input !== undefined) child.stdin.end(options.input);
    else child.stdin.end();
  });
}
