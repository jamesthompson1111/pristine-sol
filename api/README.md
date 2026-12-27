# Pristine Sol API

A REST API over the **deployed** Pristine Sol program on Solana **devnet**.
It reads live on-chain state and builds **unsigned** transactions for a
wallet to sign. **It never custodies keys.**

- Program: `3saBUgv18krHGNgKE149rBLemQp1c5YgeRUx9NjfuSuN`
- Default RPC: `https://api.devnet.solana.com`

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
```

Environment (all optional — see `.env.example`):

| Var | Default | Meaning |
|---|---|---|
| `RPC_URL` | `https://api.devnet.solana.com` | Solana RPC endpoint |
| `PROGRAM_ID` | `3saBUgv18krHGNgKE149rBLemQp1c5YgeRUx9NjfuSuN` | Pristine Sol program id |
| `PORT` | `4021` | HTTP port |
| `DEMO_EXECUTE` | unset (off) | Set to `1` (with the key file below) to enable demo execution |
| `DEMO_SIGNER_KEY_FILE` | unset | Path to a Solana keypair JSON file (devnet only) |

## Endpoints

```bash
B=http://localhost:4021
V=<demo vault address — see ../REALITY.md>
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
### POST /tx/fund-offer — `{ "vault": "<addr>", "offerId": 0, "lender": "<pubkey>" }` (token accounts default to the parties' ATAs; the borrower must first approve the vault PDA as delegate for the origination fee)
### POST /tx/repay — `{ "vault": "<addr>", "loanId": 0, "payer": "<pubkey>", "amount": "50000000" }`
### POST /tx/transfer-claim — `{ "vault": "<addr>", "loanId": 0, "holder": "<pubkey>", "newHolder": "<pubkey>" }` (the 0.5% haircut is shaved into a same-rank fee claim — see the payload warnings)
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
