#!/usr/bin/env node
/**
 * Pristine Sol — MCP server, hosted streamable-HTTP entry.
 *
 * The same tools as src/server.js (stdio), served over the MCP streamable
 * HTTP transport so an agent connects to a URL instead of running anything:
 *
 *   POST/GET/DELETE /mcp   (this service, behind https://sol-api.pristine.cash/mcp)
 *   GET  /health           (unauthenticated liveness)
 *
 * Auth mirrors the REST API: every /mcp request must present the PUBLIC read
 * key as the `x-api-key` header or `Authorization: Bearer <key>`. The key is
 * public and read-only by design (it is printed on the terms page). This
 * server holds NO keys and never signs: action tools return unsigned
 * transaction payloads for the caller's wallet, exactly like the stdio
 * server with demo mode off. DEMO_EXECUTE is never set for the hosted
 * deployment, so execute:true returns the demo-off explanation.
 *
 * Config (env):
 *   MCP_PORT            default 4023
 *   MCP_HOST            default 127.0.0.1 (Caddy terminates TLS in front)
 *   PUBLIC_READ_API_KEY required — the hosted server refuses to start without it
 *   RPC_URL / PROGRAM_ID   as in src/server.js
 */

import { createServer as createHttpServer } from "node:http";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { createServer } from "./server.js";

const PORT = parseInt(process.env.MCP_PORT || "4023", 10);
const HOST = process.env.MCP_HOST || "127.0.0.1";
const READ_KEY = process.env.PUBLIC_READ_API_KEY || "";
const SERVICE = "pristine-sol-mcp";
const RATE_LIMIT_PER_MINUTE = 120;

if (!READ_KEY) {
  console.error(`${SERVICE}: PUBLIC_READ_API_KEY is not set — refusing to start (the hosted MCP is key-gated).`);
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Auth + rate limiting (same model as the REST API's public read gate)
// ---------------------------------------------------------------------------

function hashValue(v) {
  return createHash("sha256").update(String(v)).digest();
}

function presentedKey(req) {
  const header = req.headers["x-api-key"];
  if (typeof header === "string" && header) return header;
  const auth = req.headers["authorization"];
  if (typeof auth === "string" && /^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, "").trim();
  return null;
}

function keyOk(req) {
  const presented = presentedKey(req);
  if (!presented) return false;
  return timingSafeEqual(hashValue(presented), hashValue(READ_KEY));
}

const ipBuckets = new Map(); // ip -> { windowStart, count }
function rateLimited(ip) {
  const now = Date.now();
  let bucket = ipBuckets.get(ip);
  if (!bucket || now - bucket.windowStart >= 60_000) {
    bucket = { windowStart: now, count: 0 };
    ipBuckets.set(ip, bucket);
  }
  bucket.count += 1;
  return bucket.count > RATE_LIMIT_PER_MINUTE;
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { "content-type": "application/json" });
  res.end(body);
}

function rpcError(res, status, code, message) {
  sendJson(res, status, { jsonrpc: "2.0", error: { code, message }, id: null });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 1_000_000) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) return resolve(undefined);
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("request body is not valid JSON"));
      }
    });
    req.on("error", reject);
  });
}

// ---------------------------------------------------------------------------
// Sessions: one SDK Server + transport per MCP session (stateful mode)
// ---------------------------------------------------------------------------

const sessions = new Map(); // sessionId -> transport

const httpServer = createHttpServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", "http://localhost");

    if (url.pathname === "/health" && req.method === "GET") {
      return sendJson(res, 200, { ok: true, service: SERVICE, sessions: sessions.size });
    }
    if (url.pathname !== "/mcp") {
      return sendJson(res, 404, { error: "not found" });
    }
    if (!keyOk(req)) {
      return sendJson(res, 401, {
        error: "missing or invalid public read API key: send it as the x-api-key header or as Authorization: Bearer <key>",
      });
    }
    const ip = req.headers["x-forwarded-for"]?.split(",")[0]?.trim() || req.socket.remoteAddress || "unknown";
    if (rateLimited(ip)) {
      return sendJson(res, 429, { error: "rate limit exceeded for public read API; retry later" });
    }

    const sessionId = req.headers["mcp-session-id"];
    let transport = typeof sessionId === "string" ? sessions.get(sessionId) : undefined;

    if (req.method === "POST") {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return rpcError(res, 400, -32700, `Parse error: ${err.message}`);
      }
      if (!transport) {
        if (!isInitializeRequest(body)) {
          return rpcError(res, 400, -32000, "No valid session: send an initialize request first (no Mcp-Session-Id header).");
        }
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (sid) => {
            sessions.set(sid, transport);
          },
        });
        transport.onclose = () => {
          if (transport.sessionId) sessions.delete(transport.sessionId);
        };
        await createServer().connect(transport);
      }
      await transport.handleRequest(req, res, body);
      return;
    }

    if (req.method === "GET" || req.method === "DELETE") {
      if (!transport) {
        return rpcError(res, 400, -32000, "No valid session: unknown or missing Mcp-Session-Id header.");
      }
      await transport.handleRequest(req, res);
      return;
    }

    return sendJson(res, 405, { error: "method not allowed" });
  } catch (err) {
    console.error(`${SERVICE}: request failed — ${err && err.message ? err.message : err}`);
    if (!res.headersSent) {
      rpcError(res, 500, -32603, "Internal error");
    } else if (!res.writableEnded) {
      res.end();
    }
  }
});

httpServer.listen(PORT, HOST, () => {
  console.error(`${SERVICE} hosted MCP listening on http://${HOST}:${PORT}/mcp (streamable HTTP, read-key gated)`);
});
