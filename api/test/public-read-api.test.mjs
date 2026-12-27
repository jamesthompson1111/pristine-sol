// Public read API gate tests: spawn src/server.js on a test port and hit it
// with global fetch. /protocol reads live devnet RPC, which is acceptable.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PUBLIC_KEY = "pristine_read_af3eb081d8ae584f203155bd24a291bda18b9360b63d62b4";
const DEMO_BORROWER = "7qxUnnRn54LuaJVRBgwJ818KB1dTeFGj2dM4zBYr9nnX";
const apiDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

function startServer(port, extraEnv = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pristine-sol-api-test-"));
  const child = spawn(process.execPath, ["src/server.js"], {
    cwd: apiDir,
    env: {
      ...process.env,
      PORT: String(port),
      PROFILES_FILE: path.join(tmp, "profiles.json"),
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr.on("data", (d) => process.stderr.write(d));
  return child;
}

async function waitForHealth(port, child) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`server exited early with code ${child.exitCode}`);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`server on port ${port} did not become healthy`);
}

let server;
const PORT = 4123;
const base = `http://127.0.0.1:${PORT}`;

before(async () => {
  server = startServer(PORT);
  await waitForHealth(PORT, server);
});

after(() => {
  if (server) server.kill();
});

test("x-api-key succeeds on /protocol", async () => {
  const res = await fetch(`${base}/protocol`, { headers: { "x-api-key": PUBLIC_KEY } });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(body && typeof body === "object");
});

test("Authorization: Bearer <key> succeeds on /protocol", async () => {
  const res = await fetch(`${base}/protocol`, { headers: { authorization: `Bearer ${PUBLIC_KEY}` } });
  assert.equal(res.status, 200);
});

test("no key returns 401 on /protocol", async () => {
  const res = await fetch(`${base}/protocol`);
  assert.equal(res.status, 401);
  const body = await res.json();
  assert.ok(body.error);
});

test("wrong key returns 401 on /protocol", async () => {
  const res = await fetch(`${base}/protocol`, { headers: { "x-api-key": "pristine_read_wrong" } });
  assert.equal(res.status, 401);
  const body = await res.json();
  assert.ok(body.error);
});

test("public key cannot POST profile instagram link (403)", async () => {
  const res = await fetch(`${base}/profile/${DEMO_BORROWER}/instagram/link`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": PUBLIC_KEY },
    body: JSON.stringify({ handle: "somehandle", signature: "AAAA" }),
  });
  assert.equal(res.status, 403);
  const body = await res.json();
  assert.ok(body.error);
});

test("public key cannot DELETE profile instagram (403)", async () => {
  const res = await fetch(`${base}/profile/${DEMO_BORROWER}/instagram`, {
    method: "DELETE",
    headers: { "content-type": "application/json", authorization: `Bearer ${PUBLIC_KEY}` },
    body: JSON.stringify({ signature: "AAAA" }),
  });
  assert.equal(res.status, 403);
  const body = await res.json();
  assert.ok(body.error);
});

test("rate limiter trips on a fresh server with a low key limit", async () => {
  const port = 4124;
  const limited = startServer(port, { PUBLIC_READ_KEY_RATE_LIMIT_PER_MINUTE: "3" });
  try {
    await waitForHealth(port, limited);
    const statuses = [];
    let retryAfter = null;
    for (let i = 0; i < 5; i++) {
      const res = await fetch(`http://127.0.0.1:${port}/fees`, { headers: { "x-api-key": PUBLIC_KEY } });
      statuses.push(res.status);
      if (res.status === 429) retryAfter = res.headers.get("retry-after");
      await res.arrayBuffer().catch(() => {});
    }
    assert.ok(statuses.includes(429), `expected a 429, got ${statuses.join(",")}`);
    assert.equal(statuses[statuses.length - 1], 429);
    assert.ok(retryAfter, "429 must carry a Retry-After header");
  } finally {
    limited.kill();
  }
});
