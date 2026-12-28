// Servicing vault-basis regression suite (owner correction, Dec 27
// 2026) — NEW file. Locks in the corrected servicing design: ONE
// vault-level accrual at 0.1%/yr on the borrower's ENTIRE collateral
// balance (liquid + staked), accruing only while >= 1 loan is active.
// Supersedes the per-loan principal-at-funding basis (and Phase 2 fix
// 11b's pro-rata scaling of it). Harness adapted from
// tests/panel-fixes.litesvm.ts.
import * as anchor from "@coral-xyz/anchor";
import { Program, BN } from "@coral-xyz/anchor";
import { LiteSVM, Clock, EpochSchedule } from "litesvm";
import {
  PublicKey,
  Keypair,
  SystemProgram,
  SYSVAR_RENT_PUBKEY,
  SYSVAR_CLOCK_PUBKEY,
  LAMPORTS_PER_SOL,
  Transaction,
  VoteProgram,
} from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  MINT_SIZE,
  AccountLayout,
  createInitializeMintInstruction,
  createMintToInstruction,
  createApproveInstruction,
  createAssociatedTokenAccountInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { assert } from "chai";
import { readFileSync } from "fs";
const idl = JSON.parse(readFileSync("target/idl/pristine_sol.json", "utf-8"));

const PROGRAM_ID = new PublicKey("3saBUgv18krHGNgKE149rBLemQp1c5YgeRUx9NjfuSuN");
const SLOTS_PER_EPOCH = 64n;
const STAKE_HISTORY = new PublicKey("SysvarStakeHistory1111111111111111111111111");
const STAKE_CONFIG = new PublicKey("StakeConfig11111111111111111111111111111111");
const STAKE_PROGRAM_ID = new PublicKey("Stake11111111111111111111111111111111111111");
const RATE_MICRO = new BN("10000000000000"); // 1 tUSD = 0.01 SOL

describe("servicing: vault-level basis (owner correction, litesvm)", () => {
  let svm: LiteSVM;
  let provider: any;
  let program: Program<any>;
  let conn: any;
  let payer: Keypair;
  let protocolPda: PublicKey;
  let adapterPda: PublicKey;
  let adapterSinkPda: PublicKey;
  let programdataPda: PublicKey;
  let validatorVote: PublicKey;
  let mint: PublicKey;
  let ratePda: PublicKey;
  let holdingsAta: PublicKey;
  const feeRecipient = Keypair.generate();
  let feeRecipientAta: PublicKey;
  const lender = Keypair.generate();
  let lenderAta: PublicKey;

  const pda = (seeds: (Buffer | Uint8Array)[]) =>
    PublicKey.findProgramAddressSync(seeds, PROGRAM_ID)[0];
  const vaultPda = (b: PublicKey) => pda([Buffer.from("vault"), b.toBuffer()]);
  const offerPda = (v: PublicKey, id: number) =>
    pda([Buffer.from("offer"), v.toBuffer(), new BN(id).toArrayLike(Buffer, "le", 8)]);
  const loanPda = (v: PublicKey, id: number) =>
    pda([Buffer.from("loan"), v.toBuffer(), new BN(id).toArrayLike(Buffer, "le", 8)]);
  const stakePosPda = (v: PublicKey, id: number) =>
    pda([Buffer.from("stake_pos"), v.toBuffer(), new BN(id).toArrayLike(Buffer, "le", 8)]);
  const stakeAcctPda = (v: PublicKey, id: number) =>
    pda([Buffer.from("stake_acct"), v.toBuffer(), new BN(id).toArrayLike(Buffer, "le", 8)]);
  const indexPda = (v: PublicKey) => pda([Buffer.from("claim_index"), v.toBuffer()]);
  const ratePdaFor = (m: PublicKey) => pda([Buffer.from("rate"), m.toBuffer()]);
  const holdingsPdaFor = (m: PublicKey) => pda([Buffer.from("adapter_holdings"), m.toBuffer()]);

  async function fundSol(to: PublicKey, sol: number) {
    const tx = new Transaction().add(
      SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: to, lamports: Math.round(sol * LAMPORTS_PER_SOL) })
    );
    await provider.sendAndConfirm(tx);
  }
  async function tokenBal(ata: PublicKey): Promise<bigint> {
    const info = await conn.getAccountInfo(ata);
    return AccountLayout.decode(info.data).amount;
  }
  async function createAtaFor(m: PublicKey, owner: PublicKey): Promise<PublicKey> {
    const ata = getAssociatedTokenAddressSync(m, owner);
    const tx = new Transaction().add(createAssociatedTokenAccountInstruction(payer.publicKey, ata, owner, m));
    await provider.sendAndConfirm(tx);
    return ata;
  }
  async function createAta(owner: PublicKey) { return createAtaFor(mint, owner); }
  async function mintToFor(m: PublicKey, ata: PublicKey, amount: bigint) {
    const tx = new Transaction().add(createMintToInstruction(m, ata, payer.publicKey, amount));
    await provider.sendAndConfirm(tx);
  }
  async function mintTokens(ata: PublicKey, amount: bigint) { return mintToFor(mint, ata, amount); }
  async function approve(owner: Keypair, ata: PublicKey, delegate: PublicKey, amount: bigint) {
    const tx = new Transaction().add(createApproveInstruction(ata, delegate, owner.publicKey, amount));
    await provider.sendAndConfirm(tx, [owner]);
  }
  async function createMint(decimals: number): Promise<PublicKey> {
    const kp = Keypair.generate();
    const rent = await conn.getMinimumBalanceForRentExemption(MINT_SIZE);
    const tx = new Transaction().add(
      SystemProgram.createAccount({ fromPubkey: payer.publicKey, newAccountPubkey: kp.publicKey, space: MINT_SIZE, lamports: rent, programId: TOKEN_PROGRAM_ID }),
      createInitializeMintInstruction(kp.publicKey, decimals, payer.publicKey, null)
    );
    await provider.sendAndConfirm(tx, [kp]);
    return kp.publicKey;
  }
  async function makeBorrower(sol: number) {
    const kp = Keypair.generate();
    await fundSol(kp.publicKey, sol);
    await program.methods.createVault()
      .accounts({ vault: vaultPda(kp.publicKey), borrower: kp.publicKey, systemProgram: SystemProgram.programId })
      .signers([kp]).rpc();
    const ata = await createAta(kp.publicKey);
    return { kp, vault: vaultPda(kp.publicKey), ata };
  }
  async function deposit(b: { kp: Keypair; vault: PublicKey }, sol: number) {
    const v: any = await program.account.vault.fetch(b.vault);
    const posId = v.stakePositionCount as number;
    await program.methods.deposit(new BN(Math.round(sol * LAMPORTS_PER_SOL)))
      .accounts({
        protocol: protocolPda, vault: b.vault, borrower: b.kp.publicKey,
        stakePosition: stakePosPda(b.vault, posId), stakeAccount: stakeAcctPda(b.vault, posId),
        validatorVote, rent: SYSVAR_RENT_PUBKEY, clock: SYSVAR_CLOCK_PUBKEY,
        stakeHistory: STAKE_HISTORY, stakeConfig: STAKE_CONFIG, stakeProgram: STAKE_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      }).signers([b.kp]).rpc();
  }
  async function postAndFundOn(
    b: { kp: Keypair; vault: PublicKey },
    m: PublicKey, borrowerAta: PublicKey, lenderAtaM: PublicKey, feeAtaM: PublicKey,
    amountUnits: number, rateBps: number, lockoutYears: number
  ): Promise<PublicKey> {
    const v: any = await program.account.vault.fetch(b.vault);
    const offer = offerPda(b.vault, v.offerCount as number);
    const loan = loanPda(b.vault, v.loanCount as number);
    await program.methods.postOffer(m, new BN(amountUnits), rateBps, lockoutYears, new BN(0))
      .accounts({ vault: b.vault, offer, borrower: b.kp.publicKey, systemProgram: SystemProgram.programId })
      .signers([b.kp]).rpc();
    // No borrower delegate approval: origination is netted from the funding.
    await program.methods.fundOffer()
      .accounts({
        protocol: protocolPda, vault: b.vault, offer, loan, lender: lender.publicKey, mint: m,
        lenderToken: lenderAtaM, borrowerAccount: b.kp.publicKey, borrowerToken: borrowerAta,
        feeRecipientAccount: feeRecipient.publicKey, feeToken: feeAtaM, rate: ratePdaFor(m),
        clock: SYSVAR_CLOCK_PUBKEY, tokenProgram: TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId,
      }).signers([lender]).rpc();
    return loan;
  }
  async function postAndFund(b: any, amountUnits: number, rateBps: number, lockoutYears: number) {
    return postAndFundOn(b, mint, b.ata, lenderAta, feeRecipientAta, amountUnits, rateBps, lockoutYears);
  }
  function surrenderAccounts() {
    return {
      protocol: protocolPda, adapter: adapterPda, adapterSink: adapterSinkPda,
      adapterHoldings: holdingsAta, rate: ratePda, holderToken: lenderAta,
      clock: SYSVAR_CLOCK_PUBKEY, tokenProgram: TOKEN_PROGRAM_ID,
    };
  }
  function quad(loan: PublicKey) {
    return [
      { pubkey: loan, isWritable: true, isSigner: false },
      { pubkey: lenderAta, isWritable: true, isSigner: false },
      { pubkey: ratePda, isWritable: false, isSigner: false },
      { pubkey: holdingsAta, isWritable: true, isSigner: false },
    ];
  }
  async function expectError(p: Promise<any>, code: string) {
    try {
      await p;
      assert.fail(`expected error ${code}`);
    } catch (e: any) {
      const logs: string[] = e.logs ?? e.simulationResponse?.logs ?? [];
      const msg = e.toString() + "\n" + logs.join("\n");
      assert.include(msg, code, `expected ${code}, got: ${msg.slice(0, 600)}`);
    }
  }
  async function advanceClockSeconds(n: number) {
    const c = svm.getClock();
    svm.setClock(new Clock(c.slot, c.epochStartTimestamp, c.epoch, c.leaderScheduleEpoch, c.unixTimestamp + BigInt(n)));
  }

  before(async () => {
    svm = new LiteSVM();
    svm.addProgramFromFile(PROGRAM_ID, "target/deploy/pristine_sol.so");
    svm.setEpochSchedule(new EpochSchedule(SLOTS_PER_EPOCH, SLOTS_PER_EPOCH, false, 0n, 0n));
    const startTs = BigInt(Math.floor(Date.now() / 1000));
    svm.setClock(new Clock(0n, startTs, 0n, 1n, startTs));
    payer = Keypair.generate();
    svm.airdrop(payer.publicKey, 100_000_000_000_000n);
    conn = {
      getAccountInfo: async (pk: PublicKey) => {
        const a = svm.getAccount(pk);
        if (!a) return null;
        return { lamports: Number(a.lamports), owner: a.owner, executable: a.executable, data: Buffer.from(a.data), rentEpoch: 0 };
      },
      getAccountInfoAndContext: async (pk: PublicKey) => ({ context: { slot: Number(svm.getClock().slot) }, value: await conn.getAccountInfo(pk) }),
      getLatestBlockhash: async () => ({ blockhash: svm.latestBlockhash(), lastValidBlockHeight: 0n }),
      getMinimumBalanceForRentExemption: async (len: number) => Number(svm.minimumBalanceForRentExemption(BigInt(len))),
    };
    async function sendAndConfirm(tx: Transaction, signers: Keypair[] = []) {
      svm.expireBlockhash();
      tx.feePayer = tx.feePayer ?? payer.publicKey;
      tx.recentBlockhash = svm.latestBlockhash();
      const all = [payer, ...signers.filter((s) => !s.publicKey.equals(payer.publicKey))];
      tx.sign(...all);
      const res: any = svm.sendTransaction(tx);
      const err = typeof res.err === "function" ? res.err() : res.err;
      if (err !== null && err !== undefined) {
        const meta = typeof res.meta === "function" ? res.meta() : res;
        const logs: string[] = meta && meta.logs ? meta.logs() : [];
        const e: any = new Error("tx failed: " + JSON.stringify(err) + " | logs: " + logs.slice(-5).join(" | "));
        e.logs = logs;
        throw e;
      }
      return "litesvm";
    }
    provider = {
      connection: conn,
      wallet: { publicKey: payer.publicKey, payer, signTransaction: async (t: Transaction) => { t.sign(payer); return t; }, signAllTransactions: async (ts: Transaction[]) => ts },
      publicKey: payer.publicKey, sendAndConfirm, send: sendAndConfirm,
    };
    anchor.setProvider(provider);
    program = new Program(idl, provider);
    protocolPda = pda([Buffer.from("protocol")]);
    adapterPda = pda([Buffer.from("adapter")]);
    adapterSinkPda = pda([Buffer.from("adapter_sink")]);
    programdataPda = PublicKey.findProgramAddressSync(
      [PROGRAM_ID.toBuffer()],
      new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111")
    )[0];
    const node = Keypair.generate();
    const voteKp = Keypair.generate();
    const voteTx = VoteProgram.createAccount({
      fromPubkey: payer.publicKey, votePubkey: voteKp.publicKey,
      voteInit: { nodePubkey: node.publicKey, authorizedVoter: node.publicKey, authorizedWithdrawer: node.publicKey, commission: 0 },
      lamports: Number(svm.minimumBalanceForRentExemption(BigInt(VoteProgram.space))), space: VoteProgram.space,
    });
    await provider.sendAndConfirm(voteTx, [voteKp, node]);
    validatorVote = voteKp.publicKey;
    mint = await createMint(6);
    ratePda = ratePdaFor(mint);
    await program.methods.initializeProtocol(feeRecipient.publicKey, validatorVote)
      .accounts({ protocol: protocolPda, authority: payer.publicKey, systemProgram: SystemProgram.programId }).rpc();
    await program.methods.initializeAdapter()
      .accounts({ adapter: adapterPda, authority: payer.publicKey, systemProgram: SystemProgram.programId }).rpc();
    holdingsAta = holdingsPdaFor(mint);
    await program.methods.initAdapterHoldings()
      .accounts({ adapter: adapterPda, mint, holdings: holdingsAta, authority: payer.publicKey, tokenProgram: TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId }).rpc();
    await program.methods.setRate(RATE_MICRO)
      .accounts({ adapter: adapterPda, mint, rate: ratePda, authority: payer.publicKey, systemProgram: SystemProgram.programId }).rpc();
    feeRecipientAta = await createAta(feeRecipient.publicKey);
    lenderAta = await createAta(lender.publicKey);
    await fundSol(lender.publicKey, 5);
    await fundSol(feeRecipient.publicKey, 1);
    await mintTokens(lenderAta, 1_000_000_000_000n);
    await mintTokens(holdingsAta, 1_000_000_000_000n);
  });

  // ---- shared helpers for this suite --------------------------------
  const DAY30 = 30 * 24 * 3600;
  // On-chain formula: ceil(basis * servicing_bps * elapsed /
  // (10_000 * 31_536_000)) with servicing_bps = 10 (0.1%/yr, the cap).
  const expectedServicing = (basisLamports: bigint, secs: number): bigint => {
    const num = basisLamports * 10n * BigInt(secs);
    const den = 10_000n * 31_536_000n;
    return num === 0n ? 0n : 1n + (num - 1n) / den;
  };
  async function vaultOf(b: { vault: PublicKey }): Promise<any> {
    return program.account.vault.fetch(b.vault);
  }
  async function totalCollateral(b: { vault: PublicKey }): Promise<bigint> {
    const v = await vaultOf(b);
    return BigInt(v.liquidLamports.toString()) + BigInt(v.stakedLamports.toString());
  }
  // A transfer checkpoints the vault accrual without settling it.
  async function touchViaTransfer(b: { vault: PublicKey }, loan: PublicKey) {
    const dest = Keypair.generate();
    await program.methods.transferClaim(dest.publicKey)
      .accounts({ protocol: protocolPda, vault: b.vault, loan, holder: lender.publicKey, clock: SYSVAR_CLOCK_PUBKEY })
      .signers([lender]).rpc();
    // transfer back so later steps still find the lender as holder
    await program.methods.transferClaim(lender.publicKey)
      .accounts({ protocol: protocolPda, vault: b.vault, loan, holder: dest.publicKey, clock: SYSVAR_CLOCK_PUBKEY })
      .signers([dest]).rpc();
  }
  async function repayCall(b: any, loan: PublicKey, amount: number) {
    await program.methods.repay(new BN(amount))
      .accounts({
        protocol: protocolPda, vault: b.vault, loan, payer: b.kp.publicKey,
        payerToken: b.ata, holderToken: lenderAta, feeRecipient: feeRecipient.publicKey,
        clock: SYSVAR_CLOCK_PUBKEY, tokenProgram: TOKEN_PROGRAM_ID,
      }).signers([b.kp]).rpc();
  }

  it("(a) accrual starts at first funding — zero before, despite deposits sitting in the vault", async () => {
    const b = await makeBorrower(3);
    await deposit(b, 0.5);
    await advanceClockSeconds(DAY30);
    // A deposit touch checkpoints the accrual: with no loan ever
    // funded, a month of idle collateral accrues NOTHING.
    await deposit(b, 0.01);
    let v = await vaultOf(b);
    assert.equal(v.servicingOutstandingLamports.toNumber(), 0, "no active loan -> no servicing, however long collateral sat");
    assert.equal(await totalCollateral(b), 510_000_000n);
    // First funding starts the clock at the funding moment.
    const loan = await postAndFund(b, 10_000_000, 0, 0);
    await advanceClockSeconds(DAY30);
    const feeBefore = svm.getBalance(feeRecipient.publicKey);
    await repayCall(b, loan, 1_000_000);
    const feeGain = svm.getBalance(feeRecipient.publicKey) - feeBefore;
    assert.equal(
      feeGain.toString(),
      expectedServicing(510_000_000n, DAY30).toString(),
      "one month on the ENTIRE 0.51 SOL collateral, counted from funding only"
    );
    v = await vaultOf(b);
    assert.equal(v.servicingOutstandingLamports.toNumber(), 0, "settled in full at the repay touch");
  });

  it("(b) accrual stops when the last loan closes — no further servicing accrues or is collected", async () => {
    const b = await makeBorrower(3);
    await deposit(b, 0.5);
    const loan = await postAndFund(b, 10_000_000, 0, 0);
    await advanceClockSeconds(DAY30);
    await mintTokens(b.ata, 1_000_000n); // cover the repayment shortfall left by the origination fee netted out of the funding
    const feeBefore = svm.getBalance(feeRecipient.publicKey);
    await repayCall(b, loan, 10_000_000); // full repayment closes the loan
    const feeGain = svm.getBalance(feeRecipient.publicKey) - feeBefore;
    assert.equal(
      feeGain.toString(),
      expectedServicing(500_000_000n, DAY30).toString(),
      "the final interval accrued up to the closing settlement (11a/11c at vault level)"
    );
    let v = await vaultOf(b);
    assert.equal(v.outstandingLoans.toNumber(), 0);
    assert.equal(v.servicingOutstandingLamports.toNumber(), 0);
    // Two more months pass; a deposit touch checkpoints — still zero.
    await advanceClockSeconds(2 * DAY30);
    await deposit(b, 0.01);
    v = await vaultOf(b);
    assert.equal(v.servicingOutstandingLamports.toNumber(), 0, "no active loan -> accrual stays stopped");
    // And withdrawal collects no servicing either.
    const feeBeforeW = svm.getBalance(feeRecipient.publicKey);
    await program.methods.withdraw(new BN(10_000_000))
      .accounts({ protocol: protocolPda, vault: b.vault, borrower: b.kp.publicKey, feeRecipient: feeRecipient.publicKey })
      .signers([b.kp]).rpc();
    assert.equal(svm.getBalance(feeRecipient.publicKey) - feeBeforeW, 0n, "nothing left to collect at withdrawal");
  });

  it("(c) two concurrent loans do NOT double-count vs one loan on the same collateral", async () => {
    const one = await makeBorrower(3);
    await deposit(one, 0.5);
    const loanA = await postAndFund(one, 10_000_000, 0, 0);
    const two = await makeBorrower(3);
    await deposit(two, 0.5);
    const loanB1 = await postAndFund(two, 10_000_000, 0, 0);
    await postAndFund(two, 10_000_000, 0, 0);
    await advanceClockSeconds(DAY30);
    await touchViaTransfer(one, loanA);
    await touchViaTransfer(two, loanB1); // ONE touch on ONE of the two loans
    const vOne = await vaultOf(one);
    const vTwo = await vaultOf(two);
    const expected = expectedServicing(500_000_000n, DAY30);
    assert.equal(vOne.servicingOutstandingLamports.toString(), expected.toString(), "one loan: one vault-level accrual");
    assert.equal(
      vTwo.servicingOutstandingLamports.toString(),
      expected.toString(),
      "two loans: the SAME single accrual — no stacking"
    );
  });

  it("(d) basis tracks collateral changes while a loan is active — deposit steps it up, collateral outflow steps it down", async () => {
    const b = await makeBorrower(3);
    await deposit(b, 0.3);
    const loan = await postAndFund(b, 20_000_000, 0, 0);
    await advanceClockSeconds(DAY30);
    // Step UP: the deposit checkpoints interval 1 at the old 0.3 SOL
    // basis, then the balance becomes 0.6 SOL.
    await deposit(b, 0.3);
    let v = await vaultOf(b);
    const interval1 = expectedServicing(300_000_000n, DAY30);
    assert.equal(v.servicingOutstandingLamports.toString(), interval1.toString(), "interval 1 priced on 0.3 SOL");
    await advanceClockSeconds(DAY30);
    await touchViaTransfer(b, loan);
    v = await vaultOf(b);
    assert.equal(
      v.servicingOutstandingLamports.toString(),
      (interval1 + expectedServicing(600_000_000n, DAY30)).toString(),
      "interval 2 priced on the stepped-up 0.6 SOL"
    );
    // Step DOWN: repay 10 tUSD FROM collateral — the vault sells 0.1
    // SOL (and the accrued servicing settles out of liquid first).
    await program.methods.repayFromCollateral(new BN(10_000_000), new BN(200_000_000))
      .accounts({
        protocol: protocolPda, vault: b.vault, loan, borrower: b.kp.publicKey,
        adapter: adapterPda, adapterSink: adapterSinkPda, adapterHoldings: holdingsAta,
        rate: ratePda, holderToken: lenderAta, feeRecipient: feeRecipient.publicKey,
        clock: SYSVAR_CLOCK_PUBKEY, tokenProgram: TOKEN_PROGRAM_ID,
      }).signers([b.kp]).rpc();
    v = await vaultOf(b);
    assert.equal(v.servicingOutstandingLamports.toNumber(), 0, "accrued servicing settled at the collateral repayment");
    const basisAfter = await totalCollateral(b);
    assert.isTrue(basisAfter < 600_000_000n, "collateral actually stepped down");
    await advanceClockSeconds(DAY30);
    await touchViaTransfer(b, loan);
    v = await vaultOf(b);
    assert.equal(
      v.servicingOutstandingLamports.toString(),
      expectedServicing(basisAfter, DAY30).toString(),
      "interval 3 priced on the stepped-down balance"
    );
    assert.isTrue(
      BigInt(v.servicingOutstandingLamports.toString()) < expectedServicing(600_000_000n, DAY30),
      "and strictly less than it would have accrued at the old balance"
    );
  });
});
