'use strict';
/**
 * Wallet Mirror configuration.
 *
 * LOCKED values are Eric rulings (Dec 4 2026, via Orchestrator card t94s300)
 * — see wallet-mirror-spec-v1.md §0.1 / task-split.md "Status after v1".
 * OPEN values are still-open WQs: they ship at the spec's default-off
 * behaviour (spec §0 "unanswered-WQ rule"); changing one is a one-line edit.
 * ENGINEER values are implementation choices the tickets leave to the
 * Trading Engineer; each is recorded here with its reason.
 */

const LOCKED = Object.freeze({
  MIRROR_HOP_MODE: 'collapse',          // WQ-01 a1
  MIRROR_HOP_USD_LEG: 'first',          // WQ-01 a1
  MIRROR_COST_BASIS: 'paper-desk',      // WQ-02 b
  MIRROR_PREWINDOW_MODE: 'skip',        // WQ-03 a
  MIRROR_WINDOW_DAYS: 30,               // WQ-04 a, superseded by Eric's rulings 2026-12-12: 30 days (was 7; briefly 90 earlier the same day)
  MIRROR_FEES_MODE: 'none',             // WQ-06 a ("before fees")
  MIRROR_MAX_ROWS: 300,                 // WQ-08 b, superseded by Eric's ruling 2026-12-12: the 300 most recent swaps (was 2000)
  MIRROR_CHALLENGE_TTL_SECONDS: 300,    // WQ-09 a (challenge only)
  // Spec v1.1 (Eric, 11:30 PM ET direct; 11:31 PM ET card t96s313):
  MIRROR_PROOF_TTL_SECONDS: 86400,      // WQ-09 as amended: 24 h, survives tab close, cleared on disconnect/switch (TE-5)
  MIRROR_REFRESH_MODE: 'manual',        // WQ-13 (TE-9)
  MIRROR_CACHE_SECONDS: 300,            // WQ-13: per proven wallet (TE-9)
});

// Closed after v1.1 (Eric, 11:41 PM ET, relayed by the Orchestrator; spec v1.2):
// former CONFLICTS C-1, C-2, C-3. Locked; each is still a one-line value.
const RULED = Object.freeze({
  // C-3: cash-like mints (exactly these three). Sources, read Dec 4 2026:
  //  WSOL — go/no-go sample (02-trades-solana-w1.json) and spec v1.2 §13.
  //  USDC — Circle, "USDC contract addresses", Mainnet table, row "Solana":
  //         https://developers.circle.com/stablecoins/usdc-contract-addresses
  //  USDT — Tether, "Supported Protocols and Integration Guidelines",
  //         "Solana Token via Solana Blockchain" (USD₮ contract address):
  //         https://tether.to/en/supported-protocols/
  MIRROR_CASHLIKE_MINTS: Object.freeze([
    'So11111111111111111111111111111111111111112', // WSOL
    'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', // USDC (Circle)
    'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', // USDT (Tether)
  ]),
  // C-1: a multi-hop swap's side comes from its cash-like END (spending
  // cash-like = buy, receiving cash-like = sell). Neither end cash-like ⇒
  // skipped + counted; both ends ⇒ the cash-like skip below.
  MIRROR_HOP_SIDE_MODE: 'cashlike-end',
  // C-2: ask CoinGecko for anomalous rows (include_anomalous=true), then
  // exclude and count them. They count toward the row cap.
  MIRROR_REQUEST_ANOMALOUS: true,
});

const OPEN = Object.freeze({
  ...RULED,
  MIRROR_SKIP_CASHLIKE: true,           // WQ-16 default-off = skip + count
  MIRROR_EXCLUDE_ANOMALOUS: true,       // WQ-18 default-off = exclude + count
  MIRROR_TIE_BREAK: 'none',             // WQ-17 default-off = no added tie-break
  MIRROR_SHOW_SCORE: true,              // WQ-10 REVERSED (Eric, 2026-12-15): the Mirror grades the wallet — the same Habit Score as the paper desk, over the wallet's opens in the window; the grade is the competition qualifier
  MIRROR_CACHE_FAILED: false,           // WQ-24 default (a); when on, caches PAGE_FAILED PARTIAL only — never a no-row error (§11.17 V-1)
  MIRROR_COST_COLUMNS: 'base',          // WQ-11 extras off: flagged vs clean sums + still-open list only
});

const ENGINEER = Object.freeze({
  MIRROR_PRO_BASE: 'https://pro-api.coingecko.com/api/v3', // wallet endpoints are pro-host only
  MIRROR_PER_PAGE: 300,                 // TE-2 / spec P1
  MIRROR_API_MAX_WINDOW_DAYS: 30,       // TE-1 measurements: CoinGecko rejects a from/to span over 30 days (HTTP 400) — wider windows are walked in ≤30-day chunks, newest first
  MIRROR_REQUEST_TIMEOUT_MS: 15000,     // TE-1: per-page server timeout (app uses 8 s for browser loads; 300-row pages are larger)
  MIRROR_RETRY_LIMIT: 0,                // TE-2: no automatic retry — stop, keep rows, report the reason
  MIRROR_DIV_SCALE: 40,                 // P3: decimal places kept on division, rounded half away from zero
});

module.exports = { LOCKED, RULED, OPEN, ENGINEER };
