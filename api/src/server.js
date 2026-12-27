// Pristine Sol REST API — HTTP layer.
//
// Thin JSON wrapper over ./chain.js. The API reads live Solana devnet state
// and builds UNSIGNED transactions; it never custodies keys.
//
// Demo execution (OFF by default): only when DEMO_EXECUTE=1 AND
// DEMO_SIGNER_KEY_FILE points to a Solana keypair JSON file (devnet only)
// may a POST body include "execute": true to sign + send with that keypair.
// The key is read once at startup and never logged or returned.

import http from "node:http";
import fs from "node:fs";
import { Keypair, Transaction } from "@solana/web3.js";
import { createClient } from "./chain.js";

const PORT = Number(process.env.PORT || 4021);
const client = createClient({});

// ---- demo execution setup ---------------------------------------------------
let demoKeypair = null;
if (process.env.DEMO_EXECUTE === "1" && process.env.DEMO_SIGNER_KEY_FILE) {
  try {
    const secret = JSON.parse(fs.readFileSync(process.env.DEMO_SIGNER_KEY_FILE, "utf8"));
    demoKeypair = Keypair.fromSecretKey(Uint8Array.from(secret));
    console.log(`demo execution ENABLED for signer ${demoKeypair.publicKey.toBase58()} (key loaded from file, never logged)`);
  } catch (err) {
    console.error(`demo execution requested but signer key could not be loaded: ${err.message}`);
    process.exit(1);
  }
}

async function maybeExecute(payload, body) {
  if (!body || body.execute !== true) return payload;
  if (!demoKeypair) {
    const err = new Error("demo execution is disabled; this API returns unsigned transactions for a wallet to sign");
    err.status = 403;
    throw err;
  }
  const tx = Transaction.from(Buffer.from(payload.transaction, "base64"));
  // The demo keypair signs wherever it is a required signer (it must be the
  // acting wallet — borrower, lender, or holder — for the call to succeed).
  tx.partialSign(demoKeypair);
  const signature = await client.connection.sendRawTransaction(tx.serialize());
  const { blockhash, lastValidBlockHeight } = await client.connection.getLatestBlockhash();
  const conf = await client.connection.confirmTransaction(
    { signature, blockhash, lastValidBlockHeight },
    "confirmed"
  );
  if (conf.value.err) {
    throw new Error(`demo execution failed on-chain: ${JSON.stringify(conf.value.err)} (signature ${signature})`);
  }
  return { ...payload, executed: true, signature, status: "confirmed" };
}

// ---- helpers ------------------------------------------------------------------

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj, null, 2);
  res.writeHead(status, { "content-type": "application/json" });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error("request body is not valid JSON")); }
    });
    req.on("error", reject);
  });
}

function requireFields(body, fields) {
  for (const f of fields) {
    if (body[f] === undefined || body[f] === null || body[f] === "") {
      throw new Error(`missing required field: ${f}`);
    }
  }
}

// ---- routes ---------------------------------------------------------------------

const routes = [
  { method: "GET", pattern: /^\/health$/, handler: async () => ({ ok: true }) },
  { method: "GET", pattern: /^\/protocol$/, handler: async () => client.protocolInfo() },
  { method: "GET", pattern: /^\/fees$/, handler: async () => client.getFees() },
  { method: "GET", pattern: /^\/rates\/([^/]+)$/, handler: async (m) => client.getRate(m[1]) },
  { method: "GET", pattern: /^\/vaults$/, handler: async () => client.listVaults() },
  { method: "GET", pattern: /^\/vaults\/([^/]+)$/, handler: async (m) => client.vaultDetail(m[1]) },
  { method: "GET", pattern: /^\/vaults\/([^/]+)\/offers$/, handler: async (m) => client.listOffers(m[1]) },
  { method: "GET", pattern: /^\/vaults\/([^/]+)\/loans$/, handler: async (m) => client.listLoans(m[1]) },
  { method: "GET", pattern: /^\/vaults\/([^/]+)\/loans\/(\d+)$/, handler: async (m) => client.getLoan(m[1], Number(m[2])) },
  {
    method: "POST", pattern: /^\/tx\/create-vault$/,
    handler: async (m, body) => {
      requireFields(body, ["borrower"]);
      return maybeExecute(await client.buildCreateVault(body), body);
    },
  },
  {
    method: "POST", pattern: /^\/tx\/deposit$/,
    handler: async (m, body) => {
      requireFields(body, ["borrower", "amountSol"]);
      return maybeExecute(await client.buildDeposit(body), body);
    },
  },
  {
    method: "POST", pattern: /^\/tx\/post-offer$/,
    handler: async (m, body) => {
      requireFields(body, ["borrower", "currencyMint", "amount", "rateBps", "lockoutYears"]);
      return maybeExecute(await client.buildPostOffer(body), body);
    },
  },
  {
    method: "POST", pattern: /^\/tx\/fund-offer$/,
    handler: async (m, body) => {
      requireFields(body, ["vault", "offerId", "lender"]);
      return maybeExecute(await client.buildFundOffer(body), body);
    },
  },
  {
    method: "POST", pattern: /^\/tx\/repay$/,
    handler: async (m, body) => {
      requireFields(body, ["vault", "loanId", "payer", "amount"]);
      return maybeExecute(await client.buildRepay(body), body);
    },
  },
  {
    method: "POST", pattern: /^\/tx\/transfer-claim$/,
    handler: async (m, body) => {
      requireFields(body, ["vault", "loanId", "holder", "newHolder"]);
      return maybeExecute(await client.buildTransferClaim(body), body);
    },
  },
  {
    method: "POST", pattern: /^\/tx\/surrender$/,
    handler: async (m, body) => {
      requireFields(body, ["vault", "loanId", "holder"]);
      return maybeExecute(await client.buildSurrender(body), body);
    },
  },
];

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    const path = url.pathname.replace(/\/+$/, "") || "/";
    for (const route of routes) {
      if (route.method !== req.method) continue;
      const m = path.match(route.pattern);
      if (!m) continue;
      const body = req.method === "POST" ? await readBody(req) : {};
      const result = await route.handler(m, body);
      return sendJson(res, 200, result);
    }
    return sendJson(res, 404, { error: `no route for ${req.method} ${path}` });
  } catch (err) {
    const status = err.status || 400;
    const msg = err.message || String(err);
    return sendJson(res, status, { error: msg.length > 500 ? msg.slice(0, 500) + "…" : msg });
  }
});

server.listen(PORT, () => {
  console.log(`pristine-sol-api listening on :${PORT} (program ${client.programId.toBase58()}, devnet)`);
});
