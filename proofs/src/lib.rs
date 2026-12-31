//! Kani proof harnesses for Pristine Sol — the Solana-side analogue of
//! the Halmos layer that covers Pristine Cash (see
//! `../../pristine/contracts-project/VERIFICATION.md` layer 2, and
//! `../proofs/REPORT.md` for the property mapping and results).
//!
//! Run with: `cargo kani` (from this directory).
//!
//! Every harness calls the program's OWN functions
//! (`pristine_sol::logic::*`) over symbolic inputs. The Solana runtime
//! (accounts, CPI, clock sysvar) is stubbed by construction: the
//! harnesses only touch the program's pure logic core, and handler-level
//! guards that sit outside that core are reported as
//! by-construction in REPORT.md, never as proven.
//!
//! Scoping (stated here and in REPORT.md, mirroring the Halmos runs'
//! own scoping discipline): timestamps are symbolic within a
//! 200-year envelope (ELAPSED_MAX), the servicing basis is bounded by
//! roughly twice the lamports that will ever exist (BASIS_MAX), rates
//! are bounded by the protocol's own caps, and adapter quotes are
//! considered on paths where they are representable in u64 (an
//! unrepresentable quote errors the instruction on-chain — a safe
//! failure, proven separately in quotes.rs). An unbounded-clock
//! counterexample for the accrual product lives in
//! `proofs/observations/` and is documented in REPORT.md.
#![cfg(kani)]

pub mod common;
pub mod fees;
pub mod accrual;
pub mod origination;
pub mod unlock;
pub mod quotes;
pub mod waterfall;
pub mod settlement;
