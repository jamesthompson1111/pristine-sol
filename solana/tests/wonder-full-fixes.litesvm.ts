// Wonder Full code-review fix regression suite (Dec 28, 2026) — NEW
// file; the existing suites are untouched. Each test names the
// confirmed finding it locks in: H-17/H-21 (u128 interest width),
// H-19a (page-scoped rate snapshots), H-19b (claim-index compaction),
// H-27 (cancel barred after a terminal senior settlement).
// Harness adapted from tests/panel-fixes.litesvm.ts.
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

describe("wonder full fixes (litesvm)", () => {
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

  // Anchor's u128 account decode can hand back a BN whose toString()
  // is garbled (a known BN/Anchor artifact at this width), so u128
  // assertions read the account bytes directly. Offsets are the
  // Borsh layouts of Loan (accrued_interest @213) and Vault
  // (total_shortfall @169), verified against the raw account data.
  const readU128 = (pk: PublicKey, off: number): bigint => {
    const d = Buffer.from(svm.getAccount(pk)!.data);
    return d.readBigUInt64LE(off) + (d.readBigUInt64LE(off + 8) << 64n);
  };
  const readU64 = (pk: PublicKey, off: number): bigint =>
    Buffer.from(svm.getAccount(pk)!.data).readBigUInt64LE(off);

  // Wide-amount funding (BN end to end) for the H-17 test, whose
  // principal is not exactly representable as a JS number path in the
  // shared helper.
  async function postAndFundWide(
    b: { kp: Keypair; vault: PublicKey },
    m: PublicKey, borrowerAta: PublicKey, lenderAtaM: PublicKey, feeAtaM: PublicKey,
    amount: BN, rateBps: number, lockoutYears: number
  ): Promise<PublicKey> {
    const v: any = await program.account.vault.fetch(b.vault);
    const offer = offerPda(b.vault, v.offerCount as number);
    const loan = loanPda(b.vault, v.loanCount as number);
    await program.methods.postOffer(m, amount, rateBps, lockoutYears, new BN(0))
      .accounts({ vault: b.vault, offer, borrower: b.kp.publicKey, systemProgram: SystemProgram.programId })
      .signers([b.kp]).rpc();
    await program.methods.fundOffer()
      .accounts({
        protocol: protocolPda, vault: b.vault, offer, loan, lender: lender.publicKey, mint: m,
        lenderToken: lenderAtaM, borrowerAccount: b.kp.publicKey, borrowerToken: borrowerAta,
        feeRecipientAccount: feeRecipient.publicKey, feeToken: feeAtaM, rate: ratePdaFor(m),
        clock: SYSVAR_CLOCK_PUBKEY, tokenProgram: TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId,
      }).signers([lender]).rpc();
    return loan;
  }

  it("H-17/H-21: interest past the u64 ceiling keeps accruing and the claim still settles", async () => {
    // 18-decimal mint; 1 SOL per whole token, so collateral buys a
    // bounded, u64-transferable number of units even though the DEBT
    // outgrows u64 (an SPL balance itself is u64 — the point is the
    // loan must settle terminally with its true u128 shortfall
    // recorded, not freeze forever on an Overflow).
    const mintW = await createMint(18);
    await program.methods.initAdapterHoldings()
      .accounts({ adapter: adapterPda, mint: mintW, holdings: holdingsPdaFor(mintW), authority: payer.publicKey, tokenProgram: TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId }).rpc();
    await program.methods.setRate(new BN("1000000000000000")) // 1e15 micro = 1 SOL / whole token
      .accounts({ adapter: adapterPda, mint: mintW, rate: ratePdaFor(mintW), authority: payer.publicKey, systemProgram: SystemProgram.programId }).rpc();
    const lenderW = await createAtaFor(mintW, lender.publicKey);
    const feeW = await createAtaFor(mintW, feeRecipient.publicKey);
    const PRINCIPAL = 10n * 10n ** 18n; // 10 whole tokens = 1e19 units
    await mintToFor(mintW, lenderW, PRINCIPAL);
    await mintToFor(mintW, holdingsPdaFor(mintW), 10n ** 18n);
    const b = await makeBorrower(3);
    const bW = await createAtaFor(mintW, b.kp.publicKey);
    await deposit(b, 0.5); // liquid
    // 100%/yr, no lockout. Pre-fix, accrual bricked inside ~2 years.
    const loan = await postAndFundWide(b, mintW, bW, lenderW, feeW, new BN(PRINCIPAL.toString()), 10_000, 0);
    await advanceClockSeconds(3 * 365 * 24 * 3600); // 3 years -> interest 3e19 > u64::MAX (1.844e19)
    // Any accrual touch used to error Overflow and freeze the loan.
    // A 1-unit repayment forces the touch and stores the accrual.
    await mintToFor(mintW, bW, 1n);
    await program.methods.repay(new BN(1))
      .accounts({
        protocol: protocolPda, vault: b.vault, loan, payer: b.kp.publicKey,
        payerToken: bW, holderToken: lenderW, feeRecipient: feeRecipient.publicKey,
        clock: SYSVAR_CLOCK_PUBKEY, tokenProgram: TOKEN_PROGRAM_ID,
      }).signers([b.kp]).rpc();
    let l: any = await program.account.loan.fetch(loan);
    assert.equal(readU128(loan, 213).toString(), (3n * PRINCIPAL - 1n).toString(), "interest accrued past the old u64 ceiling (minus the 1-unit interest-first repayment)");
    assert.equal(readU64(loan, 185).toString(), PRINCIPAL.toString(), "principal untouched (Loan.principal @185)");
    // And the claim still settles: the surrender pays what the
    // collateral buys (liquid lamports x 1e9 units per lamport at this
    // rate/decimals) and writes off the true u128 remainder.
    const vPre: any = await program.account.vault.fetch(b.vault);
    const expectedPaid = BigInt(vPre.liquidLamports.toString()) * 1_000_000_000n;
    const before = await tokenBal(lenderW);
    await program.methods.surrenderClaim(new BN(0))
      .accounts({
        vault: b.vault, loan, holder: lender.publicKey,
        protocol: protocolPda, adapter: adapterPda, adapterSink: adapterSinkPda,
        adapterHoldings: holdingsPdaFor(mintW), rate: ratePdaFor(mintW), holderToken: lenderW,
        clock: SYSVAR_CLOCK_PUBKEY, tokenProgram: TOKEN_PROGRAM_ID,
      })
      .signers([lender]).rpc();
    assert.equal((await tokenBal(lenderW)) - before, expectedPaid, "the surrender paid out against the u128 debt instead of bricking");
    l = await program.account.loan.fetch(loan);
    assert.deepEqual(l.status, { resolvedUnrecovered: {} }, "the claim settled terminally");
    const v: any = await program.account.vault.fetch(b.vault);
    // Offset 161, not 169: Vault.pending_loan_id is an Option<u64>,
    // which Borsh serializes as 1 byte when None (the state here —
    // the surrender completed), shifting every later field 8 bytes
    // earlier than the Some layout. Verified against the raw bytes.
    assert.equal(
      readU128(b.vault, 161).toString(),
      (4n * PRINCIPAL - 1n - expectedPaid).toString(),
      "the shortfall is the true u128 remainder (4e19-scale), recorded exactly"
    );
  });

  it("H-19a: a senior stack spanning 10 distinct mints settles page by page (snapshots are page-scoped)", async () => {
    const MINTS = 10;
    const mints: PublicKey[] = [];
    const lenderAtas: PublicKey[] = [];
    for (let i = 0; i < MINTS; i++) {
      const m = await createMint(6);
      await program.methods.initAdapterHoldings()
        .accounts({ adapter: adapterPda, mint: m, holdings: holdingsPdaFor(m), authority: payer.publicKey, tokenProgram: TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId }).rpc();
      await program.methods.setRate(RATE_MICRO)
        .accounts({ adapter: adapterPda, mint: m, rate: ratePdaFor(m), authority: payer.publicKey, systemProgram: SystemProgram.programId }).rpc();
      const la = await createAtaFor(m, lender.publicKey);
      const fa = await createAtaFor(m, feeRecipient.publicKey);
      await mintToFor(m, la, 10_000_000n);
      await mintToFor(m, holdingsPdaFor(m), 10_000_000n);
      mints.push(m); lenderAtas.push(la);
      void fa;
    }
    const b = await makeBorrower(3);
    await deposit(b, 0.5); // 11 loans x 0.01 SOL = 0.11 SOL of settlement cost
    const seniors: PublicKey[] = [];
    for (let i = 0; i < MINTS; i++) {
      const bAta = await createAtaFor(mints[i], b.kp.publicKey);
      const feeAta = getAssociatedTokenAddressSync(mints[i], feeRecipient.publicKey);
      seniors.push(await postAndFundOn(b, mints[i], bAta, lenderAtas[i], feeAta, 1_000_000, 0, 0));
    }
    const caller = await postAndFund(b, 1_000_000, 0, 0); // caller on the suite mint: 11th distinct mint in the stack
    const quadFor = (loan: PublicKey, i: number) => [
      { pubkey: loan, isWritable: true, isSigner: false },
      { pubkey: lenderAtas[i], isWritable: true, isSigner: false },
      { pubkey: ratePdaFor(mints[i]), isWritable: false, isSigner: false },
      { pubkey: holdingsPdaFor(mints[i]), isWritable: true, isSigner: false },
    ];
    const page = (loans: PublicKey[], off: number) => loans.flatMap((l, j) => quadFor(l, off + j));
    // Page 1: seniors 0-3. Snapshots after: caller mint + 4 = 5.
    await program.methods.surrenderClaim(new BN(0))
      .accounts({ vault: b.vault, loan: caller, holder: lender.publicKey, ...surrenderAccounts() })
      .remainingAccounts(page(seniors.slice(0, 4), 0))
      .signers([lender]).rpc();
    let idx: any = await program.account.claimIndex.fetch(indexPda(b.vault));
    assert.equal(idx.snapshotMints.length, 5, "caller mint + page-1 mints are frozen");
    // Page 2: seniors 4-7. Pre-fix the 9th distinct mint returned
    // SnapshotFull and the settlement could never proceed.
    await program.methods.completeSurrender()
      .accounts({ vault: b.vault, loan: caller, crank: payer.publicKey, ...surrenderAccounts() })
      .remainingAccounts(page(seniors.slice(4, 8), 4))
      .rpc();
    idx = await program.account.claimIndex.fetch(indexPda(b.vault));
    assert.equal(idx.snapshotMints.length, 5, "page-1 senior snapshots were evicted; only the caller mint + page-2 mints remain");
    let v: any = await program.account.vault.fetch(b.vault);
    assert.equal(v.pendingCursor.toNumber(), 8);
    // Page 3 (final): seniors 8-9, then the caller settles in the same call.
    await program.methods.completeSurrender()
      .accounts({ vault: b.vault, loan: caller, crank: payer.publicKey, ...surrenderAccounts() })
      .remainingAccounts(page(seniors.slice(8, 10), 8))
      .rpc();
    for (let i = 0; i < MINTS; i++) {
      const s: any = await program.account.loan.fetch(seniors[i]);
      assert.deepEqual(s.status, { repaid: {} }, `senior ${i} repaid`);
      assert.equal(await tokenBal(lenderAtas[i]), 10_000_000n, `senior ${i}'s holder was paid in its own mint`);
    }
    const c: any = await program.account.loan.fetch(caller);
    assert.deepEqual(c.status, { repaid: {} });
    v = await program.account.vault.fetch(b.vault);
    assert.equal(v.pendingLoanId, null);
    idx = await program.account.claimIndex.fetch(indexPda(b.vault));
    assert.equal(idx.snapshotMints.length, 0, "snapshots cleared at completion");
  });

  it("H-19b: compact_claim_index frees terminal slots and funding keeps appending past them", async () => {
    const b = await makeBorrower(3);
    await deposit(b, 0.5);
    const compact = (loans: PublicKey[]) =>
      program.methods.compactClaimIndex()
        .accounts({ vault: b.vault, claimIndex: indexPda(b.vault), crank: payer.publicKey })
        .remainingAccounts(loans.map((l) => ({ pubkey: l, isWritable: false, isSigner: false })))
        .rpc();
    // Three batches of 4 loans: fund, repay in full, compact. Lifetime
    // loans (12) exceed the live index size at every moment after the
    // first compaction — slots are genuinely reused, and the append
    // invariant is monotonicity, not len == loan_id.
    const allLoans: PublicKey[] = [];
    for (let batch = 0; batch < 3; batch++) {
      const batchLoans: PublicKey[] = [];
      for (let i = 0; i < 4; i++) batchLoans.push(await postAndFund(b, 1_000_000, 0, 0));
      allLoans.push(...batchLoans);
      await mintTokens(b.ata, 4_000_000n);
      for (const l of batchLoans) {
        await program.methods.repay(new BN(1_000_000))
          .accounts({
            protocol: protocolPda, vault: b.vault, loan: l, payer: b.kp.publicKey,
            payerToken: b.ata, holderToken: lenderAta, feeRecipient: feeRecipient.publicKey,
            clock: SYSVAR_CLOCK_PUBKEY, tokenProgram: TOKEN_PROGRAM_ID,
          }).signers([b.kp]).rpc();
      }
      await compact(batchLoans);
      const idx: any = await program.account.claimIndex.fetch(indexPda(b.vault));
      assert.equal(idx.loanIds.length, 0, `batch ${batch}: terminal entries freed their slots`);
    }
    const v: any = await program.account.vault.fetch(b.vault);
    assert.equal(v.loanCount.toNumber(), 12, "12 lifetime loans on a vault whose index never held more than 4 live entries");
    // A live (non-terminal) entry in the window is kept, in place.
    const live = await postAndFund(b, 1_000_000, 0, 0);
    await compact([live]);
    const idx2: any = await program.account.claimIndex.fetch(indexPda(b.vault));
    assert.deepEqual(idx2.loanIds.map((x: any) => x.toNumber()), [12], "the live loan keeps its slot");
    // Compaction is barred while a surrender pends on the vault.
    const caller = await postAndFund(b, 1_000_000, 0, 0);
    await program.methods.surrenderClaim(new BN(0))
      .accounts({ vault: b.vault, loan: caller, holder: lender.publicKey, ...surrenderAccounts() })
      .signers([lender]).rpc();
    await expectError(compact([live]), "PendingCallExists");
  });

  it("H-27: a senior terminally settled on page 1 bars cancel; the surrender must complete", async () => {
    const b = await makeBorrower(3);
    await deposit(b, 0.02); // covers 2 of senior-1's 3 whole tokens
    const s1 = await postAndFund(b, 3_000_000, 0, 0);
    const s2 = await postAndFund(b, 1_000_000, 0, 0);
    const caller = await postAndFund(b, 1_000_000, 0, 0);
    // Page 1 covers ONLY s1 (of 2 seniors): s1 is paid 2 of 3 and
    // written off short — a terminal settlement — and the surrender
    // pends. Pre-fix the holder could now cancel and keep its claim at
    // improved effective seniority.
    await program.methods.surrenderClaim(new BN(0))
      .accounts({ vault: b.vault, loan: caller, holder: lender.publicKey, ...surrenderAccounts() })
      .remainingAccounts(quad(s1))
      .signers([lender]).rpc();
    const s1State: any = await program.account.loan.fetch(s1);
    assert.deepEqual(s1State.status, { resolvedUnrecovered: {} }, "senior 1 was terminally written off on page 1");
    let c: any = await program.account.loan.fetch(caller);
    assert.deepEqual(c.status, { pendingSurrender: {} });
    assert.equal(c.pendingSeniorSettled, true, "the terminal settlement is recorded on the pending claim");
    await expectError(
      program.methods.cancelPendingSurrender()
        .accounts({ vault: b.vault, loan: caller, holder: lender.publicKey, claimIndex: indexPda(b.vault) })
        .signers([lender]).rpc(),
      "SeniorSettledUnderPending"
    );
    c = await program.account.loan.fetch(caller);
    assert.deepEqual(c.status, { pendingSurrender: {} }, "the surrender is still pending after the refused cancel");
    // It must complete instead: top the vault up and run the final page.
    await deposit(b, 0.03);
    await program.methods.completeSurrender()
      .accounts({ vault: b.vault, loan: caller, crank: payer.publicKey, ...surrenderAccounts() })
      .remainingAccounts(quad(s2))
      .rpc();
    const s2State: any = await program.account.loan.fetch(s2);
    assert.deepEqual(s2State.status, { repaid: {} });
    c = await program.account.loan.fetch(caller);
    assert.deepEqual(c.status, { repaid: {} });
    const v: any = await program.account.vault.fetch(b.vault);
    assert.equal(v.pendingLoanId, null);
  });

  it("H-27 control: cancel still works when no senior has settled under the pending surrender", async () => {
    const b = await makeBorrower(3);
    await deposit(b, 0.5);
    const senior = await postAndFund(b, 1_000_000, 0, 0);
    const caller = await postAndFund(b, 1_000_000, 0, 0);
    void senior;
    // Open with an empty page: nothing settles, the surrender pends.
    await program.methods.surrenderClaim(new BN(0))
      .accounts({ vault: b.vault, loan: caller, holder: lender.publicKey, ...surrenderAccounts() })
      .signers([lender]).rpc();
    let c: any = await program.account.loan.fetch(caller);
    assert.equal(c.pendingSeniorSettled, false);
    await program.methods.cancelPendingSurrender()
      .accounts({ vault: b.vault, loan: caller, holder: lender.publicKey, claimIndex: indexPda(b.vault) })
      .signers([lender]).rpc();
    c = await program.account.loan.fetch(caller);
    assert.deepEqual(c.status, { active: {} });
    const v: any = await program.account.vault.fetch(b.vault);
    assert.equal(v.pendingLoanId, null);
  });
});
