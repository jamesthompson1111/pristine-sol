// Panel-verification PoCs (Phase 1, Dec 27 2026) — NEW file; the existing
// suites are untouched. Each test names the panel finding it probes.
// Harness is adapted from tests/pristine-sol.litesvm.ts (LiteSVM in-process).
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
const RATE_MICRO = new BN("10000000000000"); // main mint: 1 unit = 10 lamports

describe("panel verification PoCs", () => {
  let svm: LiteSVM;
  let provider: any;
  let program: Program<any>;
  let conn: any;
  let payer: Keypair;
  let protocolPda: PublicKey;
  let adapterPda: PublicKey;
  let adapterSinkPda: PublicKey;
  let validatorVote: PublicKey;
  let mint: PublicKey; // main test mint, 6dp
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
  // Generic fund: borrower posts on mint m; lender funds. All ATAs passed in.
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

  it("F1a: surrender_claim with an EMPTY senior list pays a junior alone, senior untouched", async () => {
    const b = await makeBorrower(3);
    await deposit(b, 0.9);
    const senior = await postAndFund(b, 30_000_000, 0, 0);
    const caller = await postAndFund(b, 20_000_000, 0, 0);
    const before = await tokenBal(lenderAta);
    // NO remaining accounts: the real senior (rank 0) is simply omitted.
    await program.methods.surrenderClaim(new BN(0))
      .accounts({ vault: b.vault, loan: caller, holder: lender.publicKey, ...surrenderAccounts() })
      .signers([lender]).rpc();
    assert.equal((await tokenBal(lenderAta)) - before, 20_000_000n, "caller paid in full alone");
    const s: any = await program.account.loan.fetch(senior);
    assert.deepEqual(s.status, { active: {} });
    assert.equal(s.principal.toString(), "30000000", "senior never paid, never settled");
    const c: any = await program.account.loan.fetch(caller);
    assert.deepEqual(c.status, { repaid: {} });
  });

  it("F1b: repay_from_collateral pays a junior from collateral ahead of a real senior (empty list)", async () => {
    const b = await makeBorrower(3);
    await deposit(b, 0.9);
    const senior = await postAndFund(b, 30_000_000, 0, 0);
    const junior = await postAndFund(b, 20_000_000, 0, 0);
    const before = await tokenBal(lenderAta);
    await program.methods.repayFromCollateral(new BN(20_000_000), new BN(300_000_000))
      .accounts({
        protocol: protocolPda, vault: b.vault, loan: junior, borrower: b.kp.publicKey,
        adapter: adapterPda, adapterSink: adapterSinkPda, adapterHoldings: holdingsAta,
        rate: ratePda, holderToken: lenderAta, feeRecipient: feeRecipient.publicKey,
        clock: SYSVAR_CLOCK_PUBKEY, tokenProgram: TOKEN_PROGRAM_ID,
      })
      .remainingAccounts([]) // senior omitted entirely
      .signers([b.kp]).rpc();
    assert.equal((await tokenBal(lenderAta)) - before, 20_000_000n, "junior holder paid from collateral");
    const j: any = await program.account.loan.fetch(junior);
    assert.deepEqual(j.status, { repaid: {} });
    const s: any = await program.account.loan.fetch(senior);
    assert.deepEqual(s.status, { active: {} });
    assert.equal(s.principal.toString(), "30000000");
  });

  it("F5 (GPT H-06): senior leg buys ZERO units, is still settled/written off, junior paid from residue", async () => {
    // Mint X: 0 decimals, 10 lamports per unit. Mint Y: 6 decimals, 1 lamport per unit.
    const mintX = await createMint(0);
    const mintY = await createMint(6);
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
    await mintToFor(mintX, lenderX, 1000n);
    await mintToFor(mintY, lenderY, 1000n);
    await mintToFor(mintY, holdingsPdaFor(mintY), 1000n);
    const b = await makeBorrower(1);
    const bX = await createAtaFor(mintX, b.kp.publicKey);
    const bY = await createAtaFor(mintY, b.kp.publicKey);
    await mintToFor(mintX, bX, 100n); // spare borrower balance (origination is netted from funding; the borrower needs nothing)
    await mintToFor(mintY, bY, 100n);
    // Vault holds exactly 9 lamports of liquid collateral.
    await program.methods.deposit(new BN(9))
      .accounts({
        protocol: protocolPda, vault: b.vault, borrower: b.kp.publicKey,
        stakePosition: stakePosPda(b.vault, 0), stakeAccount: stakeAcctPda(b.vault, 0),
        validatorVote, rent: SYSVAR_RENT_PUBKEY, clock: SYSVAR_CLOCK_PUBKEY,
        stakeHistory: STAKE_HISTORY, stakeConfig: STAKE_CONFIG, stakeProgram: STAKE_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      }).signers([b.kp]).rpc();
    const senior = await postAndFundOn(b, mintX, bX, lenderX, feeX, 1, 0, 0); // owes 1 unit = 10 lamports
    const caller = await postAndFundOn(b, mintY, bY, lenderY, feeY, 100, 0, 0); // 1 lamport/unit
    const yBefore = await tokenBal(lenderY);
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
    assert.equal((await tokenBal(lenderY)) - yBefore, 9n, "caller paid 9 units from the 9 lamports");
    const s: any = await program.account.loan.fetch(senior);
    assert.deepEqual(s.status, { resolvedUnrecovered: {} }, "senior extinguished despite receiving ZERO");
    assert.equal(s.principal.toString(), "0");
    const v: any = await program.account.vault.fetch(b.vault);
    assert.equal(v.totalShortfall.toString(), "1", "senior's 1 unit recorded as shortfall");
    assert.equal(v.loansShorted.toString(), "1");
  });

  it("F9b (Grok extension): repeated sub-tranche deposits never stake — 1.2 SOL sits liquid", async () => {
    const b = await makeBorrower(3);
    await deposit(b, 0.6);
    await deposit(b, 0.6);
    const v: any = await program.account.vault.fetch(b.vault);
    assert.equal(v.liquidLamports.toString(), "1200000000");
    assert.equal(v.stakedLamports.toString(), "0", "aggregate balance covers a tranche, yet nothing staked");
    assert.equal(v.stakePositionCount, 0);
  });

  it("F12 (DeepSeek): repay accepts ANY payer, not just the borrower", async () => {
    const b = await makeBorrower(3);
    await deposit(b, 0.4);
    const loan = await postAndFund(b, 10_000_000, 0, 0);
    const stranger = Keypair.generate();
    await fundSol(stranger.publicKey, 1);
    const strangerAta = await createAta(stranger.publicKey);
    await mintTokens(strangerAta, 5_000_000n);
    await program.methods.repay(new BN(1_000_000))
      .accounts({
        protocol: protocolPda, vault: b.vault, loan, payer: stranger.publicKey,
        payerToken: strangerAta, holderToken: lenderAta, feeRecipient: feeRecipient.publicKey,
        clock: SYSVAR_CLOCK_PUBKEY, tokenProgram: TOKEN_PROGRAM_ID,
      }).signers([stranger]).rpc();
    const l: any = await program.account.loan.fetch(loan);
    assert.equal(l.principal.toString(), "9000000", "a third party repaid someone else's loan");
  });

  it("F13: post_offer accepts an uncapped rate and a past expires_at", async () => {
    const b = await makeBorrower(1);
    const v: any = await program.account.vault.fetch(b.vault);
    const offer1 = offerPda(b.vault, v.offerCount as number);
    await program.methods.postOffer(mint, new BN(1000), 3_000_000_000, 0, new BN(0)) // 30,000,000% rate
      .accounts({ vault: b.vault, offer: offer1, borrower: b.kp.publicKey, systemProgram: SystemProgram.programId })
      .signers([b.kp]).rpc();
    const o1: any = await program.account.offer.fetch(offer1);
    assert.equal(o1.rateBps, 3_000_000_000);
    const offer2 = offerPda(b.vault, (v.offerCount as number) + 1);
    await program.methods.postOffer(mint, new BN(1000), 100, 0, new BN(1)) // expires 1970-01-01
      .accounts({ vault: b.vault, offer: offer2, borrower: b.kp.publicKey, systemProgram: SystemProgram.programId })
      .signers([b.kp]).rpc();
    const o2: any = await program.account.offer.fetch(offer2);
    assert.equal(o2.open, true, "already-expired offer posts as open");
  });

  it("F17 (Kimi #10): waterfall full payment increments loans_fully_repaid but NEVER total_repaid", async () => {
    const b = await makeBorrower(3);
    await deposit(b, 0.9);
    const senior = await postAndFund(b, 30_000_000, 0, 0);
    const caller = await postAndFund(b, 20_000_000, 0, 0);
    await program.methods.surrenderClaim(new BN(0))
      .accounts({ vault: b.vault, loan: caller, holder: lender.publicKey, ...surrenderAccounts() })
      .remainingAccounts([
        { pubkey: senior, isWritable: true, isSigner: false },
        { pubkey: lenderAta, isWritable: true, isSigner: false },
        { pubkey: ratePda, isWritable: false, isSigner: false },
        { pubkey: holdingsAta, isWritable: true, isSigner: false },
      ])
      .signers([lender]).rpc();
    const v: any = await program.account.vault.fetch(b.vault);
    assert.equal(v.loansFullyRepaid.toString(), "2", "forced enforcement counts as full repayment x2");
    assert.equal(v.totalRepaid.toString(), "0", "waterfall paid 50 tUSD yet total_repaid never moved");
  });

  it("F10b (Kimi #11): quote_sol_for_units result wraps u64 in the servicing basis at fund time", async () => {
    const mintZ = await createMint(0);
    const hugeRate = new BN("18000000000000000000"); // 1.8e19 micro-lamports per whole token
    await program.methods.setRate(hugeRate)
      .accounts({ adapter: adapterPda, mint: mintZ, rate: ratePdaFor(mintZ), authority: payer.publicKey, systemProgram: SystemProgram.programId }).rpc();
    const lenderZ = await createAtaFor(mintZ, lender.publicKey);
    const feeZ = await createAtaFor(mintZ, feeRecipient.publicKey);
    await mintToFor(mintZ, lenderZ, 3_000_000n);
    const b = await makeBorrower(1);
    const bZ = await createAtaFor(mintZ, b.kp.publicKey);
    await mintToFor(mintZ, bZ, 100_000n);
    const loan = await postAndFundOn(b, mintZ, bZ, lenderZ, feeZ, 2_000_000, 0, 0);
    // True cost = ceil(2e6 * 1.8e19 / 1e6) = 3.6e19 lamports > u64::MAX (1.8446e19).
    const trueCost = 36000000000000000000n;
    const wrapped = trueCost % (2n ** 64n);
    const l: any = await program.account.loan.fetch(loan);
    console.log("    servicing_basis stored:", l.servicingBasisLamports.toString(), "| true cost:", trueCost.toString(), "| u64-wrapped:", wrapped.toString());
    assert.equal(l.servicingBasisLamports.toString(), wrapped.toString(), "basis is the WRAPPED value");
    assert.notEqual(l.servicingBasisLamports.toString(), trueCost.toString());
  });
});

describe("F8: singleton initialization is first-come, first-served", () => {
  it("a random non-deployer keypair becomes protocol + adapter authority", async () => {
    const svm2 = new LiteSVM();
    svm2.addProgramFromFile(PROGRAM_ID, "target/deploy/pristine_sol.so");
    const attacker = Keypair.generate();
    svm2.airdrop(attacker.publicKey, 10_000_000_000n);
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
      tx.feePayer = tx.feePayer ?? attacker.publicKey;
      tx.recentBlockhash = svm2.latestBlockhash();
      tx.sign(attacker, ...signers.filter((s) => !s.publicKey.equals(attacker.publicKey)));
      const res: any = svm2.sendTransaction(tx);
      const err = typeof res.err === "function" ? res.err() : res.err;
      if (err !== null && err !== undefined) throw new Error("tx failed: " + JSON.stringify(err));
      return "litesvm";
    }
    const provider2: any = {
      connection: conn2,
      wallet: { publicKey: attacker.publicKey, payer: attacker, signTransaction: async (t: Transaction) => t, signAllTransactions: async (ts: Transaction[]) => ts },
      publicKey: attacker.publicKey, sendAndConfirm: send2, send: send2,
    };
    const prog2 = new Program(idl, provider2);
    const protocolPda2 = PublicKey.findProgramAddressSync([Buffer.from("protocol")], PROGRAM_ID)[0];
    const adapterPda2 = PublicKey.findProgramAddressSync([Buffer.from("adapter")], PROGRAM_ID)[0];
    const vote = Keypair.generate().publicKey;
    await prog2.methods.initializeProtocol(attacker.publicKey, vote)
      .accounts({ protocol: protocolPda2, authority: attacker.publicKey, systemProgram: SystemProgram.programId })
      .signers([attacker]).rpc();
    await prog2.methods.initializeAdapter()
      .accounts({ adapter: adapterPda2, authority: attacker.publicKey, systemProgram: SystemProgram.programId })
      .signers([attacker]).rpc();
    const proto: any = await prog2.account.protocol.fetch(protocolPda2);
    const adap: any = await prog2.account.mockAdapter.fetch(adapterPda2);
    assert.equal(proto.authority.toBase58(), attacker.publicKey.toBase58(), "first caller IS the protocol authority");
    assert.equal(adap.authority.toBase58(), attacker.publicKey.toBase58(), "first caller IS the adapter authority");
  });
});
