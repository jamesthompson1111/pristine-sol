// LiteSVM variant of tests/pristine-sol.ts — identical test cases and
// assertions, different harness. THIS is the suite that runs in this
// environment; see REALITY.md for why.
//
// Why not a real local validator: this VM's sandbox blocks unconnected-UDP
// sends (EPERM), which kills QUIC TPU forwarding, so no transaction can be
// submitted to solana-test-validator from inside the sandbox (RPC
// sendTransaction, `solana program deploy`, and the faucet all fail the
// same way). Bankrun was tried next: its bundled solana-program-test 1.18
// runtime refuses the Agave-3-built program ("Program is not deployed").
// LiteSVM runs the same .so in-process on a current SVM: no networking, a
// funded payer, a small custom epoch schedule (64 slots/epoch, like the
// planned local validator) and a settable clock — which the
// stake-deactivation and servicing tests need.
//
// Harness differences from the canonical file:
//   - provider: a minimal Anchor provider shim over LiteSVM
//   - the validator vote account is created in the harness (VoteProgram)
//     instead of discovered via getVoteAccounts()
//   - spl-token RPC helpers (createMint/mintTo/approve/ATA creation) are
//     replaced with instruction builders sent through the provider, because
//     the shim connection has no sendTransaction
//   - the stake epoch wait warps slots instead of polling a live clock
//   - the servicing wait advances the Clock sysvar instead of sleeping
//   - balance reads go through the SVM directly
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
// Resolved relative to the project root (mocha runs from solana/).
const idl = JSON.parse(readFileSync("target/idl/pristine_sol.json", "utf-8"));

const PROGRAM_ID = new PublicKey("3saBUgv18krHGNgKE149rBLemQp1c5YgeRUx9NjfuSuN");
const SLOTS_PER_EPOCH = 64n;

const SECONDS_PER_YEAR = 31_536_000;
const STAKE_HISTORY = new PublicKey("SysvarStakeHistory1111111111111111111111111");
const STAKE_CONFIG = new PublicKey("StakeConfig11111111111111111111111111111111");
const STAKE_PROGRAM_ID = new PublicKey("Stake11111111111111111111111111111111111111");
// 1 tUSD = 0.01 SOL, expressed as lamports-per-whole-token x 1e6.
const RATE_MICRO = new BN("10000000000000");

describe("pristine-sol (litesvm)", () => {
  let svm: LiteSVM;
  let provider: any;
  let program: Program<any>;
  let conn: any; // provider-shim connection (getAccountInfo etc.)
  let payer: Keypair;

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
    const tx = new Transaction().add(
      SystemProgram.transfer({
        fromPubkey: payer.publicKey,
        toPubkey: to,
        lamports: Math.round(sol * LAMPORTS_PER_SOL),
      })
    );
    await provider.sendAndConfirm(tx);
  }

  async function tokenBal(ata: PublicKey): Promise<bigint> {
    const info = await conn.getAccountInfo(ata);
    return AccountLayout.decode(info.data).amount;
  }

  async function createAta(owner: PublicKey): Promise<PublicKey> {
    const ata = getAssociatedTokenAddressSync(mint, owner);
    const tx = new Transaction().add(
      createAssociatedTokenAccountInstruction(payer.publicKey, ata, owner, mint)
    );
    await provider.sendAndConfirm(tx);
    return ata;
  }

  async function mintTokens(ata: PublicKey, amount: bigint) {
    const tx = new Transaction().add(
      createMintToInstruction(mint, ata, payer.publicKey, amount)
    );
    await provider.sendAndConfirm(tx);
  }

  async function approveDelegate(owner: Keypair, ata: PublicKey, delegate: PublicKey, amount: bigint) {
    const tx = new Transaction().add(
      createApproveInstruction(ata, delegate, owner.publicKey, amount)
    );
    await provider.sendAndConfirm(tx, [owner]);
  }

  async function makeBorrower(sol: number) {
    const kp = Keypair.generate();
    await fundSol(kp.publicKey, sol);
    await program.methods
      .createVault()
      .accounts({ vault: vaultPda(kp.publicKey), borrower: kp.publicKey, systemProgram: SystemProgram.programId })
      .signers([kp])
      .rpc();
    const ata = await createAta(kp.publicKey);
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
    // Borrower approves the vault PDA as delegate for the origination fee.
    await approveDelegate(b.kp, b.ata, b.vault, BigInt(amountUnits));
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
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .signers([lender])
      .rpc();
    return loan;
  }

  function surrenderAccounts() {
    return {
      protocol: protocolPda,
      adapter: adapterPda,
      adapterSink: adapterSinkPda,
      adapterHoldings: holdingsAta,
      rate: ratePda,
      holderToken: lenderAta,
      clock: SYSVAR_CLOCK_PUBKEY,
      tokenProgram: TOKEN_PROGRAM_ID,
    };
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

  async function currentTimestamp(): Promise<bigint> {
    return svm.getClock().unixTimestamp;
  }

  async function advanceClockSeconds(n: number) {
    const c = svm.getClock();
    svm.setClock(
      new Clock(c.slot, c.epochStartTimestamp, c.epoch, c.leaderScheduleEpoch, c.unixTimestamp + BigInt(n))
    );
  }

  // Warp to the first slot of the given epoch, never letting the clock's
  // unix timestamp move backwards (instruction logic reads it).
  async function warpToEpoch(epoch: number) {
    const before = svm.getClock();
    svm.warpToSlot(BigInt(epoch) * SLOTS_PER_EPOCH);
    const after = svm.getClock();
    if (after.unixTimestamp < before.unixTimestamp) {
      svm.setClock(
        new Clock(after.slot, before.epochStartTimestamp, after.epoch, after.leaderScheduleEpoch, before.unixTimestamp)
      );
    }
  }

  before(async () => {
    svm = new LiteSVM();
    svm.addProgramFromFile(PROGRAM_ID, "target/deploy/pristine_sol.so");
    svm.setEpochSchedule(new EpochSchedule(SLOTS_PER_EPOCH, SLOTS_PER_EPOCH, false, 0n, 0n));
    const startTs = BigInt(Math.floor(Date.now() / 1000));
    svm.setClock(new Clock(0n, startTs, 0n, 1n, startTs));
    payer = Keypair.generate();
    // LiteSVM's airdrop credits once per account and rejects very large
    // amounts; 1e14 lamports (100,000 SOL) is far beyond the suite's needs.
    svm.airdrop(payer.publicKey, 100_000_000_000_000n);

    conn = {
      getAccountInfo: async (pk: PublicKey) => {
        const a = svm.getAccount(pk);
        if (!a) return null;
        return {
          lamports: Number(a.lamports),
          owner: a.owner,
          executable: a.executable,
          data: Buffer.from(a.data),
          rentEpoch: 0,
        };
      },
      getAccountInfoAndContext: async (pk: PublicKey) => {
        const value = await conn.getAccountInfo(pk);
        return { context: { slot: Number(svm.getClock().slot) }, value };
      },
      getLatestBlockhash: async () => ({
        blockhash: svm.latestBlockhash(),
        lastValidBlockHeight: 0n,
      }),
      getMinimumBalanceForRentExemption: async (len: number) =>
        Number(svm.minimumBalanceForRentExemption(BigInt(len))),
    };
    async function sendAndConfirm(tx: Transaction, signers: Keypair[] = []) {
      // Rotate the blockhash per transaction, like a real chain: LiteSVM's
      // latest blockhash never changes on its own (verified — it is
      // constant across slot warps), so two identical instructions (e.g.
      // repeated SPL approve calls for the same amount) would otherwise
      // produce the same signature and the second would be rejected as
      // AlreadyProcessed.
      svm.expireBlockhash();
      tx.feePayer = tx.feePayer ?? payer.publicKey;
      tx.recentBlockhash = svm.latestBlockhash();
      // NOTE: sign all at once — sequential partialSign calls lose earlier
      // signatures with this @solana/web3.js version.
      const all = [payer, ...signers.filter((s) => !s.publicKey.equals(payer.publicKey))];
      tx.sign(...all);
      const res: any = svm.sendTransaction(tx);
      const err = typeof res.err === "function" ? res.err() : res.err;
      if (err !== null && err !== undefined) {
        const meta = typeof res.meta === "function" ? res.meta() : res;
        const logs: string[] = meta && meta.logs ? meta.logs() : [];
        const e: any = new Error(
          "tx failed: " + JSON.stringify(err) + " | logs: " + logs.slice(-5).join(" | ")
        );
        e.logs = logs;
        throw e;
      }
      return "litesvm";
    }
    provider = {
      connection: conn,
      wallet: {
        publicKey: payer.publicKey,
        payer,
        signTransaction: async (t: Transaction) => {
          t.sign(payer);
          return t;
        },
        signAllTransactions: async (ts: Transaction[]) => ts,
      },
      publicKey: payer.publicKey,
      sendAndConfirm,
      send: sendAndConfirm,
    };
    anchor.setProvider(provider);
    program = new Program(idl, provider);

    protocolPda = pda([Buffer.from("protocol")]);
    adapterPda = pda([Buffer.from("adapter")]);
    adapterSinkPda = pda([Buffer.from("adapter_sink")]);

    // Create a real vote account for the protocol to delegate stake to.
    const node = Keypair.generate();
    const voteKp = Keypair.generate();
    const voteTx = VoteProgram.createAccount({
      fromPubkey: payer.publicKey,
      votePubkey: voteKp.publicKey,
      voteInit: {
        nodePubkey: node.publicKey,
        authorizedVoter: node.publicKey,
        authorizedWithdrawer: node.publicKey,
        commission: 0,
      },
      lamports: Number(svm.minimumBalanceForRentExemption(BigInt(VoteProgram.space))),
      space: VoteProgram.space,
    });
    await provider.sendAndConfirm(voteTx, [voteKp, node]);
    validatorVote = voteKp.publicKey;

    // Test mint (tUSD, 6dp), created with raw instructions.
    const mintKp = Keypair.generate();
    mint = mintKp.publicKey;
    const mintRent = await conn.getMinimumBalanceForRentExemption(MINT_SIZE);
    const mintTx = new Transaction().add(
      SystemProgram.createAccount({
        fromPubkey: payer.publicKey,
        newAccountPubkey: mint,
        space: MINT_SIZE,
        lamports: mintRent,
        programId: TOKEN_PROGRAM_ID,
      }),
      createInitializeMintInstruction(mint, 6, payer.publicKey, null)
    );
    await provider.sendAndConfirm(mintTx, [mintKp]);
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
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .rpc();
    await program.methods
      .setRate(RATE_MICRO)
      .accounts({ adapter: adapterPda, mint, rate: ratePda, authority: payer.publicKey, systemProgram: SystemProgram.programId })
      .rpc();

    feeRecipientAta = await createAta(feeRecipient.publicKey);
    lenderAta = await createAta(lender.publicKey);
    await fundSol(lender.publicKey, 5);
    await fundSol(feeRecipient.publicKey, 1);
    // Lender starts with 1,000,000 tUSD; the adapter holds 1,000,000 tUSD of
    // payout inventory.
    await mintTokens(lenderAta, 1_000_000_000_000n);
    await mintTokens(holdingsAta, 1_000_000_000_000n);
  });

  it("initializes the protocol with the clean fee stack at its hard maximums", async () => {
    const proto: any = await program.account.protocol.fetch(protocolPda);
    assert.equal(proto.originationBps, 50);
    assert.equal(proto.servicingBps, 10);
    assert.equal(proto.transferBps, 50);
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
    // Borrower receives the full 100 tUSD and pays the 0.5% origination fee
    // out of the same account in the same instruction: net +99.5 tUSD. The
    // principal itself is never netted (lender is out the full amount).
    assert.equal((await tokenBal(borrower1.ata)) - borrowerBefore, 99_500_000n);
    // Origination 0.5% paid by the borrower on top, never netted.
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
          ...surrenderAccounts(),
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

  it("transfer haircut slices a same-rank fee claim; total claims conserved", async () => {
    const holder2 = Keypair.generate();
    await fundSol(holder2.publicKey, 1);
    const vBefore: any = await program.account.vault.fetch(borrower1.vault);
    const slice = loanPda(borrower1.vault, vBefore.loanCount as number);
    const loanBefore: any = await program.account.loan.fetch(loan1);
    await program.methods
      .transferClaim(holder2.publicKey)
      .accounts({
        protocol: protocolPda,
        vault: borrower1.vault,
        loan: loan1,
        feeLoan: slice,
        holder: lender.publicKey,
        clock: SYSVAR_CLOCK_PUBKEY,
        systemProgram: SystemProgram.programId,
      })
      .signers([lender])
      .rpc();
    const loanAfter: any = await program.account.loan.fetch(loan1);
    const sliceAcct: any = await program.account.loan.fetch(slice);
    // 0.5% of 100 tUSD = 0.5 tUSD shaved to the fee claim.
    assert.equal(sliceAcct.principal.toString(), "500000");
    assert.equal(loanAfter.principal.toString(), "99500000");
    assert.equal(sliceAcct.rank.toString(), loanBefore.rank.toString());
    assert.isTrue(sliceAcct.isFeeClaim);
    assert.equal(sliceAcct.holder.toBase58(), feeRecipient.publicKey.toBase58());
    assert.equal(loanAfter.holder.toBase58(), holder2.publicKey.toBase58());
    assert.equal(
      loanAfter.principal.toNumber() + sliceAcct.principal.toNumber(),
      100_000_000
    );
  });

  // SKIPPED in LiteSVM only: LiteSVM 0.8's bundled vote program writes
  // VoteStateV4 state that its own bundled stake program cannot
  // deserialize, so StakeProgram.delegate fails with "invalid account data
  // for instruction" even for the canonical @solana/web3.js
  // create-and-delegate flow (verified in isolation — no Pristine code
  // involved). The staking path is covered by the canonical suite
  // (tests/pristine-sol.ts) against a real runtime (local validator /
  // devnet), where delegation works.
  it.skip("auto-stakes whole SOL tranches on deposit via the Stake program", async () => {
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

  // SKIPPED in LiteSVM only: depends on a delegated stake position (see
  // the note on the auto-stake test above). Covered by the canonical suite
  // against a real runtime.
  it.skip("pending surrender against staked collateral completes after deactivation", async () => {
    const b2 = (globalThis as any).b2 as { kp: Keypair; vault: PublicKey; ata: PublicKey };
    // 80 tUSD at 0.01 SOL = 0.8 SOL of cost against 0.5 SOL liquid -> pends.
    const loan = await postAndFund(b2, 80_000_000, 0, 0);
    const holderBefore = await tokenBal(lenderAta);
    await program.methods
      .surrenderClaim(new BN(80_000_000))
      .accounts({ vault: b2.vault, loan, holder: lender.publicKey, ...surrenderAccounts() })
      .signers([lender])
      .rpc();
    let loanAcct: any = await program.account.loan.fetch(loan);
    assert.deepEqual(loanAcct.status, { pendingSurrender: {} });
    const v: any = await program.account.vault.fetch(b2.vault);
    assert.equal(v.pendingLoanId.toString(), loanAcct.loanId.toString());

    // Deactivate the stake (borrower path), then warp past the deactivation
    // epoch (a live validator would take an epoch; bankrun warps).
    const pos = stakePosPda(b2.vault, 0);
    const stakeAcct = stakeAcctPda(b2.vault, 0);
    await program.methods
      .deactivateStake()
      .accounts({ vault: b2.vault, stakePosition: pos, stakeAccount: stakeAcct, crank: b2.kp.publicKey, clock: SYSVAR_CLOCK_PUBKEY, stakeProgram: STAKE_PROGRAM_ID })
      .signers([b2.kp])
      .rpc();
    const sinfo = await conn.getAccountInfo(stakeAcct);
    const deact = Number(sinfo!.data.readBigUInt64LE(148));
    assert.isAbove(deact, 0, "stake account carries a deactivation epoch");
    await warpToEpoch(deact + 2);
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
      .accounts({ vault: b2.vault, loan, crank: payer.publicKey, ...surrenderAccounts() })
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
      .accounts({ vault: b3.vault, loan: loanB, holder: lender.publicKey, ...surrenderAccounts() })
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
    assert.deepEqual(bAcct.status, { repaid: {} });
    assert.equal(bAcct.holder.toBase58(), b3.vault.toBase58(), "consumed claim is held by the vault");
    assert.deepEqual(c.status, { active: {} });
    assert.equal(c.principal.toString(), "10000000");
    const vaultSolAfter = ((await program.account.vault.fetch(b3.vault)) as any).liquidLamports.toNumber();
    // 50 tUSD at 0.01 SOL/tUSD = exactly 0.5 SOL left the vault.
    assert.equal(vaultSolBefore - vaultSolAfter, 500_000_000);
  });

  it("partial surrender pays the ask and returns the claim", async () => {
    const b4 = await makeBorrower(3);
    await deposit(b4, 0.4);
    const loan = await postAndFund(b4, 50_000_000, 0, 0);
    const holderBefore = await tokenBal(lenderAta);
    await program.methods
      .surrenderClaim(new BN(20_000_000))
      .accounts({ vault: b4.vault, loan, holder: lender.publicKey, ...surrenderAccounts() })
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
    // 50,000 tUSD principal -> 500 SOL servicing basis at the mock rate.
    const loan = await postAndFund(b5, 50_000_000_000, 0, 0);
    // Advance the clock 30s so servicing accrues (a live run would sleep).
    await advanceClockSeconds(30);
    // A small repay touches the loan: the instruction accrues servicing to
    // that instant and settles it in SOL out of the vault's collateral.
    // (Accrual is lazy — the stored ledger only moves when the loan is
    // touched — so the assertions read the post-repay settlement record.)
    await mintTokens(b5.ata, 10_000_000n);
    const feeSolBefore = svm.getBalance(feeRecipient.publicKey);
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
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .signers([b5.kp])
      .rpc();
    const loanAfter: any = await program.account.loan.fetch(loan);
    const settled = loanAfter.servicingPaidLamports.toNumber();
    assert.isAbove(settled, 0, "servicing must have accrued and settled");
    const feeSolAfter = svm.getBalance(feeRecipient.publicKey);
    assert.equal(feeSolAfter - feeSolBefore, BigInt(settled), "fee recipient gained exactly the settled servicing, in SOL");
    const vaultAfter: any = await program.account.vault.fetch(b5.vault);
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
      .accounts({ vault: b6.vault, loan: s2, holder: lender.publicKey, ...surrenderAccounts() })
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

  it("fee ratchet: raises fail, lowering works, re-raising to the old level fails", async () => {
    // Above the hard maximums the program reports FeeAboveCap (cap check
    // runs before the ratchet check).
    await expectError(
      program.methods
        .updateFees(51, 10, 50, 1000)
        .accounts({ protocol: protocolPda, authority: payer.publicKey })
        .rpc(),
      "FeeAboveCap"
    );
    await expectError(
      program.methods
        .updateFees(25, 10, 50, 1001)
        .accounts({ protocol: protocolPda, authority: payer.publicKey })
        .rpc(),
      "FeeAboveCap"
    );
    await program.methods
      .updateFees(25, 10, 50, 1000)
      .accounts({ protocol: protocolPda, authority: payer.publicKey })
      .rpc();
    const proto: any = await program.account.protocol.fetch(protocolPda);
    assert.equal(proto.originationBps, 25);
    await expectError(
      program.methods
        .updateFees(50, 10, 50, 1000)
        .accounts({ protocol: protocolPda, authority: payer.publicKey })
        .rpc(),
      "FeeRaiseNotAllowed"
    );
  });
});
