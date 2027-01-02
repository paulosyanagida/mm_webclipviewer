//! Raindrop.io sync infrastructure layer (Phase 5 Slice 5A — REQ-SYNC-01/04, ADR-01/02/03/04/08).
//!
//! This module is the network/auth/rate-control foundation. It contains no sync engine:
//! 3-way merge lives in Slice 5B, the sync-center UI in Slice 5C. Everything here is
//! hermetic — tests run against loopback mock servers with injected clocks.

pub mod client;
pub mod merge;
pub mod rate_limit;
pub mod resolution;
pub mod sync_engine;
#[doc(hidden)]
pub mod testing;
pub mod token;
pub mod types;
