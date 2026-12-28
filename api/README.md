# Pristine Sol API

A REST API over the **deployed** Pristine Sol program on Solana **devnet**.
It reads live on-chain state and builds **unsigned** transactions for a
wallet to sign. **It never custodies keys.**

- Program: `3saBUgv18krHGNgKE149rBLemQp1c5YgeRUx9NjfuSuN`
- Default RPC: `https://api.devnet.solana.com`
- Public production base URL: `https://sol-api.pristine.cash`

## Public read access

The read endpoints are public, gated by a **public read key** — public by
design, safe to publish, and published on the terms page
(`web/terms.html`), which always carries the current key:

```
pristine_read_af3eb081d8ae584f203155bd24a291bda18b9360b63d62b4
```

Send it either way:

```bash
curl https://sol-api.pristine.cash/protocol \
  -H "x-api-key: pristine_read_af3eb081d8ae584f203155bd24a291bda18b9360b63d62b4"

curl https://sol-api.pristine.cash/vaults \
  -H "Authorization: Bearer pristine_read_af3eb081d8ae584f203155bd24a291bda18b9360b63d62b4"
```

**CORS.** The lender board on the Pristine sites calls this API from the
browser; the sites' origins (`pristine.cash`, `sol.pristine.cash`, and
their `www` forms) are allowlisted in `src/server.js`. CORS changes
reachability, not trust — reads still need the key and `/tx/*` still
returns unsigned payloads only.

**Scope.** The key gates every GET read route: `/protocol`, `/fees`,
`/rates/:mint`, all `/vaults…` GET routes (including offers and loans),
and `GET /profile/:address`. `/health` stays open with no key. Missing or
wrong key → `401 { "error": … }`.

The key is **read-only**. It never authorizes a write: `/tx/*` and profile
mutations are unchanged (wallet signatures / Instagram sessions, as
before), and a profile Instagram link/challenge/verify/unlink request that
presents the public read key as its credential is rejected with `403`.
`/auth/*` is unchanged too — `/auth/me` takes a session JWT as its Bearer
token, not the read key.

**Rate limits.** In-memory fixed-window limits, applied after key auth:
**120 requests/minute per key** and **120 requests/minute per client IP**
by default. Excess → `429 { "error": … }` with a `Retry-After` header.

**Rotation.** Set `PUBLIC_READ_API_KEY` in the server environment to
rotate; the terms page is updated to carry the new current key. With the
env var unset, the server defaults to the published key above.

The chain logic lives in `src/chain.js`
(`createClient({ rpcUrl, programId })`, with the program IDL in
`src/idl.json`) and is shared with the MCP server in `../mcp`.
`src/server.js` is only the HTTP layer. Amounts are returned as decimal
strings of base units (lamports / token base units), plus a `formatted`
rendering wherever the denomination is known. Errors are
`{ "error": "<message>" }` with a 4xx status.

## Run

```bash
cd api
npm install
npm start            # listens on PORT (default 4021)
npm test             # public-read gate tests (test/public-read-api.test.mjs)
```

Environment (all optional — see `.env.example`):

| Var | Default | Meaning |
|---|---|---|
| `RPC_URL` | `https://api.devnet.solana.com` | Solana RPC endpoint |
| `PROGRAM_ID` | `3saBUgv18krHGNgKE149rBLemQp1c5YgeRUx9NjfuSuN` | Pristine Sol program id |
| `PORT` | `4021` | HTTP port |
| `PUBLIC_READ_API_KEY` | the published public read key (see above) | Key gating the GET read routes; set to rotate |
| `PUBLIC_READ_KEY_RATE_LIMIT_PER_MINUTE` | `120` | Fixed-window rate limit per public read key |
| `PUBLIC_READ_IP_RATE_LIMIT_PER_MINUTE` | `120` | Fixed-window rate limit per client IP |
| `PROFILES_FILE` | `api/data/profiles.json` | Off-chain borrower profile store (social links) |
| `IG_APP_ID` | unset | Instagram (Meta) app id — enables Instagram sign-in |
| `IG_APP_SECRET` | unset | Instagram app secret |
| `IG_REDIRECT_URI` | unset | OAuth redirect URI registered in the Meta app; must point at this API's `/auth/instagram/callback` |
| `API_SESSION_SECRET` | unset | HMAC secret for session JWTs (Instagram sign-in) |
| `DEMO_EXECUTE` | unset (off) | Set to `1` (with the key file below) to enable demo execution |
| `DEMO_SIGNER_KEY_FILE` | unset | Path to a Solana keypair JSON file (devnet only) |

## Endpoints

```bash
B=http://localhost:4021
V=<demo vault address — see ../REALITY.md>
```

Read examples (against production; locally, use `$B` and the same key):

```bash
K=pristine_read_af3eb081d8ae584f203155bd24a291bda18b9360b63d62b4
curl https://sol-api.pristine.cash/fees -H "x-api-key: $K"
curl https://sol-api.pristine.cash/vaults/$V -H "x-api-key: $K"
curl https://sol-api.pristine.cash/vaults/$V/loans -H "Authorization: Bearer $K"
curl https://sol-api.pristine.cash/profile/<borrower> -H "x-api-key: $K"
```

### GET /health — `{ "ok": true }`
### GET /protocol — protocol PDA state: authority, fee recipient, validator vote, live fees, adapter + adapter sink
### GET /fees — the clean fee stack (origination 0.5%, servicing 0.1%/yr in SOL out of collateral, transfer 0.5%, staking spread 10% — all hard maximums, downward-only ratchet)
### GET /rates/:mint — the mock adapter rate account for a mint (devnet; the mainnet route is Jupiter)
### GET /vaults — every vault (vaults are per-borrower PDAs), with balances and rep counters
### GET /vaults/:address — vault detail incl. stake positions and the public reputation record
### GET /vaults/:address/offers — the borrower's posted offers (four-field terms: currency, amount, rate, lockout years)
### GET /vaults/:address/loans — all loans/claims on the vault
### GET /vaults/:address/loans/:loanId — one loan

### POST /tx/create-vault — `{ "borrower": "<pubkey>" }`
### POST /tx/deposit — `{ "borrower": "<pubkey>", "amountSol": "2.5" }` (whole 1-SOL tranches auto-stake via native Stake-program delegation)
### POST /tx/post-offer — `{ "borrower": "<pubkey>", "currencyMint": "<mint>", "amount": "100000000", "rateBps": 500, "lockoutYears": 5, "expiresAt": 0 }` (amount in token base units; terms are always borrower-set)
### POST /tx/fund-offer — `{ "vault": "<addr>", "offerId": 0, "lender": "<pubkey>" }` (token accounts default to the parties' ATAs; the origination fee is netted out of the funding itself, so the borrower needs no delegate approval and pays nothing separately)
### POST /tx/repay — `{ "vault": "<addr>", "loanId": 0, "payer": "<pubkey>", "amount": "50000000" }`
### POST /tx/transfer-claim — `{ "vault": "<addr>", "loanId": 0, "holder": "<pubkey>", "newHolder": "<pubkey>" }` (transfers are free — the claim moves whole, nothing is shaved or minted)
### POST /tx/surrender — `{ "vault": "<addr>", "loanId": 0, "holder": "<pubkey>", "ask": "0" }` (ask "0"/omitted = full claim; senior claims are attached automatically as remaining accounts; if the claim's lockout is still running the payload builds but the warnings say the program will refuse it)

Every `POST /tx/*` response has the shape:

```json
{
  "programId": "3saBUgv18krHGNgKE149rBLemQp1c5YgeRUx9NjfuSuN",
  "method": "postOffer",
  "feePayer": "<acting wallet pubkey>",
  "recentBlockhash": "…",
  "transaction": "<base64 unsigned legacy transaction>",
  "description": "One plain sentence describing the transaction.",
  "warnings": ["…"]
}
```

## Borrower profiles & socials (off-chain)

A profile layer that sits **beside** the on-chain reputation counters
(`src/profiles.js`). Rep stays on-chain; this layer only stores **optional**
social links a borrower chooses to attach to their wallet. It is off-chain
only — the program is untouched — and a link can be removed at any time.
Records live in a small JSON store (`PROFILES_FILE`, default
`api/data/profiles.json`, created on first write, gitignored). The record
shape is generic so other networks slot in later:

```json
{ "address": "…",
  "socials": { "instagram": { "handle": "…", "igUserId": "12345" | null,
                              "status": "claimed" | "verified",
                              "linkedAt": "…", "updatedAt": "…" } | null },
  "updatedAt": "…" }
```

**Status levels, honestly distinguished:**

- `claimed` — the wallet signed the canonical link message (ed25519 over
  the UTF-8 message bytes — the standard Solana `signMessage`) binding its
  address to the handle. Proves the *wallet* claims the handle; it does
  **not** prove the wallet controls the Instagram account.
- `verified` — Instagram account control was *also* proven with a bio
  code: the API issued a short-lived code, the borrower put it in their IG
  bio, and a bio checker confirmed it. The checker is **pluggable**
  (`createProfileService({ bioChecker })` in `src/profiles.js`) because
  reading an arbitrary bio needs Instagram access this API does not have.
  The default checker reports *unavailable*: `POST …/verify` then returns
  `verification: "unavailable"` with an explanatory note and the link stays
  `claimed`. **Nothing ever fakes `verified`.** To enable the tier, wire a
  checker function backed by an integration that can read bios.

The Instagram **user id** (immutable) is stored next to the handle
(changeable) whenever it becomes known — returned by a bio checker at
verify time, or bound automatically at Instagram sign-in (below).

**Privacy note:** while a link is shown it is public — anyone can read
`GET /profile/:address`, and linking a public identity to a wallet is
visible for as long as the link stands. Unlinking removes it from this API
entirely.

### GET /profile/:address — on-chain reputation (from the borrower's vault) + the socials block
### POST /profile/:address/instagram/link — `{ "handle": "…", "signature": "…" }`; the signature is the wallet's ed25519 signature (base64, hex, or base58) over the canonical message (returned verbatim by the MCP tool `pristine_sol_link_instagram` when called without a signature):

```
Pristine Sol — link Instagram
Wallet: <pubkey>
Instagram: @handle
Network: devnet
```

Bad signatures, malformed handles, and signatures by a different wallet are rejected. Stores the link at status `claimed`.

### POST /profile/:address/instagram/challenge — issues a bio code (`pristine-XXXXXX`, 30-minute expiry) for the `verified` tier; authorized by a wallet signature over the canonical challenge message, or by an Instagram session token for this address
### POST /profile/:address/instagram/verify — runs the configured bio checker against the outstanding challenge; with no checker configured this honestly returns `verification: "unavailable"` and the link stays `claimed`
### DELETE /profile/:address/instagram — removes the link; authorized by a wallet signature over the canonical unlink message (body `{ "signature": "…" }`), or by an Instagram session token for this address

## Instagram sign-in

A borrower who has linked Instagram can also **sign in** with it
(`src/auth.js`). Sessions are signed JWTs (HS256, `API_SESSION_SECRET`,
7-day expiry).

- `GET /auth/instagram` — 302 redirect to Instagram's OAuth authorize URL.
- `GET /auth/instagram/callback` — exchanges the code for an IG access
  token, fetches the IG user id + username, and resolves the profile whose
  `socials.instagram` matches that IG account (by immutable user id first,
  then by handle; only `claimed`/`verified` links count). On success it
  issues the session token and binds the IG user id onto the profile if it
  wasn't stored yet. If the IG account is linked to **no** wallet, the
  callback returns `404 { "error": "no_linked_wallet", "igUserId", "username" }`
  so the client can continue into the wallet-signed link flow — no session
  is issued.
- `GET /auth/me` — with `Authorization: Bearer <token>`, returns the
  session's wallet address + full profile.

**Hard security rule:** an Instagram session can read the profile and
manage the profile/socials only (the challenge/unlink calls above accept
a session for its *own* address). A session can **never** authorize a
value-moving action. This API never custodies keys and every `/tx/*`
endpoint returns an unsigned payload for a wallet to sign — session auth
does not change that and is not a signing path. The MCP server has no
session auth at all; it stays wallet-signature based.

**Availability:** all four of `IG_APP_ID`, `IG_APP_SECRET`,
`IG_REDIRECT_URI`, `API_SESSION_SECRET` must be set, or the `/auth/*`
endpoints return `503` with a "not configured" error — never a fake
success. A real Meta app (and Meta app review before public use) is a
separate later step; the OAuth endpoints it must register are the ones
above. The IG endpoints are env-overridable (`IG_OAUTH_BASE_URL`,
`IG_TOKEN_BASE_URL`, `IG_GRAPH_BASE_URL`) for testing against a mock
Instagram.

## Demo execution (off by default)

With `DEMO_EXECUTE=1` **and** `DEMO_SIGNER_KEY_FILE` pointing at a Solana
keypair JSON file, any `POST /tx/*` body may include `"execute": true`; the
API then signs the built payload with that keypair (it must be the acting
wallet — borrower, lender, or holder — for the call to succeed), sends it,
and returns `{ ...payload, "executed": true, "signature", "status" }`.
The key is loaded once at startup and is never logged or returned.

If `"execute": true` arrives while demo mode is off:

```
HTTP 403
{ "error": "demo execution is disabled; this API returns unsigned transactions for a wallet to sign" }
```

## Hosted MCP (agent interface)

The MCP server (`../mcp`) is **hosted** — an agent connects to a URL with
the public read key; there is nothing to install or run:

- Endpoint: `https://sol-api.pristine.cash/mcp` (MCP streamable HTTP transport)
- Auth: the same public read key as above, sent as `x-api-key` or
  `Authorization: Bearer <key>`. Missing/wrong key: `401`. Rate limit:
  120 requests/minute per client IP.
- The hosted server holds **no keys** and never signs: read tools return
  live protocol state, and action tools return the same unsigned
  transaction payloads as `/tx/*` for the caller's wallet to sign. Demo
  execution is disabled in the hosted deployment.
- Deployment: systemd unit `pristine-sol-mcp` on the API droplet
  (`/opt/pristine-sol-host/mcp`, port 4023; Caddy routes
  `sol-api.pristine.cash/mcp*` to it). It imports this API's deployed
  `src/chain.js` through the `/opt/pristine-sol-host/api` symlink, so the
  hosted tools always run the same chain logic as this REST API.
- Running the MCP server locally over stdio is still supported — see
  `../mcp/README.md`.
