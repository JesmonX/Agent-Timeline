import assert from "node:assert/strict";
import test from "node:test";
import { withServicesLifetime } from "../packages/cli/dist/services.js";

test("service lifetime waits for asynchronous commands before closing the repository", async () => {
  let closed = false;
  const services = {
    repository: {
      async close() { closed = true; },
    },
  };

  const result = await withServicesLifetime(services, async () => {
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(closed, false);
    return "complete";
  });

  assert.equal(result, "complete");
  assert.equal(closed, true);
});

test("service lifetime also closes the repository when a command fails", async () => {
  let closed = false;
  const services = {
    repository: {
      async close() { closed = true; },
    },
  };

  await assert.rejects(
    withServicesLifetime(services, async () => {
      await new Promise((resolve) => setImmediate(resolve));
      throw new Error("command failed");
    }),
    /command failed/,
  );
  assert.equal(closed, true);
});
