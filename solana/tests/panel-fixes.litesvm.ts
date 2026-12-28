// Panel-fix regression suite (Phase 2, Dec 27 2026) — NEW file; the
// existing suites are untouched. Each test names the panel finding /
// fix it locks in. Harness adapted from tests/pristine-sol.litesvm.ts.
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

describe("panel fixes (litesvm)", () => {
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

  it("fix 1/2: the claim index records loans in funding (priority) order", async () => {
    const b = await makeBorrower(3);
    await deposit(b, 0.3);
    await postAndFund(b, 10_000_000, 0, 0);
    await postAndFund(b, 10_000_000, 0, 0);
    await postAndFund(b, 10_000_000, 0, 0);
    const idx: any = await program.account.claimIndex.fetch(indexPda(b.vault));
    assert.deepEqual(idx.loanIds.map((x: any) => x.toNumber()), [0, 1, 2]);
    assert.equal(idx.vault.toBase58(), b.vault.toBase58());
  });

  it("fix 1: an omitted senior can no longer be skipped — surrender pends unpaid, completion pays in order", async () => {
    const b = await makeBorrower(3);
    await deposit(b, 0.9);
    const senior = await postAndFund(b, 30_000_000, 0, 0);
    const caller = await postAndFund(b, 20_000_000, 0, 0);
    const before = await tokenBal(lenderAta);
    // NO senior page at all: pre-fix this paid the caller in full alone.
    await program.methods.surrenderClaim(new BN(0))
      .accounts({ vault: b.vault, loan: caller, holder: lender.publicKey, ...surrenderAccounts() })
      .signers([lender]).rpc();
    assert.equal((await tokenBal(lenderAta)) - before, 0n, "nobody is paid while a senior is uncovered");
    let c: any = await program.account.loan.fetch(caller);
    assert.deepEqual(c.status, { pendingSurrender: {} });
    let v: any = await program.account.vault.fetch(b.vault);
    assert.equal(v.pendingCursor.toNumber(), 0);
    // A WRONG page (the caller itself is not the senior) is rejected.
    await expectError(
      program.methods.completeSurrender()
        .accounts({ vault: b.vault, loan: caller, crank: payer.publicKey, ...surrenderAccounts() })
        .remainingAccounts(quad(caller))
        .rpc(),
      "InvalidLoanAccount"
    );
    // The correct page completes: senior first, then the caller.
    await program.methods.completeSurrender()
      .accounts({ vault: b.vault, loan: caller, crank: payer.publicKey, ...surrenderAccounts() })
      .remainingAccounts(quad(senior))
      .rpc();
    assert.equal((await tokenBal(lenderAta)) - before, 50_000_000n);
    const s: any = await program.account.loan.fetch(senior);
    assert.deepEqual(s.status, { repaid: {} });
    c = await program.account.loan.fetch(caller);
    assert.deepEqual(c.status, { repaid: {} });
    v = await program.account.vault.fetch(b.vault);
    assert.equal(v.pendingLoanId, null);
  });

  it("fix 1/2: 16 seniors settle across pages of 5/5/6, in order, beyond the old ~13 ceiling", async () => {
    const b = await makeBorrower(5);
    await deposit(b, 0.3); // sub-tranche: all liquid
    const seniors: PublicKey[] = [];
    for (let i = 0; i < 16; i++) seniors.push(await postAndFund(b, 1_000_000, 0, 0));
    const caller = await postAndFund(b, 2_000_000, 0, 0);
    const before = await tokenBal(lenderAta);
    const page = (loans: PublicKey[]) => loans.flatMap((l) => quad(l));
    // Page 1 (seniors 0-4): settlement opens and pends at cursor 5.
    await program.methods.surrenderClaim(new BN(0))
      .accounts({ vault: b.vault, loan: caller, holder: lender.publicKey, ...surrenderAccounts() })
      .remainingAccounts(page(seniors.slice(0, 5)))
      .signers([lender]).rpc();
    assert.equal((await tokenBal(lenderAta)) - before, 5_000_000n, "first page paid exactly the first 5 seniors");
    let v: any = await program.account.vault.fetch(b.vault);
    assert.equal(v.pendingCursor.toNumber(), 5);
    const sixth: any = await program.account.loan.fetch(seniors[5]);
    assert.deepEqual(sixth.status, { active: {} }, "senior 6 not touched before its page");
    // Page 2 (seniors 5-9).
    await program.methods.completeSurrender()
      .accounts({ vault: b.vault, loan: caller, crank: payer.publicKey, ...surrenderAccounts() })
      .remainingAccounts(page(seniors.slice(5, 10)))
      .rpc();
    assert.equal((await tokenBal(lenderAta)) - before, 10_000_000n);
    v = await program.account.vault.fetch(b.vault);
    assert.equal(v.pendingCursor.toNumber(), 10);
    // Page 3 (seniors 10-15) is final: the caller settles in the same call.
    await program.methods.completeSurrender()
      .accounts({ vault: b.vault, loan: caller, crank: payer.publicKey, ...surrenderAccounts() })
      .remainingAccounts(page(seniors.slice(10, 16)))
      .rpc();
    assert.equal((await tokenBal(lenderAta)) - before, 18_000_000n, "16 seniors + caller paid in full, in order");
    for (const s of seniors) {
      const a: any = await program.account.loan.fetch(s);
      assert.deepEqual(a.status, { repaid: {} });
    }
    const c: any = await program.account.loan.fetch(caller);
    assert.deepEqual(c.status, { repaid: {} });
    v = await program.account.vault.fetch(b.vault);
    assert.equal(v.pendingLoanId, null);
    assert.equal(v.liquidLamports.toNumber(), 300_000_000 - 180_000_000, "18 tUSD at 0.01 SOL = 0.18 SOL spent");
  });

  it("fix 1: repay_from_collateral proves completeness against the index", async () => {
    const b = await makeBorrower(3);
    await deposit(b, 0.9);
    const senior = await postAndFund(b, 30_000_000, 0, 0);
    const junior = await postAndFund(b, 20_000_000, 0, 0);
    const rfc = (loan: PublicKey, remaining: any[]) =>
      program.methods.repayFromCollateral(new BN(20_000_000), new BN(300_000_000))
        .accounts({
          protocol: protocolPda, vault: b.vault, loan, borrower: b.kp.publicKey,
          adapter: adapterPda, adapterSink: adapterSinkPda, adapterHoldings: holdingsAta,
          rate: ratePda, holderToken: lenderAta, feeRecipient: feeRecipient.publicKey,
          clock: SYSVAR_CLOCK_PUBKEY, tokenProgram: TOKEN_PROGRAM_ID,
        })
        .remainingAccounts(remaining)
        .signers([b.kp]).rpc();
    // Omitted senior: hard error now (pre-fix this paid the junior).
    await expectError(rfc(junior, []), "InvalidLoanAccount");
    // Senior supplied but still Active: blocked as senior.
    await expectError(
      rfc(junior, [{ pubkey: senior, isWritable: false, isSigner: false }]),
      "SeniorStillActive"
    );
    // Repay the senior directly (borrower), then the junior may be paid
    // from collateral with the (now terminal) senior accounted for.
    await mintTokens(b.ata, 30_000_000n);
    await program.methods.repay(new BN(30_000_000))
      .accounts({
        protocol: protocolPda, vault: b.vault, loan: senior, payer: b.kp.publicKey,
        payerToken: b.ata, holderToken: lenderAta, feeRecipient: feeRecipient.publicKey,
        clock: SYSVAR_CLOCK_PUBKEY, tokenProgram: TOKEN_PROGRAM_ID,
      }).signers([b.kp]).rpc();
    const before = await tokenBal(lenderAta);
    await rfc(junior, [{ pubkey: senior, isWritable: false, isSigner: false }]);
    assert.equal((await tokenBal(lenderAta)) - before, 20_000_000n);
    const j: any = await program.account.loan.fetch(junior);
    assert.deepEqual(j.status, { repaid: {} });
  });

  it("fix 3: while a surrender pends, repay_from_collateral refuses (no draining ahead of the waterfall)", async () => {
    const b = await makeBorrower(3);
    await deposit(b, 0.9);
    const senior = await postAndFund(b, 30_000_000, 0, 0);
    const caller = await postAndFund(b, 20_000_000, 0, 0);
    // Open a paged settlement (empty page) so a surrender pends.
    await program.methods.surrenderClaim(new BN(0))
      .accounts({ vault: b.vault, loan: caller, holder: lender.publicKey, ...surrenderAccounts() })
      .signers([lender]).rpc();
    await expectError(
      program.methods.repayFromCollateral(new BN(30_000_000), new BN(400_000_000))
        .accounts({
          protocol: protocolPda, vault: b.vault, loan: senior, borrower: b.kp.publicKey,
          adapter: adapterPda, adapterSink: adapterSinkPda, adapterHoldings: holdingsAta,
          rate: ratePda, holderToken: lenderAta, feeRecipient: feeRecipient.publicKey,
          clock: SYSVAR_CLOCK_PUBKEY, tokenProgram: TOKEN_PROGRAM_ID,
        })
        .signers([b.kp]).rpc(),
      "PendingCallExists"
    );
  });

  it("fix 4: a gate-failing completion releases the pending slot instead of freezing the vault", async () => {
    const b = await makeBorrower(3);
    await deposit(b, 0.2); // exactly the senior's cost; caller recovers zero
    const senior = await postAndFund(b, 20_000_000, 0, 0);
    const caller = await postAndFund(b, 20_000_000, 0, 0);
    await program.methods.surrenderClaim(new BN(0))
      .accounts({ vault: b.vault, loan: caller, holder: lender.publicKey, ...surrenderAccounts() })
      .signers([lender]).rpc();
    let c: any = await program.account.loan.fetch(caller);
    assert.deepEqual(c.status, { pendingSurrender: {} });
    // Completion refuses to settle (gate) — and RELEASES the slot in the
    // same instruction (an error return would roll the release back, so
    // the refusal reports via the SurrenderCancelled event instead).
    // Pre-fix this path left the vault frozen in PendingSurrender.
    await program.methods.completeSurrender()
      .accounts({ vault: b.vault, loan: caller, crank: payer.publicKey, ...surrenderAccounts() })
      .remainingAccounts(quad(senior))
      .rpc();
    c = await program.account.loan.fetch(caller);
    assert.deepEqual(c.status, { active: {} });
    assert.equal(c.pendingAsk.toNumber(), 0);
    const s: any = await program.account.loan.fetch(senior);
    assert.deepEqual(s.status, { active: {} });
    const v: any = await program.account.vault.fetch(b.vault);
    assert.equal(v.pendingLoanId, null);
    assert.equal(v.pendingCursor.toNumber(), 0);
    // And the vault is NOT frozen: a fresh surrender opens right away.
    await program.methods.surrenderClaim(new BN(0))
      .accounts({ vault: b.vault, loan: caller, holder: lender.publicKey, ...surrenderAccounts() })
      .signers([lender]).rpc();
    c = await program.account.loan.fetch(caller);
    assert.deepEqual(c.status, { pendingSurrender: {} });
  });

  it("fix 5 (GPT H-06): a senior leg buying zero units stops the waterfall — senior intact, caller unpaid, resumable", async () => {
    const mintX = await createMint(0); // 10 lamports per unit
    const mintY = await createMint(6); // 1 lamport per unit
    for (const [m, micro] of [[mintX, new BN("10000000")], [mintY, new BN("1000000000000")]] as const) {
      await program.methods.initAdapterHoldings()
        .accounts({ adapter: adapterPda, mint: m, holdings: holdingsPdaFor(m), authority: payer.publicKey, tokenProgram: TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId }).rpc();
      await program.methods.setRate(micro)
        .accounts({ adapter: adapterPda, mint: m, rate: ratePdaFor(m), authority: payer.publicKey, systemProgram: SystemProgram.programId }).rpc();
    }
    const lenderX = await createAtaFor(mintX, lender.publicKey);
    const lenderY = await createAtaFor(mintY, lender.publicKey);
    const feeX = await createAtaFor(mintX, feeRecipient.publicKey);
    const feeY = await createAtaFor(mintY, feeRecipient.publicKey);
    await mintToFor(mintX, lenderX, 2_000_000n);
    await mintToFor(mintY, lenderY, 2_000_000n);
    await mintToFor(mintY, holdingsPdaFor(mintY), 1_000_000n);
    const b = await makeBorrower(1);
    const bX = await createAtaFor(mintX, b.kp.publicKey);
    const bY = await createAtaFor(mintY, b.kp.publicKey);
    await mintToFor(mintX, bX, 100_000n);
    await mintToFor(mintY, bY, 100_000n);
    await program.methods.deposit(new BN(9)) // exactly 9 lamports of liquid
      .accounts({
        protocol: protocolPda, vault: b.vault, borrower: b.kp.publicKey,
        stakePosition: stakePosPda(b.vault, 0), stakeAccount: stakeAcctPda(b.vault, 0),
        validatorVote, rent: SYSVAR_RENT_PUBKEY, clock: SYSVAR_CLOCK_PUBKEY,
        stakeHistory: STAKE_HISTORY, stakeConfig: STAKE_CONFIG, stakeProgram: STAKE_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      }).signers([b.kp]).rpc();
    // Amounts respect the minimum loan size (fix 16); the shape is the
    // panel's: the senior's unit costs 10 lamports and the vault holds 9.
    const senior = await postAndFundOn(b, mintX, bX, lenderX, feeX, 1_000_000, 0, 0); // 1 unit costs 10 lamports
    const caller = await postAndFundOn(b, mintY, bY, lenderY, feeY, 1_000_000, 0, 0);
    const yBefore = await tokenBal(lenderY);
    // Pre-fix: the senior was settled for ZERO and the caller paid 9 from
    // the residue. Now the waterfall stops AT the senior.
    await program.methods.surrenderClaim(new BN(9))
      .accounts({
        vault: b.vault, loan: caller, holder: lender.publicKey,
        protocol: protocolPda, adapter: adapterPda, adapterSink: adapterSinkPda,
        adapterHoldings: holdingsPdaFor(mintY), rate: ratePdaFor(mintY), holderToken: lenderY,
        clock: SYSVAR_CLOCK_PUBKEY, tokenProgram: TOKEN_PROGRAM_ID,
      })
      .remainingAccounts([
        { pubkey: senior, isWritable: true, isSigner: false },
        { pubkey: lenderX, isWritable: true, isSigner: false },
        { pubkey: ratePdaFor(mintX), isWritable: false, isSigner: false },
        { pubkey: holdingsPdaFor(mintX), isWritable: true, isSigner: false },
      ])
      .signers([lender]).rpc();
    assert.equal((await tokenBal(lenderY)) - yBefore, 0n, "caller NOT paid from the residue");
    const s: any = await program.account.loan.fetch(senior);
    assert.deepEqual(s.status, { active: {} }, "senior NOT written off");
    assert.equal(s.principal.toString(), "1000000");
    const c: any = await program.account.loan.fetch(caller);
    assert.deepEqual(c.status, { pendingSurrender: {} }, "settlement stays resumable (pending at the blocked senior)");
    const v: any = await program.account.vault.fetch(b.vault);
    assert.equal(v.pendingCursor.toNumber(), 0);
    assert.equal(v.totalShortfall.toString(), "0");
  });

  it("WF-B: transfer_claim refuses PDA destinations (vault PDA and any other PDA); a wallet key still works", async () => {
    const b = await makeBorrower(3);
    await deposit(b, 0.4);
    const loan = await postAndFund(b, 10_000_000, 0, 0);
    const xfer = (dest: PublicKey) =>
      program.methods.transferClaim(dest)
        .accounts({
          protocol: protocolPda, vault: b.vault, loan, holder: lender.publicKey,
          clock: SYSVAR_CLOCK_PUBKEY,
        })
        .signers([lender]).rpc();
    // The vault PDA: pre-fix this froze the claim forever (a PDA can
    // never sign surrender_claim).
    await expectError(xfer(b.vault), "InvalidHolder");
    // Any other PDA is off-curve too — e.g. the protocol PDA.
    await expectError(xfer(protocolPda), "InvalidHolder");
    // The claim is untouched and a normal wallet transfer still works.
    let l: any = await program.account.loan.fetch(loan);
    assert.equal(l.holder.toBase58(), lender.publicKey.toBase58());
    const wallet2 = Keypair.generate();
    await xfer(wallet2.publicKey);
    l = await program.account.loan.fetch(loan);
    assert.equal(l.holder.toBase58(), wallet2.publicKey.toBase58());
  });

  it("fix 16: post_offer enforces the minimum loan size", async () => {
    const b = await makeBorrower(1);
    const v: any = await program.account.vault.fetch(b.vault);
    const offer = offerPda(b.vault, v.offerCount as number);
    await expectError(
      program.methods.postOffer(mint, new BN(999_999), 100, 0, new BN(0))
        .accounts({ vault: b.vault, offer, borrower: b.kp.publicKey, systemProgram: SystemProgram.programId })
        .signers([b.kp]).rpc(),
      "AmountBelowMinimum"
    );
    await program.methods.postOffer(mint, new BN(1_000_000), 100, 0, new BN(0))
      .accounts({ vault: b.vault, offer, borrower: b.kp.publicKey, systemProgram: SystemProgram.programId })
      .signers([b.kp]).rpc();
  });

  it("fix 13: post_offer caps rate_bps at the EVM-consistent 10_000 and rejects past expires_at", async () => {
    const b = await makeBorrower(1);
    let v: any = await program.account.vault.fetch(b.vault);
    await expectError(
      program.methods.postOffer(mint, new BN(1_000_000), 10_001, 0, new BN(0))
        .accounts({ vault: b.vault, offer: offerPda(b.vault, v.offerCount as number), borrower: b.kp.publicKey, systemProgram: SystemProgram.programId })
        .signers([b.kp]).rpc(),
      "RateTooHigh"
    );
    v = await program.account.vault.fetch(b.vault);
    await expectError(
      program.methods.postOffer(mint, new BN(1_000_000), 100, 0, new BN(1)) // expired in 1970
        .accounts({ vault: b.vault, offer: offerPda(b.vault, v.offerCount as number), borrower: b.kp.publicKey, systemProgram: SystemProgram.programId })
        .signers([b.kp]).rpc(),
      "OfferExpired"
    );
    // Exactly at the cap is fine.
    v = await program.account.vault.fetch(b.vault);
    await program.methods.postOffer(mint, new BN(1_000_000), 10_000, 0, new BN(0))
      .accounts({ vault: b.vault, offer: offerPda(b.vault, v.offerCount as number), borrower: b.kp.publicKey, systemProgram: SystemProgram.programId })
      .signers([b.kp]).rpc();
  });

  it("fix 12: repay is borrower-only (a stranger cannot repay, even in full)", async () => {
    const b = await makeBorrower(3);
    await deposit(b, 0.4);
    const loan = await postAndFund(b, 10_000_000, 0, 0);
    const stranger = Keypair.generate();
    await fundSol(stranger.publicKey, 1);
    const strangerAta = await createAta(stranger.publicKey);
    await mintTokens(strangerAta, 10_000_000n);
    await expectError(
      program.methods.repay(new BN(10_000_000))
        .accounts({
          protocol: protocolPda, vault: b.vault, loan, payer: stranger.publicKey,
          payerToken: strangerAta, holderToken: lenderAta, feeRecipient: feeRecipient.publicKey,
          clock: SYSVAR_CLOCK_PUBKEY, tokenProgram: TOKEN_PROGRAM_ID,
        }).signers([stranger]).rpc(),
      "NotBorrower"
    );
    const l: any = await program.account.loan.fetch(loan);
    assert.equal(l.principal.toString(), "10000000");
  });

  it("fix 11b SUPERSEDED (owner correction, Dec 27 2026): principal repayment does NOT shrink servicing — the basis is the vault's total collateral", async () => {
    // The original 11b fix scaled a per-loan servicing basis pro-rata
    // with principal. The owner correction removed the per-loan basis
    // entirely: servicing accrues on the ENTIRE collateral balance
    // while any loan is active. This test replaces the old 11b
    // assertions (which checked servicingBasisLamports halving) with
    // the corrected behavior: after half the principal is repaid, the
    // next interval still accrues on the full collateral balance.
    const DAY30 = 30 * 24 * 3600;
    const expected = (basis: bigint, secs: number) => {
      const num = basis * 10n * BigInt(secs);
      const den = 10_000n * 31_536_000n;
      return num === 0n ? 0n : 1n + (num - 1n) / den; // ceil, as on-chain
    };
    const b = await makeBorrower(3);
    await deposit(b, 0.9); // 0.9 SOL, all liquid — the entire basis
    const loan = await postAndFund(b, 100_000_000, 0, 0);
    const l0: any = await program.account.loan.fetch(loan);
    assert.isUndefined(l0.servicingBasisLamports, "the per-loan basis field is gone");
    await advanceClockSeconds(DAY30);
    await mintTokens(b.ata, 50_000_000n);
    await program.methods.repay(new BN(50_000_000))
      .accounts({
        protocol: protocolPda, vault: b.vault, loan, payer: b.kp.publicKey,
        payerToken: b.ata, holderToken: lenderAta, feeRecipient: feeRecipient.publicKey,
        clock: SYSVAR_CLOCK_PUBKEY, tokenProgram: TOKEN_PROGRAM_ID,
      }).signers([b.kp]).rpc();
    const l: any = await program.account.loan.fetch(loan);
    assert.equal(l.principal.toString(), "50000000", "half the principal repaid");
    let v: any = await program.account.vault.fetch(b.vault);
    assert.equal(v.servicingOutstandingLamports.toNumber(), 0, "the first interval was settled at the repay touch");
    const basisAfter = BigInt(v.liquidLamports.toString()) + BigInt(v.stakedLamports.toString());
    // Second interval, checkpointed by a transfer (accrues, never settles):
    await advanceClockSeconds(DAY30);
    const wallet2 = Keypair.generate();
    await program.methods.transferClaim(wallet2.publicKey)
      .accounts({ protocol: protocolPda, vault: b.vault, loan, holder: lender.publicKey, clock: SYSVAR_CLOCK_PUBKEY })
      .signers([lender]).rpc();
    v = await program.account.vault.fetch(b.vault);
    assert.equal(
      v.servicingOutstandingLamports.toString(),
      expected(basisAfter, DAY30).toString(),
      "accrual after a 50% principal repayment is on the FULL collateral balance, not half of it"
    );
  });

  it("fix 17b: waterfall payments increment total_repaid", async () => {
    const b = await makeBorrower(3);
    await deposit(b, 0.9);
    const senior = await postAndFund(b, 30_000_000, 0, 0);
    const caller = await postAndFund(b, 20_000_000, 0, 0);
    await program.methods.surrenderClaim(new BN(0))
      .accounts({ vault: b.vault, loan: caller, holder: lender.publicKey, ...surrenderAccounts() })
      .remainingAccounts(quad(senior))
      .signers([lender]).rpc();
    const v: any = await program.account.vault.fetch(b.vault);
    assert.equal(v.loansFullyRepaid.toString(), "2");
    assert.equal(v.totalRepaid.toString(), "50000000", "the waterfall's 50 tUSD is counted (pre-fix: 0)");
  });

  it("fix 14: adapter rate is bounded and timestamped; sink proceeds have an authority-only exit", async () => {
    // Rate account carries a freshness timestamp from set_rate.
    const rate: any = await program.account.rate.fetch(ratePda);
    assert.isAbove(rate.updatedAt.toNumber(), 0);
    // Unbounded rates are refused.
    await expectError(
      program.methods.setRate(new BN("18000000000000000000"))
        .accounts({ adapter: adapterPda, mint, rate: ratePda, authority: payer.publicKey, systemProgram: SystemProgram.programId }).rpc(),
      "RateTooHigh"
    );
    // Build sink proceeds via a collateral repayment (0.1 SOL of sales).
    // The sink is protocol-global, so assert on the DELTA.
    const b = await makeBorrower(3);
    await deposit(b, 0.2);
    const loan = await postAndFund(b, 10_000_000, 0, 0);
    const sink0 = svm.getBalance(adapterSinkPda);
    await program.methods.repayFromCollateral(new BN(10_000_000), new BN(200_000_000))
      .accounts({
        protocol: protocolPda, vault: b.vault, loan, borrower: b.kp.publicKey,
        adapter: adapterPda, adapterSink: adapterSinkPda, adapterHoldings: holdingsAta,
        rate: ratePda, holderToken: lenderAta, feeRecipient: feeRecipient.publicKey,
        clock: SYSVAR_CLOCK_PUBKEY, tokenProgram: TOKEN_PROGRAM_ID,
      }).signers([b.kp]).rpc();
    const sinkBefore = svm.getBalance(adapterSinkPda);
    assert.equal(sinkBefore - sink0, 100_000_000n, "sale proceeds accumulated in the sink");
    // A non-authority cannot withdraw them.
    const rando = Keypair.generate();
    await fundSol(rando.publicKey, 1);
    await expectError(
      program.methods.withdrawAdapterSink(new BN(1))
        .accounts({ adapter: adapterPda, adapterSink: adapterSinkPda, authority: rando.publicKey, destination: rando.publicKey, systemProgram: SystemProgram.programId })
        .signers([rando]).rpc(),
      "ConstraintRaw"
    );
    // The adapter authority can, to an arbitrary destination.
    const dest = Keypair.generate();
    await program.methods.withdrawAdapterSink(new BN(sinkBefore.toString()))
      .accounts({ adapter: adapterPda, adapterSink: adapterSinkPda, authority: payer.publicKey, destination: dest.publicKey, systemProgram: SystemProgram.programId })
      .rpc();
    // A fully drained sink account is purged (getBalance -> null).
    const sinkAfter = svm.getBalance(adapterSinkPda);
    assert.isTrue(sinkAfter === null || sinkAfter === 0n, "sink fully drained");
    assert.equal(svm.getBalance(dest.publicKey), sinkBefore);
  });

  it("fix 15: a rate change mid-settlement does not reprice it (snapshot at surrender start)", async () => {
    const b = await makeBorrower(3);
    await deposit(b, 0.2);
    const senior = await postAndFund(b, 10_000_000, 0, 0);
    const caller = await postAndFund(b, 10_000_000, 0, 0);
    // Open the settlement with an empty page: rates freeze here.
    await program.methods.surrenderClaim(new BN(0))
      .accounts({ vault: b.vault, loan: caller, holder: lender.publicKey, ...surrenderAccounts() })
      .signers([lender]).rpc();
    // The adapter authority doubles the rate mid-settlement.
    await program.methods.setRate(new BN("20000000000000"))
      .accounts({ adapter: adapterPda, mint, rate: ratePda, authority: payer.publicKey, systemProgram: SystemProgram.programId }).rpc();
    const before = await tokenBal(lenderAta);
    await program.methods.completeSurrender()
      .accounts({ vault: b.vault, loan: caller, crank: payer.publicKey, ...surrenderAccounts() })
      .remainingAccounts(quad(senior))
      .rpc();
    // Paid at the SNAPSHOT rate (0.01 SOL/tUSD): 20 tUSD for 0.2 SOL.
    // At the live doubled rate the same liquid would have bought only
    // the senior's 10 and zero for the caller (gate release instead).
    assert.equal((await tokenBal(lenderAta)) - before, 20_000_000n);
    const v: any = await program.account.vault.fetch(b.vault);
    assert.equal(v.liquidLamports.toNumber(), 0);
    // Restore the suite rate for later tests.
    await program.methods.setRate(RATE_MICRO)
      .accounts({ adapter: adapterPda, mint, rate: ratePda, authority: payer.publicKey, systemProgram: SystemProgram.programId }).rpc();
  });

  it("fix 15: protocol mint allowlist is enforced at post and fund once non-empty", async () => {
    const mintZ = await createMint(6);
    await program.methods.setMintAllowance(mintZ, true)
      .accounts({ protocol: protocolPda, authority: payer.publicKey }).rpc();
    const b = await makeBorrower(1);
    let v: any = await program.account.vault.fetch(b.vault);
    // The main suite mint is no longer allowed.
    await expectError(
      program.methods.postOffer(mint, new BN(1_000_000), 100, 0, new BN(0))
        .accounts({ vault: b.vault, offer: offerPda(b.vault, v.offerCount as number), borrower: b.kp.publicKey, systemProgram: SystemProgram.programId })
        .signers([b.kp]).rpc(),
      "MintNotAllowed"
    );
    // The listed mint posts fine.
    v = await program.account.vault.fetch(b.vault);
    await program.methods.postOffer(mintZ, new BN(1_000_000), 100, 0, new BN(0))
      .accounts({ vault: b.vault, offer: offerPda(b.vault, v.offerCount as number), borrower: b.kp.publicKey, systemProgram: SystemProgram.programId })
      .signers([b.kp]).rpc();
    // Cleanup: empty the allowlist again (back to allow-all bootstrap).
    await program.methods.setMintAllowance(mintZ, false)
      .accounts({ protocol: protocolPda, authority: payer.publicKey }).rpc();
    const proto: any = await program.account.protocol.fetch(protocolPda);
    assert.equal(proto.allowedMints.length, 0);
  });

  it("fix 11c: the waterfall accrues servicing (vault-level, per the Dec 27 owner correction) on the claims it settles terminally", async () => {
    const b = await makeBorrower(3);
    await deposit(b, 0.6); // covers the 0.5 SOL senior+caller cost
    const senior = await postAndFund(b, 30_000_000, 0, 0);
    const caller = await postAndFund(b, 20_000_000, 0, 0);
    await advanceClockSeconds(30);
    await program.methods.surrenderClaim(new BN(0))
      .accounts({ vault: b.vault, loan: caller, holder: lender.publicKey, ...surrenderAccounts() })
      .remainingAccounts(quad(senior))
      .signers([lender]).rpc();
    const v: any = await program.account.vault.fetch(b.vault);
    assert.isAbove(
      v.servicingOutstandingLamports.toNumber(),
      0,
      "the final servicing interval reached the aggregate ledger (pre-fix it was stranded)"
    );
  });

  it("fix 9a: a deposit forming exactly one tranche SUCCEEDS (lands liquid; staking defers instead of reverting)", async () => {
    const b = await makeBorrower(3);
    // Pre-fix this reverted on a real cluster: the stake account was
    // funded with exactly 1 SOL, leaving the delegation below the Stake
    // program's minimum once rent was reserved. Now tranche + rent is
    // required before anything stakes, so the deposit lands whole.
    await deposit(b, 1.0);
    const v: any = await program.account.vault.fetch(b.vault);
    assert.equal(v.liquidLamports.toString(), "1000000000");
    assert.equal(v.stakePositionCount, 0);
    // A follow-up deposit that covers tranche + rent from the combined
    // balance would now stake — that path needs Stake-program
    // delegation, which LiteSVM 0.8 cannot execute (proven environment
    // defect, see the 2 baseline skips), so it is covered by the
    // canonical suite against a real runtime instead.
  });

  it.skip("fix 9b: sub-tranche deposits accumulate toward the next full tranche (needs real Stake delegation — LiteSVM defect)", async () => {
    const b = await makeBorrower(3);
    await deposit(b, 0.6);
    await deposit(b, 0.6); // combined 1.2 SOL: stakes a 1 SOL tranche
    const v: any = await program.account.vault.fetch(b.vault);
    assert.equal(v.delegatedLamports.toString(), "1000000000");
    assert.equal(v.stakePositionCount, 1);
  });

  it("fix 10b: quote casts are checked — an over-u64 quote errors instead of wrapping (funding no longer quotes a servicing basis)", async () => {
    // UPDATED by the Dec 27 2026 owner correction: funding used to
    // quote the adapter rate into a per-loan servicing basis, and this
    // test asserted that quote overflowing at fund time. The basis is
    // gone — funding involves no rate quote at all now — so the
    // checked-cast coverage moves to the quote's remaining consumer:
    // repay_from_collateral must still error with Overflow, never wrap.
    const mintZ = await createMint(0);
    const capRate = new BN("1000000000000000000"); // 1e18, exactly the adapter bound
    await program.methods.initAdapterHoldings()
      .accounts({ adapter: adapterPda, mint: mintZ, holdings: holdingsPdaFor(mintZ), authority: payer.publicKey, tokenProgram: TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId }).rpc();
    await program.methods.setRate(capRate)
      .accounts({ adapter: adapterPda, mint: mintZ, rate: ratePdaFor(mintZ), authority: payer.publicKey, systemProgram: SystemProgram.programId }).rpc();
    const lenderZ = await createAtaFor(mintZ, lender.publicKey);
    const feeZ = await createAtaFor(mintZ, feeRecipient.publicKey);
    await mintToFor(mintZ, lenderZ, 30_000_000n);
    await mintToFor(mintZ, holdingsPdaFor(mintZ), 30_000_000n);
    const b = await makeBorrower(1);
    const bZ = await createAtaFor(mintZ, b.kp.publicKey);
    await mintToFor(mintZ, bZ, 1_000_000n);
    // Funding succeeds: no servicing-basis quote is taken at funding.
    const loan = await postAndFundOn(b, mintZ, bZ, lenderZ, feeZ, 20_000_000, 0, 0);
    const l: any = await program.account.loan.fetch(loan);
    assert.equal(l.principal.toString(), "20000000");
    assert.isUndefined(l.servicingBasisLamports, "no per-loan servicing basis is stored");
    // True SOL cost of 20,000,000 units at 1e18 micro = 2e19 lamports >
    // u64::MAX: the collateral-repayment quote errors, never wraps.
    await expectError(
      program.methods.repayFromCollateral(new BN(20_000_000), new BN("18446744073709551615"))
        .accounts({
          protocol: protocolPda, vault: b.vault, loan, borrower: b.kp.publicKey,
          adapter: adapterPda, adapterSink: adapterSinkPda, adapterHoldings: holdingsPdaFor(mintZ),
          rate: ratePdaFor(mintZ), holderToken: lenderZ, feeRecipient: feeRecipient.publicKey,
          clock: SYSVAR_CLOCK_PUBKEY, tokenProgram: TOKEN_PROGRAM_ID,
        }).signers([b.kp]).rpc(),
      "Overflow"
    );
  });
});

describe("fix 8: initialization is bound to the program upgrade authority", () => {
  it("a random keypair cannot initialize when ProgramData names another authority; the authority can", async () => {
    const svm2 = new LiteSVM();
    svm2.addProgramFromFile(PROGRAM_ID, "target/deploy/pristine_sol.so");
    const deployer = Keypair.generate();
    const attacker = Keypair.generate();
    svm2.airdrop(deployer.publicKey, 10_000_000_000n);
    svm2.airdrop(attacker.publicKey, 10_000_000_000n);
    // Craft this program's ProgramData account naming `deployer` as the
    // upgrade authority (LiteSVM's own ProgramData has authority None;
    // a real cluster's names the deployer — this reproduces that).
    const loader = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
    const pdPda = PublicKey.findProgramAddressSync([PROGRAM_ID.toBuffer()], loader)[0];
    const data = Buffer.alloc(128);
    data.writeUInt32LE(3, 0); // ProgramData state
    data[12] = 1; // upgrade authority: Some
    deployer.publicKey.toBuffer().copy(data, 13);
    const existing = svm2.getAccount(pdPda);
    svm2.setAccount(pdPda, {
      lamports: existing ? existing.lamports : 10_000_000n,
      data: new Uint8Array(data),
      owner: loader,
      executable: false,
      rentEpoch: 0n,
    } as any);
    const conn2: any = {
      getAccountInfo: async (pk: PublicKey) => {
        const a = svm2.getAccount(pk);
        if (!a) return null;
        return { lamports: Number(a.lamports), owner: a.owner, executable: a.executable, data: Buffer.from(a.data), rentEpoch: 0 };
      },
      getAccountInfoAndContext: async (pk: PublicKey) => ({ context: { slot: 0 }, value: await conn2.getAccountInfo(pk) }),
      getLatestBlockhash: async () => ({ blockhash: svm2.latestBlockhash(), lastValidBlockHeight: 0n }),
      getMinimumBalanceForRentExemption: async (len: number) => Number(svm2.minimumBalanceForRentExemption(BigInt(len))),
    };
    async function send2(tx: Transaction, signers: Keypair[] = []) {
      svm2.expireBlockhash();
      tx.feePayer = tx.feePayer ?? deployer.publicKey;
      tx.recentBlockhash = svm2.latestBlockhash();
      const all = [deployer, ...signers.filter((s) => !s.publicKey.equals(deployer.publicKey))];
      tx.sign(...all);
      const res: any = svm2.sendTransaction(tx);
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
    const provider2: any = {
      connection: conn2,
      wallet: { publicKey: deployer.publicKey, payer: deployer, signTransaction: async (t: Transaction) => { t.sign(deployer); return t; }, signAllTransactions: async (ts: Transaction[]) => ts },
      publicKey: deployer.publicKey, sendAndConfirm: send2, send: send2,
    };
    const prog2 = new Program(idl, provider2);
    const protocolPda2 = PublicKey.findProgramAddressSync([Buffer.from("protocol")], PROGRAM_ID)[0];
    const adapterPda2 = PublicKey.findProgramAddressSync([Buffer.from("adapter")], PROGRAM_ID)[0];
    const vote = Keypair.generate().publicKey;
    const pdRemaining = [{ pubkey: pdPda, isWritable: false, isSigner: false }];
    // Attacker (with ProgramData supplied, as deploy tooling does):
    try {
      await prog2.methods.initializeProtocol(attacker.publicKey, vote)
        .accounts({ protocol: protocolPda2, authority: attacker.publicKey, systemProgram: SystemProgram.programId })
        .remainingAccounts(pdRemaining)
        .signers([attacker]).rpc();
      assert.fail("attacker initialization should have been refused");
    } catch (e: any) {
      assert.include(e.toString() + JSON.stringify(e.logs ?? []), "NotUpgradeAuthority");
    }
    // The recorded upgrade authority initializes both singletons.
    await prog2.methods.initializeProtocol(deployer.publicKey, vote)
      .accounts({ protocol: protocolPda2, authority: deployer.publicKey, systemProgram: SystemProgram.programId })
      .remainingAccounts(pdRemaining)
      .signers([deployer]).rpc();
    await prog2.methods.initializeAdapter()
      .accounts({ adapter: adapterPda2, authority: deployer.publicKey, systemProgram: SystemProgram.programId })
      .remainingAccounts(pdRemaining)
      .signers([deployer]).rpc();
    const proto: any = await prog2.account.protocol.fetch(protocolPda2);
    assert.equal(proto.authority.toBase58(), deployer.publicKey.toBase58());
  });
});
