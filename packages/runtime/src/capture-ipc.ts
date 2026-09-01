import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import type { Moment } from "@agent-replay/core";
import { AgentReplayError } from "@agent-replay/core";
import type { StateLayout } from "@agent-replay/storage";

const MAX_REQUEST_BYTES = 16 * 1024 * 1024;

export interface CaptureIpcServer {
  endpoint: string;
  token: string;
  close(): Promise<void>;
}

export async function startCaptureIpcServer(
  layout: StateLayout,
  executionId: string,
  adapterId: string,
  capture: (payload: unknown) => Promise<Moment>,
): Promise<CaptureIpcServer> {
  const token = randomBytes(32).toString("hex");
  const server = createServer((socket) => handleSocket(socket, token, executionId, adapterId, capture));
  const endpoint = await listen(server);
  return {
    endpoint,
    token,
    close: async () => {
      await closeServer(server);
    },
  };
}

function handleSocket(
  socket: Socket,
  token: string,
  executionId: string,
  adapterId: string,
  capture: (payload: unknown) => Promise<Moment>,
): void {
  let bytes = 0;
  let input = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    bytes += Buffer.byteLength(chunk);
    if (bytes > MAX_REQUEST_BYTES) {
      writeError(socket, new AgentReplayError("capture_request_too_large", "Capture request exceeded 16 MiB."));
      socket.destroy();
      return;
    }
    input += chunk;
    const newline = input.indexOf("\n");
    if (newline < 0) return;
    socket.pause();
    void processRequest(input.slice(0, newline), token, executionId, adapterId, capture)
      .then((moment) => socket.end(`${JSON.stringify({ ok: true, momentId: moment.id })}\n`))
      .catch((error) => {
        writeError(socket, error);
        socket.end();
      });
  });
  socket.on("error", () => undefined);
}

async function processRequest(
  input: string,
  token: string,
  executionId: string,
  adapterId: string,
  capture: (payload: unknown) => Promise<Moment>,
): Promise<Moment> {
  const value = JSON.parse(input) as Record<string, unknown>;
  if (typeof value.token !== "string" || !sameToken(value.token, token)) {
    throw new AgentReplayError("capture_unauthorized", "Capture IPC token is invalid.");
  }
  if (value.executionId !== executionId || value.adapterId !== adapterId) {
    throw new AgentReplayError("capture_target_mismatch", "Capture IPC request targets another execution.");
  }
  return capture(value.payload);
}

function sameToken(actual: string, expected: string): boolean {
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function writeError(socket: Socket, error: unknown): void {
  const value = error as Error & { code?: string };
  socket.write(`${JSON.stringify({
    ok: false,
    code: value.code ?? "capture_failed",
    message: value.message ?? String(error),
  })}\n`);
}

function listen(server: Server): Promise<string> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () => {
      server.off("error", reject);
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Capture IPC did not receive a TCP address."));
        return;
      }
      resolve(`tcp://127.0.0.1:${address.port}`);
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}
