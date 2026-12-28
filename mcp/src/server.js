#!/usr/bin/env node
/**
 * Pristine Sol — MCP server (AI interface to the Pristine Sol protocol).
 *
 * Exposes the Pristine Sol protocol (Solana devnet) to AI agents as MCP
 * tools over stdio. ALL chain logic is delegated to the sibling API build's
 * chain client at ../../api/src/chain.js:
 *
 *   createClient({ rpcUrl, programId }) -> {
 *     protocolInfo(), listVaults(), vaultDetail(addr), listOffers(vault),
 *     listLoans(vault), getLoan(vault, loanId), getFees(), getRate(mint),
 *     buildCreateVault({ borrower }), buildDeposit({ borrower, amountSol }),
 *     buildPostOffer({ borrower, currencyMint, amount, rateBps, lockoutYears, expiresAt }),
 *     buildFundOffer({ vault, offerId, lender, ... }),
 *     buildRepay({ vault, loanId, payer, amount }),
 *     buildTransferClaim({ vault, loanId, holder, newHolder }),
 *     buildSurrender({ vault, loanId, holder, ask? })
 *   }
 *
 * Builders return unsigned payloads { programId, method, feePayer,
 * recentBlockhash, transaction: "<base64>", description, warnings }.
 *
 * This server NEVER holds a key unless demo mode is explicitly enabled:
 *   DEMO_EXECUTE=1 and DEMO_SIGNER_KEY_FILE=<path to a Solana keypair JSON
 *   file, devnet only>. The key is read at runtime, used to sign, and never
 *   printed, logged, or returned.
 *
 * Config (env):
 *   RPC_URL     default https://api.devnet.solana.com
 *   PROGRAM_ID  default 3saBUgv18krHGNgKE149rBLemQp1c5YgeRUx9NjfuSuN
 */

import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { Connection, Keypair, Transaction } from "@solana/web3.js";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const RPC_URL = process.env.RPC_URL || "https://api.devnet.solana.com";
const PROGRAM_ID = process.env.PROGRAM_ID || "3saBUgv18krHGNgKE149rBLemQp1c5YgeRUx9NjfuSuN";
const DEMO_EXECUTE = process.env.DEMO_EXECUTE === "1";
const DEMO_SIGNER_KEY_FILE = process.env.DEMO_SIGNER_KEY_FILE || "";
const DEMO_MODE = DEMO_EXECUTE && DEMO_SIGNER_KEY_FILE.length > 0;
const EXPLORER_TX = "https://explorer.solana.com/tx/";

// ---------------------------------------------------------------------------
// Chain client (lazy — the server must still list tools if the sibling API
// build has not landed yet; tool calls then return a clear, fixable error).
// ---------------------------------------------------------------------------

let clientPromise = null;

function getClient() {
  if (!clientPromise) {
    clientPromise = (async () => {
      let mod;
      try {
        mod = await import("../../api/src/chain.js");
      } catch (err) {
        throw new Error(
          "The Pristine Sol chain client at ../api/src/chain.js could not be loaded " +
            `(${firstLine(err)}). That module is provided by the sibling API build; ` +
            "this MCP server intentionally contains no chain logic of its own. " +
            "Fix: make sure ../api/src/chain.js exists and exports createClient({ rpcUrl, programId })."
        );
      }
      if (typeof mod.createClient !== "function") {
        throw new Error(
          "../api/src/chain.js loaded but does not export createClient({ rpcUrl, programId }). " +
            "Fix: reconcile the API build's exports with the documented chain-client interface."
        );
      }
      return mod.createClient({ rpcUrl: RPC_URL, programId: PROGRAM_ID });
    })();
  }
  return clientPromise;
}

// ---------------------------------------------------------------------------
// Result helpers — errors are plain, actionable text; never a stack trace.
// ---------------------------------------------------------------------------

function firstLine(err) {
  const msg = err && err.message ? String(err.message) : String(err);
  return msg.split("\n")[0].slice(0, 500);
}

function ok(payload) {
  const text = typeof payload === "string" ? payload : JSON.stringify(payload, null, 2);
  return { content: [{ type: "text", text }] };
}

function fail(message) {
  return { content: [{ type: "text", text: `Error: ${message}` }], isError: true };
}

function failFrom(err, context) {
  return fail(`${context} — ${firstLine(err)}`);
}

function requireArg(args, field, toolName) {
  const v = args ? args[field] : undefined;
  if (v === undefined || v === null || v === "") {
    throw new Error(
      `${toolName}: missing required argument "${field}". Fix: pass "${field}" as described in the tool's input schema.`
    );
  }
  return v;
}

// ---------------------------------------------------------------------------
// Profile service (lazy — the OFF-CHAIN borrower profile layer lives in the
// sibling API build at ../../api/src/profiles.js and shares its JSON store
// with the REST API). MCP gets NO Instagram session auth: profile writes
// here stay wallet-signature based, exactly like the chain tools.
// ---------------------------------------------------------------------------

let profilesPromise = null;

function getProfiles() {
  if (!profilesPromise) {
    profilesPromise = (async () => {
      let mod;
      try {
        mod = await import("../../api/src/profiles.js");
      } catch (err) {
        throw new Error(
          "The Pristine Sol profile module at ../api/src/profiles.js could not be loaded " +
            `(${firstLine(err)}). It is provided by the sibling API build.`
        );
      }
      const client = await getClient();
      return mod.createProfileService({ repFetcher: (address) => client.getBorrowerRep(address) });
    })();
  }
  return profilesPromise;
}

// ---------------------------------------------------------------------------
// Demo-mode execution (devnet only). The demo keypair is read from file at
// runtime, used to sign, and never printed or returned.
// ---------------------------------------------------------------------------

let demoKeypairPromise = null;

function getDemoKeypair() {
  if (!demoKeypairPromise) {
    demoKeypairPromise = (async () => {
      const raw = await readFile(DEMO_SIGNER_KEY_FILE, "utf8");
      let secret;
      try {
        secret = JSON.parse(raw);
      } catch {
        throw new Error(
          `DEMO_SIGNER_KEY_FILE (${DEMO_SIGNER_KEY_FILE}) is not valid JSON. ` +
            "Fix: the file must be a Solana keypair JSON file (an array of 64 numbers, as written by solana-keygen), devnet only."
        );
      }
      if (!Array.isArray(secret) || secret.length !== 64) {
        throw new Error(
          `DEMO_SIGNER_KEY_FILE (${DEMO_SIGNER_KEY_FILE}) does not contain a 64-byte keypair array. ` +
            "Fix: point it at a Solana keypair JSON file (devnet only)."
        );
      }
      return Keypair.fromSecretKey(Uint8Array.from(secret));
    })();
  }
  return demoKeypairPromise;
}

function demoModeOffError() {
  return fail(
    "execute:true was requested but demo mode is OFF, so this server will not sign or send anything. " +
      "To enable demo execution (Solana devnet only), start the server with BOTH environment variables set: " +
      "DEMO_EXECUTE=1 and DEMO_SIGNER_KEY_FILE=<path to a Solana keypair JSON file>. " +
      `Current state: DEMO_EXECUTE=${process.env.DEMO_EXECUTE ?? "(unset)"}, ` +
      `DEMO_SIGNER_KEY_FILE=${DEMO_SIGNER_KEY_FILE ? "set" : "(unset)"}. ` +
      "Alternatively call the tool again with execute:false (the default) to get the unsigned transaction payload and sign it with the acting wallet yourself."
  );
}

async function executePayload(payload) {
  const keypair = await getDemoKeypair();
  const connection = new Connection(RPC_URL, "confirmed");
  const tx = Transaction.from(Buffer.from(payload.transaction, "base64"));
  // The demo keypair signs wherever it is a required signer; it must be the
  // acting wallet (borrower, lender, or holder) for the call to succeed.
  tx.partialSign(keypair);
  const signature = await connection.sendRawTransaction(tx.serialize());
  const latest = await connection.getLatestBlockhash();
  const conf = await connection.confirmTransaction(
    { signature, blockhash: latest.blockhash, lastValidBlockHeight: latest.lastValidBlockHeight },
    "confirmed"
  );
  if (conf.value.err) {
    throw new Error(`transaction failed on-chain: ${JSON.stringify(conf.value.err)}`);
  }
  return ok({
    mode: "executed-demo",
    method: payload.method,
    description: payload.description,
    signature,
    status: "confirmed",
    explorer: `${EXPLORER_TX}${signature}?cluster=devnet`,
  });
}

/**
 * Shared action flow: build the unsigned payload, then either return it
 * (default) or — only in demo mode — sign and send it.
 */
async function runAction(toolName, buildFn, actingWalletNote) {
  const client = await getClient();
  const payload = await buildFn(client);
  const argsExecute = currentArgs.execute === true;
  if (!argsExecute) {
    return ok({
      mode: "unsigned",
      note: `Sign this with the acting wallet (${actingWalletNote}) and broadcast it yourself — this server did not send anything.`,
      payload,
    });
  }
  if (!DEMO_MODE) return demoModeOffError();
  try {
    return await executePayload(payload);
  } catch (err) {
    return failFrom(err, `${toolName}: demo execution failed`);
  }
}

// Set per-call by the dispatcher so runAction can see `execute`.
let currentArgs = {};

// ---------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------

const PK = {
  type: "string",
  description: "A Solana public key (base58).",
};

const EXECUTE = {
  type: "boolean",
  default: false,
  description:
    "Optional, default false. false: return the unsigned transaction payload for the acting wallet to sign. " +
    "true: sign and send immediately — ONLY works when the server runs in demo mode (DEMO_EXECUTE=1 and DEMO_SIGNER_KEY_FILE set, devnet only); otherwise you get an error explaining how to enable it.",
};

const PROTOCOL_BLURB =
  "Pristine Sol protocol basics: native SOL is the only collateral; loans are PERPETUAL — no maturity date, " +
  "no price-triggered liquidation of any kind; a loan runs until the borrower repays or, after that claim's own " +
  "borrower-set lockout expires, the claim holder enforces by SURRENDER (presenting the claim runs the senior-first " +
  "waterfall). Terms are ALWAYS set by the borrower (currency, amount, rate, lockout years) — lenders fund them or pass. " +
  "Priority between claims is fixed by funding order and never resets. Every payment goes to the claim's CURRENT holder.";

const TOOLS = [
  {
    name: "pristine_sol_protocol_info",
    description:
      `Protocol-level overview of Pristine Sol on Solana devnet: program id, protocol authority, fee recipient, validator vote account (collateral is delegated to it), the live fee stack, and the mock swap adapter state. ${PROTOCOL_BLURB} Start here if you have never used this protocol.`,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: async () => ok(await (await getClient()).protocolInfo()),
  },
  {
    name: "pristine_sol_list_vaults",
    description:
      "List every Pristine Sol vault. A vault belongs to ONE borrower (one vault per borrower address) and holds that borrower's SOL collateral — liquid plus auto-staked tranches — and their public reputation record (loans taken, fully repaid, shorted, totals).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: async () => ok(await (await getClient()).listVaults()),
  },
  {
    name: "pristine_sol_get_vault",
    description:
      "Full detail for one vault: borrower, liquid/staked SOL, outstanding loans, any pending surrender, accrued servicing outstanding, the stake positions (native Stake-program delegations), and the borrower's public reputation counters.",
    inputSchema: {
      type: "object",
      properties: { vault: { ...PK, description: "The vault account address (a PDA of the borrower)." } },
      required: ["vault"],
      additionalProperties: false,
    },
    handler: async (a) =>
      ok(await (await getClient()).vaultDetail(requireArg(a, "vault", "pristine_sol_get_vault"))),
  },
  {
    name: "pristine_sol_list_offers",
    description:
      "List a vault's offers. Offers are posted BY THE BORROWER and carry exactly four terms: currency (mint), amount, rate (bps/yr), and lockout years. Posting moves no funds. An offer becomes a loan only when a LENDER funds it — funding takes the terms exactly as posted and creates the claim (loan) held by the lender.",
    inputSchema: {
      type: "object",
      properties: { vault: { ...PK, description: "The vault account address." } },
      required: ["vault"],
      additionalProperties: false,
    },
    handler: async (a) =>
      ok(await (await getClient()).listOffers(requireArg(a, "vault", "pristine_sol_list_offers"))),
  },
  {
    name: "pristine_sol_list_loans",
    description:
      `List a vault's loans (claims). ${PROTOCOL_BLURB} Each loan shows its debt (principal + accrued interest), rate, priority rank, per-claim unlock time, servicing ledger, and who currently holds the claim.`,
    inputSchema: {
      type: "object",
      properties: { vault: { ...PK, description: "The vault account address." } },
      required: ["vault"],
      additionalProperties: false,
    },
    handler: async (a) =>
      ok(await (await getClient()).listLoans(requireArg(a, "vault", "pristine_sol_list_loans"))),
  },
  {
    name: "pristine_sol_get_loan",
    description:
      "Detail for one loan (claim) in a vault: current debt, rate, priority rank, funding time, its own unlock time (no surrender is possible before it), the servicing ledger drawn from collateral, and the current holder — the holder is who gets paid.",
    inputSchema: {
      type: "object",
      properties: {
        vault: { ...PK, description: "The vault account address." },
        loanId: { type: "integer", minimum: 0, description: "The loan's numeric id inside the vault (0-based, in funding order)." },
      },
      required: ["vault", "loanId"],
      additionalProperties: false,
    },
    handler: async (a) =>
      ok(
        await (await getClient()).getLoan(
          requireArg(a, "vault", "pristine_sol_get_loan"),
          requireArg(a, "loanId", "pristine_sol_get_loan")
        )
      ),
  },
  {
    name: "pristine_sol_get_fees",
    description:
      "The protocol's clean fee stack (basis points) and the single feeRecipient every fee is paid to: origination 0.5% (netted out of the funding at funding — the lender disburses the full posted amount, the fee is routed to the recipient as it passes through, and the borrower receives amount − fee while owing the full amount), servicing 0.1%/yr (the ONLY fee drawn from collateral, taken in SOL), staking spread 10% of staking yield. All three are hard maximums with a downward-only ratchet. Nothing else is charged — no repayment fee, no enforcement fee, no transfer fee.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: async () => ok(await (await getClient()).getFees()),
  },
  {
    name: "pristine_sol_get_rate",
    description:
      "The mock swap adapter's rate for a currency mint (lamports per whole token). DEVNET ONLY: payouts price through this rate account. The mainnet route is Jupiter; this account is the documented interface seam, not a price oracle — no price is ever read for enforcement.",
    inputSchema: {
      type: "object",
      properties: { mint: { ...PK, description: "The currency mint address." } },
      required: ["mint"],
      additionalProperties: false,
    },
    handler: async (a) =>
      ok(await (await getClient()).getRate(requireArg(a, "mint", "pristine_sol_get_rate"))),
  },
  {
    name: "pristine_sol_create_vault",
    description:
      "Create a vault for a borrower (one vault per borrower address; the vault is a PDA of the borrower). Only the borrower wallet can sign. No funds move.",
    inputSchema: {
      type: "object",
      properties: {
        borrower: { ...PK, description: "The borrower's wallet address — this wallet must sign." },
        execute: EXECUTE,
      },
      required: ["borrower"],
      additionalProperties: false,
    },
    handler: async (a) =>
      runAction(
        "pristine_sol_create_vault",
        (c) => c.buildCreateVault({ borrower: requireArg(a, "borrower", "pristine_sol_create_vault") }),
        "the borrower wallet"
      ),
  },
  {
    name: "pristine_sol_deposit",
    description:
      "Deposit SOL collateral into the borrower's vault. Whole 1-SOL tranches of the post-deposit balance are delegated to the protocol's validator via the native Stake program IN THE SAME instruction (auto-stake); the remainder stays liquid. A tranche is funded out of this deposit; a tranche that would need lamports already sitting in the vault is deferred to a later deposit. Only the borrower wallet can sign.",
    inputSchema: {
      type: "object",
      properties: {
        borrower: { ...PK, description: "The borrower's wallet address — this wallet must sign." },
        amountSol: { type: "string", description: "Deposit amount as a decimal SOL string, e.g. \"2.5\"." },
        execute: EXECUTE,
      },
      required: ["borrower", "amountSol"],
      additionalProperties: false,
    },
    handler: async (a) =>
      runAction(
        "pristine_sol_deposit",
        (c) =>
          c.buildDeposit({
            borrower: requireArg(a, "borrower", "pristine_sol_deposit"),
            amountSol: requireArg(a, "amountSol", "pristine_sol_deposit"),
          }),
        "the borrower wallet"
      ),
  },
  {
    name: "pristine_sol_post_offer",
    description:
      "Post loan terms as the BORROWER. Terms are exactly four fields — currency (mint), amount (token base units), rate (bps per year), lockout years (0–100) — plus an optional offer expiry (unix seconds, 0 = none). Posting moves no funds; a lender funding the offer takes the terms exactly as posted. Only the borrower wallet can sign.",
    inputSchema: {
      type: "object",
      properties: {
        borrower: { ...PK, description: "The borrower's wallet address — this wallet must sign." },
        currencyMint: { ...PK, description: "The loan currency mint." },
        amount: { type: "string", description: "Principal in token base units (integer string), e.g. \"100000000\" for 100 tokens at 6 decimals." },
        rateBps: { type: "integer", minimum: 0, maximum: 10000, description: "Annual interest rate in basis points: 500 = 5%/yr." },
        lockoutYears: { type: "integer", minimum: 0, maximum: 100, description: "Enforcement lockout in years, priced into the offer. 0 = surrender allowed immediately after funding." },
        expiresAt: { type: "integer", minimum: 0, description: "Optional offer expiry, unix seconds. 0 = no expiry." },
        execute: EXECUTE,
      },
      required: ["borrower", "currencyMint", "amount", "rateBps", "lockoutYears"],
      additionalProperties: false,
    },
    handler: async (a) =>
      runAction(
        "pristine_sol_post_offer",
        (c) =>
          c.buildPostOffer({
            borrower: requireArg(a, "borrower", "pristine_sol_post_offer"),
            currencyMint: requireArg(a, "currencyMint", "pristine_sol_post_offer"),
            amount: requireArg(a, "amount", "pristine_sol_post_offer"),
            rateBps: requireArg(a, "rateBps", "pristine_sol_post_offer"),
            lockoutYears: requireArg(a, "lockoutYears", "pristine_sol_post_offer"),
            ...(a.expiresAt !== undefined ? { expiresAt: a.expiresAt } : {}),
          }),
        "the borrower wallet"
      ),
  },
  {
    name: "pristine_sol_fund_offer",
    description:
      "Fund a borrower's posted offer as a LENDER, taking the terms exactly as posted (lenders never dictate terms). You disburse exactly the posted amount; the 0.5% origination fee is netted out of your funding as it passes through — the fee recipient receives the fee and the borrower receives amount − fee, owing the full posted amount. The borrower needs no delegate approval and pays nothing separately. The resulting claim (loan) is held by you, with its own unlock time = funding time + the offer's lockout years. Only the lender wallet can sign.",
    inputSchema: {
      type: "object",
      properties: {
        vault: { ...PK, description: "The vault account address." },
        offerId: { type: "integer", minimum: 0, description: "The offer's numeric id inside the vault (see pristine_sol_list_offers)." },
        lender: { ...PK, description: "The lender's wallet address — this wallet must sign." },
        execute: EXECUTE,
      },
      required: ["vault", "offerId", "lender"],
      additionalProperties: false,
    },
    handler: async (a) =>
      runAction(
        "pristine_sol_fund_offer",
        (c) =>
          c.buildFundOffer({
            vault: requireArg(a, "vault", "pristine_sol_fund_offer"),
            offerId: requireArg(a, "offerId", "pristine_sol_fund_offer"),
            lender: requireArg(a, "lender", "pristine_sol_fund_offer"),
          }),
        "the lender wallet"
      ),
  },
  {
    name: "pristine_sol_repay",
    description:
      "Repay part or all of a loan, in the loan's currency. The payment goes to the claim's CURRENT HOLDER (not necessarily the original lender — check pristine_sol_get_loan) and applies interest first, then principal. Accrued servicing is settled from the vault's collateral in the same instruction. Every repayment is a public on-chain event — it builds the borrower's reputation record. Anyone may pay; the payer wallet signs.",
    inputSchema: {
      type: "object",
      properties: {
        vault: { ...PK, description: "The vault account address." },
        loanId: { type: "integer", minimum: 0, description: "The loan's numeric id inside the vault." },
        payer: { ...PK, description: "The paying wallet address — this wallet must sign." },
        amount: { type: "string", description: "Amount in token base units (integer string)." },
        execute: EXECUTE,
      },
      required: ["vault", "loanId", "payer", "amount"],
      additionalProperties: false,
    },
    handler: async (a) =>
      runAction(
        "pristine_sol_repay",
        (c) =>
          c.buildRepay({
            vault: requireArg(a, "vault", "pristine_sol_repay"),
            loanId: requireArg(a, "loanId", "pristine_sol_repay"),
            payer: requireArg(a, "payer", "pristine_sol_repay"),
            amount: requireArg(a, "amount", "pristine_sol_repay"),
          }),
        "the payer wallet"
      ),
  },
  {
    name: "pristine_sol_transfer_claim",
    description:
      "Transfer a claim to a new holder — the ONLY way a claim changes hands (claims move only through the program's transfer instruction). Transfers are FREE and move the claim whole: no fee is taken, the claim's outstanding balance and priority rank arrive unchanged, no new claim is created, and the borrower's obligation does not drop. After transfer, ALL future payments for this loan go to the NEW holder. Only the current holder can sign.",
    inputSchema: {
      type: "object",
      properties: {
        vault: { ...PK, description: "The vault account address." },
        loanId: { type: "integer", minimum: 0, description: "The loan's numeric id inside the vault." },
        holder: { ...PK, description: "The current claim holder's address — this wallet must sign." },
        newHolder: { ...PK, description: "The new holder's address. Future payments for this loan go to this address." },
        execute: EXECUTE,
      },
      required: ["vault", "loanId", "holder", "newHolder"],
      additionalProperties: false,
    },
    handler: async (a) =>
      runAction(
        "pristine_sol_transfer_claim",
        (c) =>
          c.buildTransferClaim({
            vault: requireArg(a, "vault", "pristine_sol_transfer_claim"),
            loanId: requireArg(a, "loanId", "pristine_sol_transfer_claim"),
            holder: requireArg(a, "holder", "pristine_sol_transfer_claim"),
            newHolder: requireArg(a, "newHolder", "pristine_sol_transfer_claim"),
          }),
        "the claim's current holder (the `holder` wallet)"
      ),
  },
  {
    name: "pristine_sol_surrender",
    description:
      "Enforce a claim by SURRENDER: presenting the claim to the vault runs the senior-first waterfall. There is no separate call function — the surrender IS the enforcement. HARD RULE: surrender only works AFTER this claim's own lockout expires (check unlockTime via pristine_sol_get_loan); before that, the program REFUSES the surrender and the transaction reverts. Waterfall order: claims senior to yours are paid in full first (the builder attaches them automatically), then your own claim up to `ask`; junior claims are untouched. If liquid SOL cannot cover the waterfall but collateral is staked, the surrender pends while stake exits run. Only the claim's current holder can surrender it.",
    inputSchema: {
      type: "object",
      properties: {
        vault: { ...PK, description: "The vault account address." },
        loanId: { type: "integer", minimum: 0, description: "The loan's numeric id inside the vault." },
        holder: { ...PK, description: "The current claim holder's address — this wallet must sign." },
        ask: { type: "string", description: "Optional. How much of the claim to call, in token base units (integer string). Omit (or \"0\") to call the FULL claim." },
        execute: EXECUTE,
      },
      required: ["vault", "loanId", "holder"],
      additionalProperties: false,
    },
    handler: async (a) =>
      runAction(
        "pristine_sol_surrender",
        (c) =>
          c.buildSurrender({
            vault: requireArg(a, "vault", "pristine_sol_surrender"),
            loanId: requireArg(a, "loanId", "pristine_sol_surrender"),
            holder: requireArg(a, "holder", "pristine_sol_surrender"),
            ...(a.ask !== undefined ? { ask: a.ask } : {}),
          }),
        "the claim's current holder (the `holder` wallet) — and only after the claim's lockout has expired"
      ),
  },
  {
    name: "pristine_sol_get_profile",
    description:
      "Borrower profile for a wallet address: the ON-CHAIN reputation counters (loansTaken, loansFullyRepaid, loansShorted, totalRepaid, totalShortfall) read from the borrower's vault, plus the OFF-CHAIN socials block — optional social links the borrower attached (e.g. Instagram, with status \"claimed\" or \"verified\" and its IG user id once known). Reputation is public and on-chain; socials are opt-in and removable at any time. A wallet with no vault yet has no reputation to show.",
    inputSchema: {
      type: "object",
      properties: { address: { ...PK, description: "The wallet address whose profile to read." } },
      required: ["address"],
      additionalProperties: false,
    },
    handler: async (a) =>
      ok(await (await getProfiles()).getProfile(requireArg(a, "address", "pristine_sol_get_profile"))),
  },
  {
    name: "pristine_sol_link_instagram",
    description:
      "Link an Instagram handle to a wallet's borrower profile (OFF-CHAIN, optional, removable — the program is untouched). Without `signature`, this returns the exact canonical message the wallet must sign (ed25519 signMessage over the message bytes); nothing is stored. With `signature` over that message (base64, hex, or base58), the link is stored at status \"claimed\": the signature proves the WALLET claims the handle, not that it controls the Instagram account (account control is the separate bio-code \"verified\" flow in the REST API). This tool never signs anything and never holds a key.",
    inputSchema: {
      type: "object",
      properties: {
        address: { ...PK, description: "The wallet address that owns the profile — this wallet must sign." },
        handle: { type: "string", description: "The Instagram handle, with or without a leading @." },
        signature: { type: "string", description: "Optional. The wallet's ed25519 signature (base64, hex, or base58) over the canonical link message returned by this tool when called without a signature. When provided, the link is stored." },
      },
      required: ["address", "handle"],
      additionalProperties: false,
    },
    handler: async (a) => {
      const svc = await getProfiles();
      const address = requireArg(a, "address", "pristine_sol_link_instagram");
      const handle = requireArg(a, "handle", "pristine_sol_link_instagram");
      if (!a.signature) {
        return ok({
          mode: "unsigned",
          note: "Sign this exact message with the profile wallet (signMessage), then call pristine_sol_link_instagram again with the signature — or POST it to the REST API at /profile/<address>/instagram/link. Nothing was stored.",
          payload: { address, handle, message: svc.linkMessage(address, handle) },
        });
      }
      return ok(await svc.linkInstagram(address, { handle, signature: a.signature }));
    },
  },
  {
    name: "pristine_sol_unlink_instagram",
    description:
      "Remove the Instagram link from a wallet's borrower profile (OFF-CHAIN). Without `signature`, returns the exact canonical unlink message the wallet must sign (ed25519 signMessage over the message bytes); nothing changes. With `signature` over that message (base64, hex, or base58), the link is removed. This tool never signs anything and never holds a key.",
    inputSchema: {
      type: "object",
      properties: {
        address: { ...PK, description: "The wallet address that owns the profile — this wallet must sign." },
        signature: { type: "string", description: "Optional. The wallet's ed25519 signature (base64, hex, or base58) over the canonical unlink message returned by this tool when called without a signature. When provided, the link is removed." },
      },
      required: ["address"],
      additionalProperties: false,
    },
    handler: async (a) => {
      const svc = await getProfiles();
      const address = requireArg(a, "address", "pristine_sol_unlink_instagram");
      if (!a.signature) {
        return ok({
          mode: "unsigned",
          note: "Sign this exact message with the profile wallet (signMessage), then call pristine_sol_unlink_instagram again with the signature — or DELETE it via the REST API at /profile/<address>/instagram. Nothing was changed.",
          payload: { address, message: svc.unlinkMessage(address) },
        });
      }
      svc.assertSigned(address, "unlink", a.signature);
      return ok(svc.unlinkInstagram(address));
    },
  },
];

// ---------------------------------------------------------------------------
// Server wiring
// ---------------------------------------------------------------------------

export function createServer() {
  const server = new Server(
    { name: "pristine-sol-mcp", version: "0.1.0" },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args = {} } = request.params;
    const tool = TOOLS.find((t) => t.name === name);
    if (!tool) {
      return fail(`Unknown tool "${name}". Fix: call tools/list to see the available Pristine Sol tools.`);
    }
    currentArgs = args || {};
    try {
      return await tool.handler(currentArgs);
    } catch (err) {
      return failFrom(err, `${name} failed`);
    } finally {
      currentArgs = {};
    }
  });

  return server;
}

// Stdio bootstrap — only when this file is run directly. The hosted
// streamable-HTTP entry (src/http.js) imports createServer() instead.
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const transport = new StdioServerTransport();
  await createServer().connect(transport);
  console.error(
    `pristine-sol-mcp ready (rpc=${RPC_URL}, program=${PROGRAM_ID}, demoMode=${DEMO_MODE ? "ON" : "off"})`
  );
}
