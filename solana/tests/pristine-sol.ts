import * as anchor from "@coral-xyz/anchor";
import { Program, BN } from "@coral-xyz/anchor";
import { PristineSol } from "../target/types/pristine_sol";
import {
  PublicKey,
  Keypair,
  SystemProgram,
  SYSVAR_RENT_PUBKEY,
  SYSVAR_CLOCK_PUBKEY,
  LAMPORTS_PER_SOL,
} from "@solana/web3.js";
import {
  createMint,
  getOrCreateAssociatedTokenAccount,
  mintTo,
  approve,
  getAccount,
} from "@solana/spl-token";
import { assert } from "chai";

const SECONDS_PER_YEAR = 31_536_000;
const STAKE_HISTORY = new PublicKey("SysvarStakeHistory1111111111111111111111111");
const STAKE_CONFIG = new PublicKey("StakeConfig11111111111111111111111111111111");
const STAKE_PROGRAM_ID = new PublicKey("Stake11111111111111111111111111111111111111");
// 1 tUSD = 0.01 SOL, expressed as lamports-per-whole-token x 1e6.
const RATE_MICRO = new BN("10000000000000");

describe("pristine-sol", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);
  const program = anchor.workspace.PristineSol as Program<PristineSol>;
  const conn = provider.connection;
  const payer = (provider.wallet as anchor.Wallet).payer;

  let protocolPda: PublicKey;
  let adapterPda: PublicKey;
  let adapterSinkPda: PublicKey;
  let validatorVote: PublicKey;
  let mint: PublicKey;
  let ratePda: PublicKey;
  let holdingsAta: PublicKey;

  const feeRecipient = Keypair.generate();
  let feeRecipientAta: PublicKey;
  const lender = Keypair.generate();
  let lenderAta: PublicKey;

  const pda = (seeds: (Buffer | Uint8Array)[]) =>
    PublicKey.findProgramAddressSync(seeds, program.programId)[0];
  const vaultPda = (borrower: PublicKey) => pda([Buffer.from("vault"), borrower.toBuffer()]);
  const offerPda = (vault: PublicKey, id: number) =>
    pda([Buffer.from("offer"), vault.toBuffer(), new BN(id).toArrayLike(Buffer, "le", 8)]);
  const loanPda = (vault: PublicKey, id: number) =>
    pda([Buffer.from("loan"), vault.toBuffer(), new BN(id).toArrayLike(Buffer, "le", 8)]);
  const stakePosPda = (vault: PublicKey, id: number) =>
    pda([Buffer.from("stake_pos"), vault.toBuffer(), new BN(id).toArrayLike(Buffer, "le", 8)]);
  const stakeAcctPda = (vault: PublicKey, id: number) =>
    pda([Buffer.from("stake_acct"), vault.toBuffer(), new BN(id).toArrayLike(Buffer, "le", 8)]);

  async function fundSol(to: PublicKey, sol: number) {
    const tx = new anchor.web3.Transaction().add(
      SystemProgram.transfer({
        fromPubkey: payer.publicKey,
        toPubkey: to,
        lamports: Math.round(sol * LAMPORTS_PER_SOL),
      })
    );
    await provider.sendAndConfirm(tx);
  }

  async function tokenBal(ata: PublicKey): Promise<bigint> {
    return (await getAccount(conn, ata)).amount;
  }

  async function makeBorrower(sol: number) {
    const kp = Keypair.generate();
    await fundSol(kp.publicKey, sol);
    await program.methods
      .createVault()
      .accounts({ vault: vaultPda(kp.publicKey), borrower: kp.publicKey, systemProgram: SystemProgram.programId })
      .signers([kp])
      .rpc();
    const ata = (await getOrCreateAssociatedTokenAccount(conn, payer, mint, kp.publicKey)).address;
    return { kp, vault: vaultPda(kp.publicKey), ata };
  }

  async function deposit(b: { kp: Keypair; vault: PublicKey }, sol: number) {
    const vaultAcct: any = await program.account.vault.fetch(b.vault);
    const posId = vaultAcct.stakePositionCount as number;
    await program.methods
      .deposit(new BN(Math.round(sol * LAMPORTS_PER_SOL)))
      .accounts({
        protocol: protocolPda,
        vault: b.vault,
        borrower: b.kp.publicKey,
        stakePosition: stakePosPda(b.vault, posId),
        stakeAccount: stakeAcctPda(b.vault, posId),
        validatorVote,
        rent: SYSVAR_RENT_PUBKEY,
        clock: SYSVAR_CLOCK_PUBKEY,
        stakeHistory: STAKE_HISTORY,
        stakeConfig: STAKE_CONFIG,
        stakeProgram: STAKE_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .signers([b.kp])
      .rpc();
  }

  // Borrower posts terms; lender funds them unchanged. Returns the loan PDA.
  async function postAndFund(
    b: { kp: Keypair; vault: PublicKey; ata: PublicKey },
    amountUnits: number,
    rateBps: number,
    lockoutYears: number
  ): Promise<PublicKey> {
    const vaultAcct: any = await program.account.vault.fetch(b.vault);
    const offerId = vaultAcct.offerCount as number;
    const loanId = vaultAcct.loanCount as number;
    const offer = offerPda(b.vault, offerId);
    const loan = loanPda(b.vault, loanId);
    await program.methods
      .postOffer(mint, new BN(amountUnits), rateBps, lockoutYears, new BN(0))
      .accounts({
        vault: b.vault,
        offer,
        borrower: b.kp.publicKey,
        systemProgram: SystemProgram.programId,
      })
      .signers([b.kp])
      .rpc();
    // No borrower approval of any kind: the origination fee is netted out
    // of the funding itself (owner ruling, Dec 27, 2026).
    await program.methods
      .fundOffer()
      .accounts({
        protocol: protocolPda,
        vault: b.vault,
        offer,
        loan,
        lender: lender.publicKey,
        mint,
        lenderToken: lenderAta,
        borrowerAccount: b.kp.publicKey,
        borrowerToken: b.ata,
        feeRecipientAccount: feeRecipient.publicKey,
        feeToken: feeRecipientAta,
        rate: ratePda,
        clock: SYSVAR_CLOCK_PUBKEY,
        tokenProgram: anchor.utils.token.TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .signers([lender])
      .rpc();
    return loan;
  }

  function surrenderAccounts(loan: PublicKey, holder: Keypair, holderAta: PublicKey) {
    return {
      protocol: protocolPda,
      adapter: adapterPda,
      adapterSink: adapterSinkPda,
      adapterHoldings: holdingsAta,
      rate: ratePda,
      holderToken: holderAta,
      clock: SYSVAR_CLOCK_PUBKEY,
      tokenProgram: anchor.utils.token.TOKEN_PROGRAM_ID,
    };
  }

  async function expectError(p: Promise<any>, code: string) {
    try {
      await p;
      assert.fail(`expected error ${code}`);
    } catch (e: any) {
      const msg = e.toString();
      assert.include(msg, code, `expected ${code}, got: ${msg.slice(0, 400)}`);
    }
  }

  before(async () => {
    protocolPda = pda([Buffer.from("protocol")]);
    adapterPda = pda([Buffer.from("adapter")]);
    adapterSinkPda = pda([Buffer.from("adapter_sink")]);
    ratePda = pda([Buffer.from("rate"), Buffer.alloc(0)]); // placeholder, fixed below
    const votes = await conn.getVoteAccounts();
    assert.isNotEmpty(votes.current, "local validator must have a vote account");
    validatorVote = new PublicKey(votes.current[0].votePubkey);

    mint = await createMint(conn, payer, payer.publicKey, null, 6);
    ratePda = pda([Buffer.from("rate"), mint.toBuffer()]);

    await program.methods
      .initializeProtocol(feeRecipient.publicKey, validatorVote)
      .accounts({ protocol: protocolPda, authority: payer.publicKey, systemProgram: SystemProgram.programId })
      .rpc();
    await program.methods
      .initializeAdapter()
      .accounts({ adapter: adapterPda, authority: payer.publicKey, systemProgram: SystemProgram.programId })
      .rpc();
    holdingsAta = pda([Buffer.from("adapter_holdings"), mint.toBuffer()]);
    await program.methods
      .initAdapterHoldings()
      .accounts({
        adapter: adapterPda,
        mint,
        holdings: holdingsAta,
        authority: payer.publicKey,
        tokenProgram: anchor.utils.token.TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .rpc();
    await program.methods
      .setRate(RATE_MICRO)
      .accounts({ adapter: adapterPda, mint, rate: ratePda, authority: payer.publicKey, systemProgram: SystemProgram.programId })
      .rpc();

    feeRecipientAta = (await getOrCreateAssociatedTokenAccount(conn, payer, mint, feeRecipient.publicKey)).address;
    lenderAta = (await getOrCreateAssociatedTokenAccount(conn, payer, mint, lender.publicKey)).address;
    await fundSol(lender.publicKey, 5);
    await fundSol(feeRecipient.publicKey, 1);
    // Lender starts with 1,000,000 tUSD; the adapter holds 1,000,000 tUSD of
    // payout inventory.
    await mintTo(conn, payer, mint, lenderAta, payer, 1_000_000_000_000n);
    await mintTo(conn, payer, mint, holdingsAta, payer, 1_000_000_000_000n);
  });

  it("initializes the protocol with the clean fee stack at its hard maximums", async () => {
    const proto: any = await program.account.protocol.fetch(protocolPda);
    assert.equal(proto.originationBps, 50);
    assert.equal(proto.servicingBps, 10);
    assert.equal(proto.stakingSpreadBps, 1000);
    assert.equal(proto.feeRecipient.toBase58(), feeRecipient.publicKey.toBase58());
    assert.equal(proto.validatorVote.toBase58(), validatorVote.toBase58());
  });

  let borrower1: { kp: Keypair; vault: PublicKey; ata: PublicKey };
  let loan1: PublicKey;

  it("creates a vault; a sub-tranche deposit stays liquid (no staking)", async () => {
    borrower1 = await makeBorrower(3);
    await deposit(borrower1, 0.4);
    const v: any = await program.account.vault.fetch(borrower1.vault);
    assert.equal(v.liquidLamports.toString(), "400000000");
    assert.equal(v.stakedLamports.toString(), "0");
    assert.equal(v.stakePositionCount, 0);
  });

  it("funds borrower-posted terms exactly as posted", async () => {
    const lenderBefore = await tokenBal(lenderAta);
    const borrowerBefore = await tokenBal(borrower1.ata);
    const feeBefore = await tokenBal(feeRecipientAta);
    loan1 = await postAndFund(borrower1, 100_000_000, 500, 5); // 100 tUSD, 5%, 5y
    const loan: any = await program.account.loan.fetch(loan1);
    assert.equal(loan.principal.toString(), "100000000");
    assert.equal(loan.rateBps, 500);
    assert.equal(loan.holder.toBase58(), lender.publicKey.toBase58());
    assert.equal(loan.borrower.toBase58(), borrower1.kp.publicKey.toBase58());
    assert.equal(
      loan.unlockTime.toNumber() - loan.fundedAt.toNumber(),
      5 * SECONDS_PER_YEAR
    );
    assert.equal((await tokenBal(lenderAta)) - lenderBefore, -100_000_000n);
    // The lender disbursed exactly the posted 100 tUSD; the 0.5%
    // origination fee was netted out of the funding as it passed through,
    // so the borrower received +99.5 tUSD and owes the full 100.
    assert.equal((await tokenBal(borrower1.ata)) - borrowerBefore, 99_500_000n);
    // Origination 0.5%, routed out of the funding to the fee recipient.
    assert.equal((await tokenBal(feeRecipientAta)) - feeBefore, 500_000n);
  });

  it("rejects surrender before the loan's unlock", async () => {
    await expectError(
      program.methods
        .surrenderClaim(new BN(1_000_000))
        .accounts({
          vault: borrower1.vault,
          loan: loan1,
          holder: lender.publicKey,
          ...surrenderAccounts(loan1, lender, lenderAta),
        })
        .signers([lender])
        .rpc(),
      "LockoutActive"
    );
  });

  it("rejects a lockout above the 100-year sanity cap", async () => {
    const v: any = await program.account.vault.fetch(borrower1.vault);
    const offer = offerPda(borrower1.vault, v.offerCount as number);
    await expectError(
      program.methods
        .postOffer(mint, new BN(1_000_000), 100, 101, new BN(0))
        .accounts({ vault: borrower1.vault, offer, borrower: borrower1.kp.publicKey, systemProgram: SystemProgram.programId })
        .signers([borrower1.kp])
        .rpc(),
      "LockoutTooLong"
    );
  });

  it("transfer moves the claim whole — no fee taken, nothing minted", async () => {
    const holder2 = Keypair.generate();
    await fundSol(holder2.publicKey, 1);
    const vBefore: any = await program.account.vault.fetch(borrower1.vault);
    const loanBefore: any = await program.account.loan.fetch(loan1);
    await program.methods
      .transferClaim(holder2.publicKey)
      .accounts({
        protocol: protocolPda,
        vault: borrower1.vault,
        loan: loan1,
        holder: lender.publicKey,
        clock: SYSVAR_CLOCK_PUBKEY,
      })
      .signers([lender])
      .rpc();
    const loanAfter: any = await program.account.loan.fetch(loan1);
    const vAfter: any = await program.account.vault.fetch(borrower1.vault);
    // The claim arrives intact: full principal, same rank, new holder — and
    // the vault created no fee claim (loan count unchanged).
    assert.equal(loanAfter.principal.toString(), "100000000");
    assert.equal(loanAfter.rank.toString(), loanBefore.rank.toString());
    assert.equal(loanAfter.holder.toBase58(), holder2.publicKey.toBase58());
    assert.equal(vAfter.loanCount.toString(), vBefore.loanCount.toString());
  });

  it("auto-stakes whole SOL tranches on deposit via the Stake program", async () => {
    const b2 = await makeBorrower(5);
    (globalThis as any).b2 = b2;
    await deposit(b2, 2.5);
    const v: any = await program.account.vault.fetch(b2.vault);
    assert.equal(v.liquidLamports.toString(), "500000000");
    assert.equal(v.stakedLamports.toString(), "2000000000");
    assert.equal(v.stakePositionCount, 1);
    const stakeAcct = stakeAcctPda(b2.vault, 0);
    const info = await conn.getAccountInfo(stakeAcct);
    assert.isNotNull(info);
    assert.equal(info!.lamports, 2_000_000_000);
    // StakeStateV2 layout: delegation.voter at byte 100, stake at 132.
    const voter = new PublicKey(info!.data.subarray(100, 132));
    assert.equal(voter.toBase58(), validatorVote.toBase58());
    const delegated = Number(info!.data.readBigUInt64LE(132));
    assert.isAbove(delegated, 1_990_000_000, "delegated stake is the tranche minus the rent reserve");
  });

  it("pending surrender against staked collateral completes after deactivation", async () => {
    const b2 = (globalThis as any).b2 as { kp: Keypair; vault: PublicKey; ata: PublicKey };
    // 80 tUSD at 0.01 SOL = 0.8 SOL of cost against 0.5 SOL liquid -> pends.
    const loan = await postAndFund(b2, 80_000_000, 0, 0);
    const holderBefore = await tokenBal(lenderAta);
    await program.methods
      .surrenderClaim(new BN(80_000_000))
      .accounts({ vault: b2.vault, loan, holder: lender.publicKey, ...surrenderAccounts(loan, lender, lenderAta) })
      .signers([lender])
      .rpc();
    let loanAcct: any = await program.account.loan.fetch(loan);
    assert.deepEqual(loanAcct.status, { pendingSurrender: {} });
    const v: any = await program.account.vault.fetch(b2.vault);
    assert.equal(v.pendingLoanId.toString(), loanAcct.loanId.toString());

    // Deactivate the stake (borrower path), then wait out the epoch.
    const pos = stakePosPda(b2.vault, 0);
    const stakeAcct = stakeAcctPda(b2.vault, 0);
    await program.methods
      .deactivateStake()
      .accounts({ vault: b2.vault, stakePosition: pos, stakeAccount: stakeAcct, crank: b2.kp.publicKey, clock: SYSVAR_CLOCK_PUBKEY, stakeProgram: STAKE_PROGRAM_ID })
      .signers([b2.kp])
      .rpc();
    const deadline = Date.now() + 240_000;
    for (;;) {
      const epoch = await conn.getEpochInfo();
      const sinfo = await conn.getAccountInfo(stakeAcct);
      const deact = sinfo ? Number(sinfo.data.readBigUInt64LE(148)) : 0;
      if (deact !== 0 && epoch.epoch > deact) break;
      assert.isBelow(Date.now(), deadline, "stake deactivation epoch wait timed out");
      await new Promise((r) => setTimeout(r, 3000));
    }
    await program.methods
      .collectStake()
      .accounts({
        protocol: protocolPda,
        vault: b2.vault,
        stakePosition: pos,
        stakeAccount: stakeAcct,
        feeRecipient: feeRecipient.publicKey,
        crank: payer.publicKey,
        clock: SYSVAR_CLOCK_PUBKEY,
        stakeHistory: STAKE_HISTORY,
        stakeProgram: STAKE_PROGRAM_ID,
      })
      .rpc();
    await program.methods
      .completeSurrender()
      .accounts({ vault: b2.vault, loan, crank: payer.publicKey, ...surrenderAccounts(loan, lender, lenderAta) })
      .rpc();
    loanAcct = await program.account.loan.fetch(loan);
    assert.deepEqual(loanAcct.status, { repaid: {} });
    assert.equal((await tokenBal(lenderAta)) - holderBefore, 80_000_000n);
  });

  it("runs the senior-first waterfall with exact amounts on a full surrender", async () => {
    const b3 = await makeBorrower(3);
    await deposit(b3, 0.9);
    const loanA = await postAndFund(b3, 30_000_000, 0, 0); // senior
    const loanB = await postAndFund(b3, 20_000_000, 0, 0); // surrendered
    const loanC = await postAndFund(b3, 10_000_000, 0, 0); // junior, untouched
    const holderBefore = await tokenBal(lenderAta);
    const vaultSolBefore = ((await program.account.vault.fetch(b3.vault)) as any).liquidLamports.toNumber();
    await program.methods
      .surrenderClaim(new BN(20_000_000))
      .accounts({ vault: b3.vault, loan: loanB, holder: lender.publicKey, ...surrenderAccounts(loanB, lender, lenderAta) })
      .remainingAccounts([
        { pubkey: loanA, isWritable: true, isSigner: false },
        { pubkey: lenderAta, isWritable: true, isSigner: false },
        { pubkey: ratePda, isWritable: false, isSigner: false },
        { pubkey: holdingsAta, isWritable: true, isSigner: false },
      ])
      .signers([lender])
      .rpc();
    // Senior 30 + caller 20 paid in full, in tUSD, to the same holder wallet.
    assert.equal((await tokenBal(lenderAta)) - holderBefore, 50_000_000n);
    const a: any = await program.account.loan.fetch(loanA);
    const bAcct: any = await program.account.loan.fetch(loanB);
    const c: any = await program.account.loan.fetch(loanC);
    assert.deepEqual(a.status, { repaid: {} });
    // Burn-on-repayment (owner, Dec 28 2026): the SENIOR was paid in
    // full by someone else's surrender, so its claim instrument is
    // consumed by the vault in the same instruction — no live claim
    // left outstanding for a settled loan, whoever held it.
    assert.equal(a.holder.toBase58(), b3.vault.toBase58(), "senior paid in full: claim consumed by the vault");
    assert.deepEqual(bAcct.status, { repaid: {} });
    assert.equal(bAcct.holder.toBase58(), b3.vault.toBase58(), "consumed claim is held by the vault");
    // The junior was not paid at all: its claim stays live with its holder.
    assert.equal(c.holder.toBase58(), lender.publicKey.toBase58(), "junior untouched: claim stays with its holder");
    assert.deepEqual(c.status, { active: {} });
    assert.equal(c.principalOutstanding.toString(), "10000000");
    const vaultSolAfter = ((await program.account.vault.fetch(b3.vault)) as any).liquidLamports.toNumber();
    // 50 tUSD at 0.01 SOL/tUSD = exactly 0.5 SOL left the vault.
    assert.equal(vaultSolBefore - vaultSolAfter, 500_000_000);
  });

  it("burn-on-settlement: a non-caller claim written off in a paged settlement is consumed too", async () => {
    // Jim's ruling (Dec 28, 2026): a settled loan leaves NO claim,
    // whether it settled by full payment or by write-off — superseding
    // the boundary call that let a written-off non-caller keep its
    // instrument as a loss record. Construction: the surrender settles
    // across pages; the middle senior is written off in a NON-final
    // page (the zero-recovery gate binds only the final page), without
    // its holder surrendering anything, and must be consumed in the
    // same instruction. A later deposit lets the final page complete.
    const b11 = await makeBorrower(3);
    await deposit(b11, 0.3);
    const s1 = await postAndFund(b11, 20_000_000, 0, 0);
    const s2 = await postAndFund(b11, 20_000_000, 0, 0);
    const s3 = await postAndFund(b11, 20_000_000, 0, 0);
    const caller = await postAndFund(b11, 20_000_000, 0, 0);
    const holderBefore = await tokenBal(lenderAta);
    const page = (loan: PublicKey) => [
      { pubkey: loan, isWritable: true, isSigner: false },
      { pubkey: lenderAta, isWritable: true, isSigner: false },
      { pubkey: ratePda, isWritable: false, isSigner: false },
      { pubkey: holdingsAta, isWritable: true, isSigner: false },
    ];
    // Page 1 (filing): only s1 is presented; it is paid in full and
    // the surrender pends at cursor 1 with 0.1 SOL of liquid left.
    await program.methods
      .surrenderClaim(new BN(0))
      .accounts({ vault: b11.vault, loan: caller, holder: lender.publicKey, ...surrenderAccounts(caller, lender, lenderAta) })
      .remainingAccounts(page(s1))
      .signers([lender])
      .rpc();
    let v: any = await program.account.vault.fetch(b11.vault);
    assert.equal(v.pendingCursor.toNumber(), 1);
    // Page 2 (non-final): s2's 0.2 SOL cost meets only 0.1 SOL — it is
    // partially paid and written off, never surrendered by its holder.
    await program.methods
      .completeSurrender()
      .accounts({ vault: b11.vault, loan: caller, crank: payer.publicKey, ...surrenderAccounts(caller, lender, lenderAta) })
      .remainingAccounts(page(s2))
      .rpc();
    const s2Acct: any = await program.account.loan.fetch(s2);
    assert.deepEqual(s2Acct.status, { resolvedUnrecovered: {} });
    assert.equal(
      s2Acct.holder.toBase58(),
      b11.vault.toBase58(),
      "written-off non-caller claim is consumed by the vault in the same instruction"
    );
    v = await program.account.vault.fetch(b11.vault);
    assert.equal(v.totalShortfall.toString(), "10000000");
    // The borrower tops the vault up; the final page completes.
    await deposit(b11, 0.4);
    await program.methods
      .completeSurrender()
      .accounts({ vault: b11.vault, loan: caller, crank: payer.publicKey, ...surrenderAccounts(caller, lender, lenderAta) })
      .remainingAccounts(page(s3))
      .rpc();
    // s1 20 + s2 10 (partial) + s3 20 + caller 20 reached the holder.
    assert.equal((await tokenBal(lenderAta)) - holderBefore, 70_000_000n);
    const s3Acct: any = await program.account.loan.fetch(s3);
    assert.deepEqual(s3Acct.status, { repaid: {} });
    assert.equal(s3Acct.holder.toBase58(), b11.vault.toBase58());
    const cAcct: any = await program.account.loan.fetch(caller);
    assert.deepEqual(cAcct.status, { repaid: {} });
    assert.equal(cAcct.holder.toBase58(), b11.vault.toBase58());
    v = await program.account.vault.fetch(b11.vault);
    assert.equal(v.pendingLoanId, null);
  });

  it("burn-on-repayment: direct full repay consumes the claim; a partial repay keeps it", async () => {
    const b10 = await makeBorrower(3);
    await deposit(b10, 0.4);
    const loan = await postAndFund(b10, 20_000_000, 0, 0);
    const repayAccounts = {
      protocol: protocolPda,
      vault: b10.vault,
      loan,
      payer: b10.kp.publicKey,
      payerToken: b10.ata,
      holderToken: lenderAta,
      feeRecipient: feeRecipient.publicKey,
      clock: SYSVAR_CLOCK_PUBKEY,
      tokenProgram: anchor.utils.token.TOKEN_PROGRAM_ID,
    };
    // Partial repay (borrower received 19_900_000 net of the netted
    // origination fee; mint the difference plus the partial amount):
    // the claim stays live with its holder.
    await mintTo(conn, payer, mint, b10.ata, payer, 5_100_000n);
    await program.methods.repay(new BN(5_000_000)).accounts(repayAccounts).signers([b10.kp]).rpc();
    let l: any = await program.account.loan.fetch(loan);
    assert.deepEqual(l.status, { active: {} });
    assert.equal(l.holder.toBase58(), lender.publicKey.toBase58());
    assert.equal(l.principalOutstanding.toString(), "15000000");
    // Full repay of the remainder: the claim is consumed by the vault
    // in the same instruction that pays the loan in full.
    await program.methods.repay(new BN(15_000_000)).accounts(repayAccounts).signers([b10.kp]).rpc();
    l = await program.account.loan.fetch(loan);
    assert.deepEqual(l.status, { repaid: {} });
    assert.equal(l.holder.toBase58(), b10.vault.toBase58(), "paid in full: claim consumed by the vault");
  });

  it("partial surrender pays the ask and returns the claim", async () => {
    const b4 = await makeBorrower(3);
    await deposit(b4, 0.4);
    const loan = await postAndFund(b4, 50_000_000, 0, 0);
    const holderBefore = await tokenBal(lenderAta);
    await program.methods
      .surrenderClaim(new BN(20_000_000))
      .accounts({ vault: b4.vault, loan, holder: lender.publicKey, ...surrenderAccounts(loan, lender, lenderAta) })
      .signers([lender])
      .rpc();
    assert.equal((await tokenBal(lenderAta)) - holderBefore, 20_000_000n);
    const l: any = await program.account.loan.fetch(loan);
    assert.deepEqual(l.status, { active: {} });
    assert.equal(l.holder.toBase58(), lender.publicKey.toBase58());
    assert.equal(l.principal.toString(), "30000000");
  });

  it("draws servicing in SOL out of collateral, capped at what accrued", async () => {
    const b5 = await makeBorrower(3);
    await deposit(b5, 0.05);
    // Servicing basis (owner correction, Dec 27 2026) is the vault's
    // ENTIRE collateral — here the 0.05 SOL deposit — accruing only
    // while a loan is active; the ledger is vault-level, not per-loan.
    const loan = await postAndFund(b5, 50_000_000_000, 0, 0);
    await new Promise((r) => setTimeout(r, 15_000));
    // A small repay touches the loan: the instruction checkpoints the
    // vault accrual to that instant and settles it in SOL out of the
    // vault's collateral.
    await mintTo(conn, payer, mint, b5.ata, payer, 10_000_000n);
    const feeSolBefore = await conn.getBalance(feeRecipient.publicKey);
    const vaultBefore: any = await program.account.vault.fetch(b5.vault);
    await program.methods
      .repay(new BN(1_000_000))
      .accounts({
        protocol: protocolPda,
        vault: b5.vault,
        loan,
        payer: b5.kp.publicKey,
        payerToken: b5.ata,
        holderToken: lenderAta,
        feeRecipient: feeRecipient.publicKey,
        clock: SYSVAR_CLOCK_PUBKEY,
        tokenProgram: anchor.utils.token.TOKEN_PROGRAM_ID,
      })
      .signers([b5.kp])
      .rpc();
    const feeSolAfter = await conn.getBalance(feeRecipient.publicKey);
    const settled = feeSolAfter - feeSolBefore;
    assert.isAbove(settled, 0, "servicing must have accrued and settled");
    const vaultAfter: any = await program.account.vault.fetch(b5.vault);
    assert.equal(vaultAfter.servicingOutstandingLamports.toNumber(), 0, "the accrued aggregate was fully drawn");
    assert.equal(
      vaultBefore.liquidLamports.toNumber() - vaultAfter.liquidLamports.toNumber(),
      settled,
      "the settled servicing came out of the vault's collateral"
    );
  });

  it("writes off a shortfall and leaves the junior claim untouched", async () => {
    const b6 = await makeBorrower(3);
    await deposit(b6, 0.3); // 0.3 SOL against 0.4 SOL of senior+caller cost
    const s1 = await postAndFund(b6, 20_000_000, 0, 0);
    const s2 = await postAndFund(b6, 20_000_000, 0, 0);
    const j = await postAndFund(b6, 20_000_000, 0, 0);
    const holderBefore = await tokenBal(lenderAta);
    await program.methods
      .surrenderClaim(new BN(20_000_000))
      .accounts({ vault: b6.vault, loan: s2, holder: lender.publicKey, ...surrenderAccounts(s2, lender, lenderAta) })
      .remainingAccounts([
        { pubkey: s1, isWritable: true, isSigner: false },
        { pubkey: lenderAta, isWritable: true, isSigner: false },
        { pubkey: ratePda, isWritable: false, isSigner: false },
        { pubkey: holdingsAta, isWritable: true, isSigner: false },
      ])
      .signers([lender])
      .rpc();
    // Senior paid 20 in full; caller got the remaining 0.1 SOL = 10 tUSD.
    assert.equal((await tokenBal(lenderAta)) - holderBefore, 30_000_000n);
    const s2Acct: any = await program.account.loan.fetch(s2);
    assert.deepEqual(s2Acct.status, { resolvedUnrecovered: {} });
    const jAcct: any = await program.account.loan.fetch(j);
    assert.deepEqual(jAcct.status, { active: {} });
    assert.equal(jAcct.principal.toString(), "20000000");
    const v: any = await program.account.vault.fetch(b6.vault);
    // The shortfall is recorded on the vault aggregate (and in the
    // ShortfallRecorded event); the program keeps no per-loan shortfall field.
    assert.equal(v.totalShortfall.toString(), "10000000");
    assert.equal(v.loansShorted.toString(), "1");
    assert.isAbove(v.loansFullyRepaid.toNumber(), 0);
  });

  it("refuses a surrender that would recover zero for the caller", async () => {
    const b7 = await makeBorrower(3);
    await deposit(b7, 0.2); // exactly the senior's cost; nothing beyond it
    const s1 = await postAndFund(b7, 20_000_000, 0, 0); // senior: 0.2 SOL
    const caller = await postAndFund(b7, 20_000_000, 0, 0); // would recover 0
    const j = await postAndFund(b7, 20_000_000, 0, 0); // junior, untouched either way
    const holderBefore = await tokenBal(lenderAta);
    await expectError(
      program.methods
        .surrenderClaim(new BN(0))
        .accounts({ vault: b7.vault, loan: caller, holder: lender.publicKey, ...surrenderAccounts(caller, lender, lenderAta) })
        .remainingAccounts([
          { pubkey: s1, isWritable: true, isSigner: false },
          { pubkey: lenderAta, isWritable: true, isSigner: false },
          { pubkey: ratePda, isWritable: false, isSigner: false },
          { pubkey: holdingsAta, isWritable: true, isSigner: false },
        ])
        .signers([lender])
        .rpc(),
      "SurrenderRecoversNothing"
    );
    // Nothing moved: nobody was paid, both attempted claims stand in full,
    // the junior is intact, the collateral is untouched, no shortfall.
    assert.equal((await tokenBal(lenderAta)) - holderBefore, 0n);
    const s1Acct: any = await program.account.loan.fetch(s1);
    assert.deepEqual(s1Acct.status, { active: {} });
    assert.equal(s1Acct.principal.toString(), "20000000");
    const cAcct: any = await program.account.loan.fetch(caller);
    assert.deepEqual(cAcct.status, { active: {} });
    assert.equal(cAcct.principal.toString(), "20000000");
    assert.equal(cAcct.holder.toBase58(), lender.publicKey.toBase58());
    const jAcct: any = await program.account.loan.fetch(j);
    assert.deepEqual(jAcct.status, { active: {} });
    assert.equal(jAcct.principal.toString(), "20000000");
    const v: any = await program.account.vault.fetch(b7.vault);
    assert.equal(v.liquidLamports.toNumber(), 200_000_000);
    assert.equal(v.totalShortfall.toString(), "0");
    assert.equal(v.loansShorted.toString(), "0");
    assert.equal(v.pendingLoanId, null);
  });

  it("refuses a partial surrender that would recover zero for the caller", async () => {
    const b8 = await makeBorrower(3);
    await deposit(b8, 0.2); // senior consumes everything
    const s1 = await postAndFund(b8, 20_000_000, 0, 0);
    const caller = await postAndFund(b8, 20_000_000, 0, 0);
    const holderBefore = await tokenBal(lenderAta);
    await expectError(
      program.methods
        .surrenderClaim(new BN(10_000_000)) // partial ask, still zero recovery
        .accounts({ vault: b8.vault, loan: caller, holder: lender.publicKey, ...surrenderAccounts(caller, lender, lenderAta) })
        .remainingAccounts([
          { pubkey: s1, isWritable: true, isSigner: false },
          { pubkey: lenderAta, isWritable: true, isSigner: false },
          { pubkey: ratePda, isWritable: false, isSigner: false },
          { pubkey: holdingsAta, isWritable: true, isSigner: false },
        ])
        .signers([lender])
        .rpc(),
      "SurrenderRecoversNothing"
    );
    assert.equal((await tokenBal(lenderAta)) - holderBefore, 0n);
    const cAcct: any = await program.account.loan.fetch(caller);
    assert.deepEqual(cAcct.status, { active: {} });
    assert.equal(cAcct.principal.toString(), "20000000");
    const v: any = await program.account.vault.fetch(b8.vault);
    assert.equal(v.totalShortfall.toString(), "0");
    assert.equal(v.pendingLoanId, null);
  });

  it("executes a surrender whose recovery is tiny but above zero", async () => {
    const b9 = await makeBorrower(3);
    await deposit(b9, 0.21); // the senior's 0.2 SOL, plus 0.01 SOL beyond it
    const s1 = await postAndFund(b9, 20_000_000, 0, 0);
    const caller = await postAndFund(b9, 20_000_000, 0, 0);
    const holderBefore = await tokenBal(lenderAta);
    await program.methods
      .surrenderClaim(new BN(0))
      .accounts({ vault: b9.vault, loan: caller, holder: lender.publicKey, ...surrenderAccounts(caller, lender, lenderAta) })
      .remainingAccounts([
        { pubkey: s1, isWritable: true, isSigner: false },
        { pubkey: lenderAta, isWritable: true, isSigner: false },
        { pubkey: ratePda, isWritable: false, isSigner: false },
        { pubkey: holdingsAta, isWritable: true, isSigner: false },
      ])
      .signers([lender])
      .rpc();
    // Senior 20 in full; caller got the remaining 0.01 SOL = 1 tUSD, and
    // the other 19 are a recorded shortfall — partial recovery stays
    // callable; only ZERO is refused.
    assert.equal((await tokenBal(lenderAta)) - holderBefore, 21_000_000n);
    const cAcct: any = await program.account.loan.fetch(caller);
    assert.deepEqual(cAcct.status, { resolvedUnrecovered: {} });
    const v: any = await program.account.vault.fetch(b9.vault);
    assert.equal(v.totalShortfall.toString(), "19000000");
    assert.equal(v.loansShorted.toString(), "1");
  });

  it("fee ratchet: raises fail, lowering works, re-raising to the old level fails", async () => {
    // Above the hard maximums the program reports FeeAboveCap (cap check
    // runs before the ratchet check).
    await expectError(
      program.methods
        .updateFees(51, 10, 1000)
        .accounts({ protocol: protocolPda, authority: payer.publicKey })
        .rpc(),
      "FeeAboveCap"
    );
    await expectError(
      program.methods
        .updateFees(25, 10, 1001)
        .accounts({ protocol: protocolPda, authority: payer.publicKey })
        .rpc(),
      "FeeAboveCap"
    );
    await program.methods
      .updateFees(25, 10, 1000)
      .accounts({ protocol: protocolPda, authority: payer.publicKey })
      .rpc();
    const proto: any = await program.account.protocol.fetch(protocolPda);
    assert.equal(proto.originationBps, 25);
    await expectError(
      program.methods
        .updateFees(50, 10, 1000)
        .accounts({ protocol: protocolPda, authority: payer.publicKey })
        .rpc(),
      "FeeRaiseNotAllowed"
    );
  });
});
