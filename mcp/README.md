# Pristine Sol MCP

An MCP server exposing the **Pristine Sol** protocol (Solana **devnet**) to
AI agents over stdio. All chain logic is delegated to the sibling API
build's chain client at `../api/src/chain.js` — this server contains no
chain logic of its own.

- Program: `3saBUgv18krHGNgKE149rBLemQp1c5YgeRUx9NjfuSuN`
- Default RPC: `https://api.devnet.solana.com`

## Hosted — connect, don't install

This server is **live** as a hosted endpoint. An agent needs no local
install and runs nothing:

- Endpoint: `https://sol-api.pristine.cash/mcp` (MCP streamable HTTP transport)
- Auth: the protocol's **public read key** (printed on the
  [terms page](https://sol.pristine.cash/terms.html) and in `../api/README.md`),
  sent as an `x-api-key` header or `Authorization: Bearer <key>`.

```json
{
  "mcpServers": {
    "pristine-sol": {
      "url": "https://sol-api.pristine.cash/mcp",
      "headers": {
        "x-api-key": "pristine_read_af3eb081d8ae584f203155bd24a291bda18b9360b63d62b4"
      }
    }
  }
}
```

The hosted deployment holds **no keys** and never signs (demo mode is
off): action tools return unsigned payloads for the caller's wallet,
exactly as the local server does with `execute:false`. It runs as the
`pristine-sol-mcp` systemd unit on the API droplet (entry
`src/http.js`, port 4023 behind Caddy) and imports the deployed API's
`src/chain.js`, so hosted tools and the REST API never drift.

## Run locally (stdio)

```bash
cd mcp
npm install
npm start            # stdio MCP server
```

Environment (all optional — see `.env.example`): `RPC_URL`, `PROGRAM_ID`,
and the demo-mode pair `DEMO_EXECUTE` / `DEMO_SIGNER_KEY_FILE`.

## Tools (18)

Reads: `pristine_sol_protocol_info`, `pristine_sol_list_vaults`,
`pristine_sol_get_vault`, `pristine_sol_list_offers`,
`pristine_sol_list_loans`, `pristine_sol_get_loan`,
`pristine_sol_get_fees`, `pristine_sol_get_rate`,
`pristine_sol_get_profile` (borrower profile: on-chain reputation counters
+ off-chain socials).

Actions (unsigned payloads by default): `pristine_sol_create_vault`,
`pristine_sol_deposit`, `pristine_sol_post_offer`,
`pristine_sol_fund_offer`, `pristine_sol_repay`,
`pristine_sol_transfer_claim`, `pristine_sol_surrender`.

Profiles (off-chain socials, wallet-signature based — **no Instagram
session auth in MCP**, and these tools never sign anything):
`pristine_sol_link_instagram` and `pristine_sol_unlink_instagram`. Each
takes `address` (plus `handle` for link) and an optional `signature`:
without a signature the tool returns the exact canonical message for the
wallet to sign (ed25519 `signMessage`); with the signature it stores /
removes the link in the sibling API's profile layer
(`../api/src/profiles.js`, shared JSON store). A stored link starts at
status `claimed` — the wallet claims the handle; Instagram account control
is the separate bio-code `verified` flow in the REST API.

## Demo execution (off by default)

Action tools return **unsigned** transaction payloads
(`{ programId, method, feePayer, recentBlockhash, transaction: "<base64>",
description, warnings }`) for the acting wallet to sign. With
`DEMO_EXECUTE=1` **and** `DEMO_SIGNER_KEY_FILE` pointing at a Solana
keypair JSON file, a tool call may pass `"execute": true` to sign and send
immediately (the keypair must be the acting wallet — borrower, lender, or
holder — for the call to succeed). The key is read at runtime and is never
printed, logged, or returned. With demo mode off, `execute: true` returns
an error explaining how to enable it, and nothing is signed.
