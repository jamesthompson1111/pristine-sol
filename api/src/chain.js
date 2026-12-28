// Pristine Sol — chain layer (Solana devnet).
//
// Reads LIVE devnet state from the deployed Pristine Sol program and builds
// UNSIGNED transactions (base64-serialized legacy transactions). This module
// never sees a private key and never signs or sends anything; callers hand
// the returned payloads to a wallet.
//
// Interface (also imported by the MCP server in ../mcp):
//   createClient({ rpcUrl, programId }) -> {
//     protocolInfo, listVaults, vaultDetail, listOffers, listLoans,
//     getLoan, getFees, getRate,
//     buildCreateVault, buildDeposit, buildPostOffer, buildFundOffer,
//     buildRepay, buildTransferClaim, buildSurrender
//   }
//
// All on-chain amounts are returned as decimal strings of base units
// (lamports for SOL, token base units for currencies), plus a `formatted`
// decimal rendering where the denomination is known.

import fs from "node:fs";
import * as anchor from "@coral-xyz/anchor";
import BN from "bn.js";
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  SYSVAR_CLOCK_PUBKEY,
  SYSVAR_RENT_PUBKEY,
} from "@solana/web3.js";
import { getAssociatedTokenAddressSync, getMint, TOKEN_PROGRAM_ID } from "@solana/spl-token";

const { Program, AnchorProvider } = anchor;

export const NETWORK = "devnet";
export const DEFAULT_RPC_URL = "https://api.devnet.solana.com";
export const DEFAULT_PROGRAM_ID = "4RTtL79xZ26A9RW1cDDngj89XuhZL6Zrw5MLJU9HxKgu";

const STAKE_PROGRAM_ID = new PublicKey("Stake11111111111111111111111111111111111111");
const STAKE_HISTORY = new PublicKey("SysvarStakeHistory1111111111111111111111111");
const STAKE_CONFIG = new PublicKey("StakeConfig11111111111111111111111111111111");
const LAMPORTS_PER_SOL = 1_000_000_000;

const idl = JSON.parse(fs.readFileSync(new URL("./idl.json", import.meta.url), "utf8"));

const LOAN_STATUSES = {
  active: "Active",
  pendingSurrender: "PendingSurrender",
  repaid: "Repaid",
  resolvedUnrecovered: "ResolvedUnrecovered",
};

function statusName(status) {
  if (!status || typeof status !== "object") return String(status);
  const key = Object.keys(status)[0];
  return LOAN_STATUSES[key] ?? key;
}

function requirePubkey(value, field) {
  try {
    return new PublicKey(value);
  } catch {
    throw new Error(`${field} must be a valid Solana public key, got: ${value}`);
  }
}

function requireNonNegativeInt(value, field) {
  const n = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`${field} must be a non-negative integer, got: ${value}`);
  }
  return n;
}

function requireBaseUnits(value, field) {
  const s = String(value ?? "");
  if (!/^\d+$/.test(s)) {
    throw new Error(`${field} must be a base-unit integer string, got: ${value}`);
  }
  return new BN(s);
}

// Parse a human decimal string ("250.5") into base units for `decimals`.
function parseDecimalAmount(value, decimals, field) {
  if (typeof value !== "string" || !/^\d+(\.\d+)?$/.test(value.trim())) {
    throw new Error(`${field} must be a decimal string like "250.5", got: ${value}`);
  }
  const [whole, frac = ""] = value.trim().split(".");
  if (frac.length > decimals) {
    throw new Error(`${field} "${value}" has more decimal places than the token supports (${decimals})`);
  }
  return new BN(whole + frac.padEnd(decimals, "0"));
}

function formatUnits(bn, decimals) {
  const s = bn.toString().padStart(decimals + 1, "0");
  if (decimals === 0) return s;
  const whole = s.slice(0, -decimals);
  const frac = s.slice(-decimals).replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole;
}

export function createClient({ rpcUrl, programId } = {}) {
  const rpc = rpcUrl || process.env.RPC_URL || DEFAULT_RPC_URL;
  const programPk = requirePubkey(programId || process.env.PROGRAM_ID || DEFAULT_PROGRAM_ID, "programId");
  const connection = new Connection(rpc, "confirmed");
  // Read/build-only provider: the dummy wallet never signs anything. Anchor
  // needs a wallet object to construct a Program; builders override the fee
  // payer with the acting wallet's address on every payload.
  const dummyWallet = {
    publicKey: Keypair.generate().publicKey,
    signTransaction: async (tx) => tx,
    signAllTransactions: async (txs) => txs,
  };
  const provider = new AnchorProvider(connection, dummyWallet, { commitment: "confirmed" });
  const program = new Program(idl, provider);

  const pda = (seeds) => PublicKey.findProgramAddressSync(seeds, programPk)[0];
  const protocolPda = pda([Buffer.from("protocol")]);
  const adapterPda = pda([Buffer.from("adapter")]);
  const adapterSinkPda = pda([Buffer.from("adapter_sink")]);
  const holdingsPda = (mint) => pda([Buffer.from("adapter_holdings"), mint.toBuffer()]);
  const ratePda = (mint) => pda([Buffer.from("rate"), mint.toBuffer()]);
  const vaultPda = (borrower) => pda([Buffer.from("vault"), borrower.toBuffer()]);
  const offerPda = (vault, id) =>
    pda([Buffer.from("offer"), vault.toBuffer(), new BN(id).toArrayLike(Buffer, "le", 8)]);
  const loanPda = (vault, id) =>
    pda([Buffer.from("loan"), vault.toBuffer(), new BN(id).toArrayLike(Buffer, "le", 8)]);
  const stakePosPda = (vault, id) =>
    pda([Buffer.from("stake_pos"), vault.toBuffer(), new BN(id).toArrayLike(Buffer, "le", 8)]);
  const stakeAcctPda = (vault, id) =>
    pda([Buffer.from("stake_acct"), vault.toBuffer(), new BN(id).toArrayLike(Buffer, "le", 8)]);
  const ata = (mint, owner) => getAssociatedTokenAddressSync(mint, owner);

  // ---- token metadata (cached per client) --------------------------------
  const mintCache = new Map();
  async function mintInfo(mint) {
    const key = mint.toBase58();
    if (mintCache.has(key)) return mintCache.get(key);
    let info;
    try {
      const m = await getMint(connection, mint);
      info = { address: key, decimals: m.decimals };
    } catch {
      info = { address: key, decimals: 6 };
    }
    mintCache.set(key, info);
    return info;
  }

  async function fetchProtocol() {
    try {
      return await program.account.protocol.fetch(protocolPda);
    } catch {
      throw new Error(
        `protocol account ${protocolPda.toBase58()} not found — the program may not be initialized on this cluster (RPC ${rpc})`
      );
    }
  }

  function loanView(l, vault, loanId) {
    const decimals = l.currencyDecimals;
    const principal = new BN(l.principal);
    const interest = new BN(l.accruedInterest);
    return {
      vault: vault.toBase58(),
      loanId,
      rank: l.rank.toString(),
      borrower: l.borrower.toBase58(),
      lender: l.lender.toBase58(),
      holder: l.holder.toBase58(),
      currencyMint: l.currencyMint.toBase58(),
      currencyDecimals: decimals,
      principal: principal.toString(),
      principalFormatted: formatUnits(principal, decimals),
      accruedInterest: interest.toString(),
      accruedInterestFormatted: formatUnits(interest, decimals),
      debt: principal.add(interest).toString(),
      debtFormatted: formatUnits(principal.add(interest), decimals),
      rateBps: Number(l.rateBps),
      fundedAt: Number(l.fundedAt),
      unlockTime: Number(l.unlockTime),
      // Servicing is vault-level (owner correction, Dec 27 2026): a
      // loan carries no servicing basis or ledger. See the vault
      // view's servicingOutstandingLamports / servicingBasisLamports.
      status: statusName(l.status),
      pendingAsk: l.pendingAsk.toString(),
    };
  }

  async function fetchVault(vaultPk) {
    try {
      return await program.account.vault.fetch(vaultPk);
    } catch {
      throw new Error(`vault ${vaultPk.toBase58()} not found on this cluster`);
    }
  }

  // ---- reads ---------------------------------------------------------------

  async function protocolInfo() {
    const p = await fetchProtocol();
    const slot = await connection.getSlot();
    let adapter = null;
    try {
      const a = await program.account.mockAdapter.fetch(adapterPda);
      adapter = { address: adapterPda.toBase58(), authority: a.authority.toBase58() };
    } catch { /* adapter not initialized yet */ }
    const sinkLamports = await connection.getBalance(adapterSinkPda);
    return {
      network: NETWORK,
      rpcUrl: rpc,
      programId: programPk.toBase58(),
      slot,
      protocol: protocolPda.toBase58(),
      authority: p.authority.toBase58(),
      feeRecipient: p.feeRecipient.toBase58(),
      validatorVote: p.validatorVote.toBase58(),
      fees: {
        originationBps: Number(p.originationBps),
        servicingBps: Number(p.servicingBps),
        stakingSpreadBps: Number(p.stakingSpreadBps),
      },
      adapter,
      adapterSink: { address: adapterSinkPda.toBase58(), lamports: String(sinkLamports) },
    };
  }

  async function getFees() {
    const p = await fetchProtocol();
    return {
      programId: programPk.toBase58(),
      feeRecipient: p.feeRecipient.toBase58(),
      fees: {
        originationBps: Number(p.originationBps),
        servicingBps: Number(p.servicingBps),
        stakingSpreadBps: Number(p.stakingSpreadBps),
      },
      feeMaximums: { originationBps: 50, servicingBps: 10, stakingSpreadBps: 1000 },
      note: "All three fees sit at their hard maximums at initialize and can only be ratcheted DOWN. Servicing (0.1%/yr max) is drawn in SOL out of collateral; every other fee is paid on top. There is no transfer fee — claims move whole.",
    };
  }

  async function listVaults() {
    const all = await program.account.vault.all();
    return all.map(({ publicKey, account }) => ({
      address: publicKey.toBase58(),
      borrower: account.borrower.toBase58(),
      liquidLamports: account.liquidLamports.toString(),
      liquidSol: formatUnits(new BN(account.liquidLamports), 9),
      stakedLamports: account.stakedLamports.toString(),
      outstandingLoans: Number(account.outstandingLoans),
      loansTaken: Number(account.loansTaken),
      loansFullyRepaid: Number(account.loansFullyRepaid),
      loansShorted: Number(account.loansShorted),
      totalRepaid: account.totalRepaid.toString(),
      totalShortfall: account.totalShortfall.toString(),
      pendingLoanId: account.pendingLoanId === null ? null : Number(account.pendingLoanId),
    }));
  }

  async function vaultDetail(address) {
    const vaultPk = requirePubkey(address, "vault address");
    const v = await fetchVault(vaultPk);
    const positions = await program.account.stakePosition.all([
      { memcmp: { offset: 8, bytes: vaultPk.toBase58() } },
    ]);
    const balance = await connection.getBalance(vaultPk);
    return {
      address: vaultPk.toBase58(),
      borrower: v.borrower.toBase58(),
      offerCount: Number(v.offerCount),
      loanCount: Number(v.loanCount),
      stakePositionCount: Number(v.stakePositionCount),
      liquidLamports: v.liquidLamports.toString(),
      liquidSol: formatUnits(new BN(v.liquidLamports), 9),
      stakedLamports: v.stakedLamports.toString(),
      stakedSol: formatUnits(new BN(v.stakedLamports), 9),
      accountLamports: String(balance),
      outstandingLoans: Number(v.outstandingLoans),
      pendingLoanId: v.pendingLoanId === null ? null : Number(v.pendingLoanId),
      servicingOutstandingLamports: v.servicingOutstandingLamports.toString(),
      // Servicing basis (owner correction, Dec 27 2026): the vault's
      // ENTIRE collateral balance, accruing only while >= 1 loan is
      // active — one vault-level accrual, never per-loan.
      servicingBasisLamports: new BN(v.liquidLamports).add(new BN(v.stakedLamports)).toString(),
      servicingActive: Number(v.outstandingLoans) > 0,
      reputation: {
        loansTaken: Number(v.loansTaken),
        loansFullyRepaid: Number(v.loansFullyRepaid),
        loansShorted: Number(v.loansShorted),
        totalRepaid: v.totalRepaid.toString(),
        totalShortfall: v.totalShortfall.toString(),
      },
      stakePositions: positions
        .map(({ publicKey, account }) => ({
          address: publicKey.toBase58(),
          positionId: Number(account.positionId),
          stakeAccount: account.stakeAccount.toBase58(),
          principalLamports: account.principalLamports.toString(),
          state: statusName(account.state),
        }))
        .sort((a, b) => a.positionId - b.positionId),
    };
  }

  async function listOffers(address) {
    const vaultPk = requirePubkey(address, "vault address");
    const v = await fetchVault(vaultPk);
    const out = [];
    for (let i = 0; i < Number(v.offerCount); i++) {
      try {
        const o = await program.account.offer.fetch(offerPda(vaultPk, i));
        const info = await mintInfo(o.currencyMint);
        const amount = new BN(o.amount);
        out.push({
          offerId: i,
          vault: vaultPk.toBase58(),
          currencyMint: info.address,
          currencyDecimals: info.decimals,
          amount: amount.toString(),
          amountFormatted: formatUnits(amount, info.decimals),
          rateBps: Number(o.rateBps),
          lockoutYears: Number(o.lockoutYears),
          expiresAt: Number(o.expiresAt),
          open: o.open,
        });
      } catch { /* offer slot unreadable; skip */ }
    }
    return out;
  }

  async function listLoans(address) {
    const vaultPk = requirePubkey(address, "vault address");
    const v = await fetchVault(vaultPk);
    const out = [];
    for (let i = 0; i < Number(v.loanCount); i++) {
      const l = await program.account.loan.fetch(loanPda(vaultPk, i));
      out.push(loanView(l, vaultPk, i));
    }
    return out;
  }

  async function getLoan(address, loanId) {
    const vaultPk = requirePubkey(address, "vault address");
    const id = requireNonNegativeInt(loanId, "loanId");
    const v = await fetchVault(vaultPk);
    if (id >= Number(v.loanCount)) {
      throw new Error(`loan ${id} does not exist on vault ${vaultPk.toBase58()} (loanCount is ${Number(v.loanCount)})`);
    }
    const l = await program.account.loan.fetch(loanPda(vaultPk, id));
    return loanView(l, vaultPk, id);
  }

  async function getRate(mintAddress) {
    const mint = requirePubkey(mintAddress, "mint");
    const ratePk = ratePda(mint);
    try {
      const r = await program.account.rate.fetch(ratePk);
      return {
        mint: mint.toBase58(),
        rateAccount: ratePk.toBase58(),
        microLamportsPerWholeToken: r.microLamportsPerWholeToken.toString(),
        lamportsPerWholeToken: formatUnits(new BN(r.microLamportsPerWholeToken), 6),
        note: "Mock adapter rate (devnet). The mainnet route is Jupiter; this account is the documented interface seam.",
      };
    } catch {
      throw new Error(`no mock rate set for mint ${mint.toBase58()} (rate account ${ratePk.toBase58()} not found)`);
    }
  }

  // ---- borrower reputation (profile layer reads) ---------------------------
  // A borrower's vault is the PDA derived from their pubkey, and the vault
  // account carries the public reputation counters. No vault -> no rep yet.

  async function getBorrowerRep(address) {
    const borrowerPk = requirePubkey(address, "address");
    const vault = vaultPda(borrowerPk);
    try {
      const v = await fetchVault(vault);
      const reputation = {
        loansTaken: Number(v.loansTaken),
        loansFullyRepaid: Number(v.loansFullyRepaid),
        loansShorted: Number(v.loansShorted),
        totalRepaid: v.totalRepaid.toString(),
        totalShortfall: v.totalShortfall.toString(),
      };
      return {
        reputation,
        reputationAvailable: true,
        vaults: [{ address: vault.toBase58(), reputation }],
      };
    } catch {
      return {
        reputation: null,
        reputationAvailable: false,
        vaults: [],
        reputationNote: "This wallet has no Pristine Sol vault yet, so there is no on-chain reputation to show.",
      };
    }
  }

  // ---- transaction builders --------------------------------------------------
  // Payload shape: { programId, method, feePayer, recentBlockhash,
  // transaction: "<base64 unsigned legacy tx>", description, warnings }

  async function payload(method, tx, feePayer, description, warnings = []) {
    tx.feePayer = feePayer;
    const { blockhash } = await connection.getLatestBlockhash();
    tx.recentBlockhash = blockhash;
    return {
      programId: programPk.toBase58(),
      method,
      feePayer: feePayer.toBase58(),
      recentBlockhash: blockhash,
      transaction: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"),
      description,
      warnings,
    };
  }

  async function buildCreateVault({ borrower } = {}) {
    const borrowerPk = requirePubkey(borrower, "borrower");
    const vault = vaultPda(borrowerPk);
    const tx = await program.methods
      .createVault()
      .accounts({ vault, borrower: borrowerPk, systemProgram: SystemProgram.programId })
      .transaction();
    return payload("createVault", tx, borrowerPk,
      `Create a Pristine Sol vault for borrower ${borrowerPk.toBase58()} at ${vault.toBase58()}. One vault per borrower.`);
  }

  async function buildDeposit({ borrower, amountSol } = {}) {
    const borrowerPk = requirePubkey(borrower, "borrower");
    const vault = vaultPda(borrowerPk);
    const v = await fetchVault(vault);
    const p = await fetchProtocol();
    const lamports = parseDecimalAmount(String(amountSol), 9, "amountSol");
    if (lamports.isZero()) throw new Error("amountSol must be greater than zero");
    const posId = Number(v.stakePositionCount);
    const tx = await program.methods
      .deposit(lamports)
      .accounts({
        protocol: protocolPda,
        vault,
        borrower: borrowerPk,
        stakePosition: stakePosPda(vault, posId),
        stakeAccount: stakeAcctPda(vault, posId),
        validatorVote: p.validatorVote,
        rent: SYSVAR_RENT_PUBKEY,
        clock: SYSVAR_CLOCK_PUBKEY,
        stakeHistory: STAKE_HISTORY,
        stakeConfig: STAKE_CONFIG,
        stakeProgram: STAKE_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .transaction();
    return payload("deposit", tx, borrowerPk,
      `Deposit ${amountSol} SOL of collateral into vault ${vault.toBase58()}. Whole 1-SOL tranches of the post-deposit balance are delegated to the protocol validator in the same instruction.`,
      ["A stake tranche is funded out of THIS deposit; a tranche that would need lamports already sitting in the vault is deferred to a later deposit."]);
  }

  async function buildPostOffer({ borrower, currencyMint, amount, rateBps, lockoutYears, expiresAt } = {}) {
    const borrowerPk = requirePubkey(borrower, "borrower");
    const mint = requirePubkey(currencyMint, "currencyMint");
    const vault = vaultPda(borrowerPk);
    const v = await fetchVault(vault);
    const amountBn = requireBaseUnits(amount, "amount");
    if (amountBn.isZero()) throw new Error("amount must be greater than zero");
    const rate = requireNonNegativeInt(rateBps, "rateBps");
    if (rate > 10000) throw new Error(`rateBps must be <= 10000 (100%), got: ${rateBps}`);
    const years = requireNonNegativeInt(lockoutYears, "lockoutYears");
    if (years > 100) throw new Error(`lockoutYears must be <= 100 (the on-chain sanity cap), got: ${lockoutYears}`);
    const exp = expiresAt === undefined ? 0 : requireNonNegativeInt(expiresAt, "expiresAt");
    const offerId = Number(v.offerCount);
    const tx = await program.methods
      .postOffer(mint, amountBn, rate, years, new BN(exp))
      .accounts({ vault, offer: offerPda(vault, offerId), borrower: borrowerPk, systemProgram: SystemProgram.programId })
      .transaction();
    const info = await mintInfo(mint);
    return payload("postOffer", tx, borrowerPk,
      `Borrower posts terms (offer ${offerId} on vault ${vault.toBase58()}): borrow ${formatUnits(amountBn, info.decimals)} of mint ${mint.toBase58()} at ${rate} bps for a ${years}-year lockout. Terms are always borrower-set; lenders fund them or pass.`);
  }

  async function buildFundOffer({ vault, offerId, lender, lenderToken, borrowerToken, feeToken } = {}) {
    const vaultPk = requirePubkey(vault, "vault");
    const lenderPk = requirePubkey(lender, "lender");
    const id = requireNonNegativeInt(offerId, "offerId");
    const v = await fetchVault(vaultPk);
    const p = await fetchProtocol();
    let o;
    try {
      o = await program.account.offer.fetch(offerPda(vaultPk, id));
    } catch {
      throw new Error(`offer ${id} does not exist on vault ${vaultPk.toBase58()}`);
    }
    if (!o.open) throw new Error(`offer ${id} is not open on vault ${vaultPk.toBase58()} (already funded or cancelled)`);
    const mint = o.currencyMint;
    const loanId = Number(v.loanCount);
    const tx = await program.methods
      .fundOffer()
      .accounts({
        protocol: protocolPda,
        vault: vaultPk,
        offer: offerPda(vaultPk, id),
        loan: loanPda(vaultPk, loanId),
        lender: lenderPk,
        mint,
        lenderToken: lenderToken ? requirePubkey(lenderToken, "lenderToken") : ata(mint, lenderPk),
        borrowerAccount: v.borrower,
        borrowerToken: borrowerToken ? requirePubkey(borrowerToken, "borrowerToken") : ata(mint, v.borrower),
        feeRecipientAccount: p.feeRecipient,
        feeToken: feeToken ? requirePubkey(feeToken, "feeToken") : ata(mint, p.feeRecipient),
        rate: ratePda(mint),
        clock: SYSVAR_CLOCK_PUBKEY,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .transaction();
    return payload("fundOffer", tx, lenderPk,
      `Fund offer ${id} on vault ${vaultPk.toBase58()}: the lender disburses the posted amount and loan ${loanId} is created with the claim held by ${lenderPk.toBase58()}; the borrower receives the amount net of the origination fee.`,
      ["The origination fee (0.5% of the amount) is netted out of the funding as it passes through: the fee recipient receives the fee and the borrower receives amount − fee, in the same transaction. The borrower needs no delegate approval and pays nothing separately. The loan's principal (the repayment obligation) stays the full posted amount."]);
  }

  async function buildRepay({ vault, loanId, payer, amount, payerToken, holderToken } = {}) {
    const vaultPk = requirePubkey(vault, "vault");
    const payerPk = requirePubkey(payer, "payer");
    const loan = await getLoan(vaultPk.toBase58(), loanId);
    if (loan.status !== "Active") throw new Error(`loan ${loan.loanId} is ${loan.status}, not Active — nothing to repay`);
    const amountBn = requireBaseUnits(amount, "amount");
    if (amountBn.isZero()) throw new Error("amount must be greater than zero");
    const mint = new PublicKey(loan.currencyMint);
    const p = await fetchProtocol();
    const tx = await program.methods
      .repay(amountBn)
      .accounts({
        protocol: protocolPda,
        vault: vaultPk,
        loan: loanPda(vaultPk, loan.loanId),
        payer: payerPk,
        payerToken: payerToken ? requirePubkey(payerToken, "payerToken") : ata(mint, payerPk),
        holderToken: holderToken ? requirePubkey(holderToken, "holderToken") : ata(mint, new PublicKey(loan.holder)),
        feeRecipient: p.feeRecipient,
        clock: SYSVAR_CLOCK_PUBKEY,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .transaction();
    return payload("repay", tx, payerPk,
      `Repay ${formatUnits(amountBn, loan.currencyDecimals)} of loan ${loan.loanId} on vault ${vaultPk.toBase58()} to the current claim holder ${loan.holder}. Interest settles first, then principal. Accrued servicing is drawn from the vault's collateral in the same instruction.`);
  }

  async function buildTransferClaim({ vault, loanId, holder, newHolder } = {}) {
    const vaultPk = requirePubkey(vault, "vault");
    const holderPk = requirePubkey(holder, "holder");
    const newHolderPk = requirePubkey(newHolder, "newHolder");
    const loan = await getLoan(vaultPk.toBase58(), loanId);
    if (loan.holder !== holderPk.toBase58()) {
      throw new Error(`loan ${loan.loanId} is held by ${loan.holder}, not ${holderPk.toBase58()} — only the current holder can transfer it`);
    }
    const tx = await program.methods
      .transferClaim(newHolderPk)
      .accounts({
        protocol: protocolPda,
        vault: vaultPk,
        loan: loanPda(vaultPk, loan.loanId),
        holder: holderPk,
        clock: SYSVAR_CLOCK_PUBKEY,
      })
      .transaction();
    return payload("transferClaim", tx, holderPk,
      `Transfer the claim on loan ${loan.loanId} (vault ${vaultPk.toBase58()}) from ${holderPk.toBase58()} to ${newHolderPk.toBase58()}.`,
      ["Transfers are free and move the claim whole: no fee is taken, the claim's outstanding balance and priority rank arrive unchanged, and no new claim is created. Total claims against the vault are unchanged."]);
  }

  async function buildSurrender({ vault, loanId, holder, ask, holderToken } = {}) {
    const vaultPk = requirePubkey(vault, "vault");
    const holderPk = requirePubkey(holder, "holder");
    const loan = await getLoan(vaultPk.toBase58(), loanId);
    if (loan.holder !== holderPk.toBase58()) {
      throw new Error(`loan ${loan.loanId} is held by ${loan.holder}, not ${holderPk.toBase58()} — only the current holder can surrender it`);
    }
    if (loan.status !== "Active") throw new Error(`loan ${loan.loanId} is ${loan.status}, not Active`);
    const now = Math.floor(Date.now() / 1000);
    const warnings = [
      "Surrender IS the enforcement call: presenting the claim runs the senior-first waterfall. Seniors are paid in full before the surrendering holder's own ask; claims junior to yours are untouched.",
      "If the vault's liquid SOL cannot cover the waterfall but stake is still delegated, the surrender PENDS instead: deactivate the stake, wait out the cooldown epoch, collect, then complete the surrender.",
    ];
    if (now < loan.unlockTime) {
      warnings.unshift(
        `LOCKOUT ACTIVE: this claim's own lockout runs until ${loan.unlockTime} (${new Date(loan.unlockTime * 1000).toISOString()}). The program will REFUSE the surrender before that time — the transaction will revert if sent now.`
      );
    }
    const askBn = ask === undefined ? new BN(0) : requireBaseUnits(ask, "ask");
    // Seniors: every active claim ranked ahead of the caller, ascending.
    const all = await listLoans(vaultPk.toBase58());
    const callerKey = [BigInt(loan.rank), BigInt(loan.loanId)];
    const seniors = all
      .filter((l) => l.status === "Active" && l.loanId !== loan.loanId)
      .filter((l) => {
        const k = [BigInt(l.rank), BigInt(l.loanId)];
        return k[0] < callerKey[0] || (k[0] === callerKey[0] && k[1] < callerKey[1]);
      })
      .sort((a, b) => {
        const ka = [BigInt(a.rank), BigInt(a.loanId)];
        const kb = [BigInt(b.rank), BigInt(b.loanId)];
        return ka[0] === kb[0] ? Number(ka[1] - kb[1]) : ka[0] < kb[0] ? -1 : 1;
      });
    const remainingAccounts = [];
    for (const s of seniors) {
      const sMint = new PublicKey(s.currencyMint);
      remainingAccounts.push(
        { pubkey: loanPda(vaultPk, s.loanId), isWritable: true, isSigner: false },
        { pubkey: ata(sMint, new PublicKey(s.holder)), isWritable: true, isSigner: false },
        { pubkey: ratePda(sMint), isWritable: false, isSigner: false },
        { pubkey: holdingsPda(sMint), isWritable: true, isSigner: false }
      );
    }
    const mint = new PublicKey(loan.currencyMint);
    const tx = await program.methods
      .surrenderClaim(askBn)
      .accounts({
        protocol: protocolPda,
        vault: vaultPk,
        loan: loanPda(vaultPk, loan.loanId),
        holder: holderPk,
        holderToken: holderToken ? requirePubkey(holderToken, "holderToken") : ata(mint, holderPk),
        adapter: adapterPda,
        adapterSink: adapterSinkPda,
        adapterHoldings: holdingsPda(mint),
        rate: ratePda(mint),
        clock: SYSVAR_CLOCK_PUBKEY,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .remainingAccounts(remainingAccounts)
      .transaction();
    return payload("surrenderClaim", tx, holderPk,
      `Surrender the claim on loan ${loan.loanId} (vault ${vaultPk.toBase58()})${askBn.isZero() ? " for the full claim" : ` for ${formatUnits(askBn, loan.currencyDecimals)}`}, with ${seniors.length} senior claim(s) paid first.`,
      warnings);
  }

  return {
    connection,
    program,
    programId: programPk,
    protocolPda,
    adapterPda,
    adapterSinkPda,
    vaultPda,
    loanPda,
    protocolInfo,
    listVaults,
    vaultDetail,
    listOffers,
    listLoans,
    getLoan,
    getFees,
    getRate,
    getBorrowerRep,
    buildCreateVault,
    buildDeposit,
    buildPostOffer,
    buildFundOffer,
    buildRepay,
    buildTransferClaim,
    buildSurrender,
  };
}
