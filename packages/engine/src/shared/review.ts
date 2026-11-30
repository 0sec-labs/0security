import type { ScanDepth, OutputFormat, RuntimeMode, AssessmentAccessProgram } from "./scan-config.js";
import type { Severity } from "./attack-template.js";
import type { Finding } from "./finding.js";
import type { ReviewCheckResult, ReportSummary } from "./scan-report.js";
import type { TokenUsage } from "./audit.js";

// ── Source Code Review (0 review) ──

/**
 * Review profile selects the prompt + harness strategy.
 *
 * - `default`: application-layer review (web, JS/TS/Python/Go business logic).
 * - `c-library`: foundational C/C++ libraries — memory safety, integer
 *   bugs, allocation paths. Pairs with the tier-1/2/3 harness scaffolder.
 * - `linux-kernel`: Linux kernel source review — syscall/ioctl/netlink
 *   surface, copy_from_user discipline, refcount races, skb cow/share
 *   violations (Dirty Frag class), TOCTOU on inode fields. Static-only;
 *   verification phase is 0#271 (kernel oracle) and 0#272
 *   (syzkaller harness scaffold).
 * - `cardano-onchain`: Cardano on-chain smart-contract review (Aiken /
 *   Plutus / Plutarch). EUTXO validator *logic* bugs — double satisfaction,
 *   missing signer checks, unconserved value, unauthorized mint, datum
 *   trust, staking/withdrawal tricks. No memory-safety surface; verification
 *   is a transaction the validator wrongly admits.
 * - `solana-onchain`: Solana on-chain program review (Anchor / native Rust).
 *   Account-model *authorization* bugs — missing signer/owner checks, account
 *   substitution / type confusion, missing PDA seed+bump validation, arbitrary
 *   CPI / unchecked program id, missing Anchor `has_one`/constraint binding,
 *   integer overflow/rounding in AMM/lending math, missing rent/close-account
 *   checks, duplicate-mutable-account, unvalidated `remaining_accounts`. No
 *   memory-safety surface (Rust + BPF VM); verification is an instruction the
 *   program wrongly processes against a substituted account.
 * - `evm-onchain`: EVM on-chain smart-contract review (Solidity / Foundry /
 *   Hardhat) — "0contract". DeFi/bridge *value-logic* bugs — reentrancy
 *   (classic/cross-function/read-only/cross-contract), access-control /
 *   missing-auth / init front-run, oracle & price manipulation (spot vs
 *   manipulable TWAP, stale feeds), rounding / first-depositor share inflation,
 *   signature / permit / EIP-712 replay, cross-chain message verification &
 *   replay (source-chain/nonce/domain binding), delegatecall / proxy storage
 *   collision, unchecked external-call return, MEV/sandwich, unbounded-loop DoS.
 *   No memory-safety surface (EVM VM); verification is a Foundry test that
 *   drains or corrupts. Distinct from cardano-onchain (EUTXO) and solana-onchain
 *   (account model).
 * - `cairo-onchain`: Cairo / Starknet on-chain smart-contract review (Cairo 1+,
 *   Scarb, starknet-foundry). Starknet DeFi *value-logic* bugs — caller /
 *   ownership auth gaps (missing `assert(get_caller_address() == owner)`),
 *   fixed-point share-conversion rounding (the zkLend / Vesu class), reentrancy
 *   via `call_contract`, storage / mapping default-value trust, unchecked
 *   external-call results, L1↔L2 message & `l1_handler` access control, oracle
 *   staleness. No memory-safety surface (STARK-proven VM); `felt252` wraps mod p
 *   but `u256`/`u128` overflow-panic, and failure is `assert`/`panic` (a revert)
 *   so classic "unchecked return" idioms mostly do NOT apply. Verification is a
 *   starknet-foundry (`snforge`) test that drains/corrupts. Distinct from
 *   evm-onchain (Solidity/message-call), cardano-onchain (EUTXO), and
 *   solana-onchain (account model).
 * - `move-onchain`: Move on-chain smart-contract review (Sui Move / Aptos Move).
 *   Move resource / capability *value-logic* bugs — object / capability
 *   ownership & instance-binding gaps (the Cetus / Scallop unconstrained-object
 *   class), arithmetic overflow / truncation in shared math libs (the Cetus
 *   `integer_mate` `checked_shlw` $223M class), uninitialized / reward-index
 *   accounting (the Scallop `last_index` class), public-transfer / capability
 *   leakage, shared-object consensus races, `init` / one-time-witness misuse,
 *   coin / balance conservation. No memory-safety surface (linear-resource VM);
 *   native `+ - *` abort on overflow (so the real class is bit-shifts / casts /
 *   unsound hand-rolled `checked_*` helpers), and failure is `abort` (a revert).
 *   Verification is a `sui move test` / `aptos move test` unit test that
 *   drains/corrupts. Distinct from the account/EUTXO/message-call profiles.
 * - `cardano-haskell`: Cardano FIRST-PARTY Haskell node-stack review
 *   (cardano-ledger, plutus / the Plutus script evaluator, ouroboros-network,
 *   cardano-wallet, cardano-cli/cardano-api, cardano-base, plutus-apps).
 *   Off-chain INFRASTRUCTURE bugs — partial functions / decoder panics on
 *   untrusted input (DoS), FFI memory-safety across `foreign import`/`Ptr`
 *   (the cardano-base `encryptedDerivePublic` OOB class), `unsafePerformIO`/
 *   `unsafeCoerce` misuse, lazy-eval space leaks, integer/`Natural` underflow
 *   & div-by-zero, Plutus-VM budget/eval flaws, ledger STS rule gaps, and
 *   MVar/STM deadlock/race. Distinct from `cardano-onchain` (validator logic
 *   on a memory-safe VM). Semgrep is Haskell-blind, so this profile is
 *   LLM-review-driven (source reading, not scanner triage).
 * - `xnu-kernel`: Apple XNU (macOS/iOS) kernel source review — Mach
 *   trap + MIG surface, IOKit user-client externalMethod dispatch,
 *   BSD syscall/copyin discipline, Mach port refcount + OOL descriptor
 *   bugs, Mach VM aliasing. Static-only hypotheses; verification on
 *   Apple hardware (KASAN research kernel) is decoupled, not in-loop.
 * - `xnu-re`: review of DECOMPILED Apple kext pseudo-C (closed kexts from
 *   a kernelcache, where the real LPE surface lives). Input is type-less
 *   r2ghidra output (see scripts/xnu-re-extract.sh); the profile is tuned
 *   to read offset-soup + recover IOKit ABI fields, and gates findings
 *   behind binary re-verification.
 */
export type ReviewProfile = "default" | "c-library" | "linux-kernel" | "cardano-onchain" | "solana-onchain" | "evm-onchain" | "cairo-onchain" | "move-onchain" | "cardano-haskell" | "xnu-kernel" | "xnu-re";

/**
 * A known bug to anchor a review on for variant analysis. Project Zero's
 * Naptime / Big Sleep framing: anchoring the agent on ONE concrete, confirmed
 * bug and asking "where else does this exact pattern occur?" is dramatically
 * more precise than open-ended "find bugs" discovery. The anchor can be sourced
 * from a recent CVE, a fix-commit-intel record, or any known vulnerability
 * pattern. Only `pattern` is required; the other fields sharpen the search.
 */
export interface ReviewAnchor {
  /** The structural root cause to hunt variants of, e.g. "missing skb_cow_data before in-place AEAD decrypt". */
  pattern: string;
  /** CVE id or advisory identifier, if known, e.g. "CVE-2026-31431". */
  id?: string;
  /** Where the original bug lives, e.g. "net/ipv4/esp4.c:123" or "ESP/IPsec input path". */
  origin?: string;
  /** The fix marker that closed the original — its absence elsewhere is the variant signal. */
  fix?: string;
}

export interface ReviewConfig {
  repo: string;
  depth: ScanDepth;
  format: OutputFormat;
  runtime?: RuntimeMode;
  timeout?: number;
  verbose?: boolean;
  dbPath?: string;
  apiKey?: string;
  model?: string;
  /** Hard cost ceiling in USD; aborts the review when exceeded. Default: no ceiling. */
  costCeilingUsd?: number;
  /** Review profile. Default: `"default"`. */
  profile?: ReviewProfile;
  /**
   * Restrict the review agent to files under this subdirectory (e.g. `crypto/`,
   * `net/tcp/`). Only meaningful when `profile === "linux-kernel"`. The value is
   * injected into the agent prompt as a hard scope restriction.
   */
  subsystem?: string;
  /** Operator hypothesis to seed the agent with a specific research direction.
   *  Inspired by Xint Code's operator prompt that found CVE-2026-31431. */
  hypothesis?: string;
  /** PR/MR discussion thread (untrusted) to review against. */
  conversation?: string;
  /**
   * Known bug(s) to anchor the review on for variant analysis. When provided,
   * the linux-kernel review reframes from open-ended discovery to hunting
   * structural VARIANTS of these exact patterns across the tree (Project Zero
   * Naptime / Big Sleep framing — the precision unlock). Sourced from a recent
   * CVE, a fix-commit-intel record, or any known vulnerability pattern. Empty
   * or omitted = unchanged open-ended review. Only meaningful for the
   * `"linux-kernel"` profile.
   */
  anchors?: ReviewAnchor[];
  /**
   * External candidate vulnerable spans to seed the agent's worklist before
   * static scanner prioritisation runs. Today the only first-class producer is
   * GemmaForge (`gemmaforge scan`, schema `gemmaforge.leads/v1`). The parser
   * lives in `@0/engine` (`seed-findings.ts`); it normalises any compliant
   * ND-JSON into this shape. Empty array = no external seeds; the selected
   * static scanner remains the lead source.
   */
  seedFindings?: SeedFinding[];
  /**
   * Skip static scanning entirely and rely solely on `seedFindings`. Only meaningful
   * when `seedFindings` is non-empty. Useful when the operator trusts the
   * external probe enough to skip the static-analysis pass.
   */
  seedOnly?: boolean;
}

/**
 * A vulnerability lead supplied externally (e.g. by GemmaForge) for the
 * review agent to investigate before its own lead-discovery passes run.
 *
 * The shape is intentionally narrow — just enough for the agent to know
 * *where* to look and *what kind* of issue to expect. The originating
 * confidence + free-form metadata are preserved so triage / reporting can
 * cite provenance (see issue #368).
 */
export interface SeedFinding {
  /** Repo-relative POSIX path to the file containing the candidate. */
  file: string;
  /** 1-indexed inclusive line span. */
  startLine: number;
  endLine: number;
  /** Verbatim source text of the span — carried inline so the agent doesn't need to re-read the file. */
  snippet: string;
  /** CWE identifier the producer assigns to the candidate, if any (`CWE-89` etc.). */
  cwe?: string;
  /** Producer-supplied confidence in [0, 1]. */
  confidence?: number;
  /** Free-text claim from the producer. Renderer may surface this as the seed's title. */
  claim?: string;
  /** Tag identifying the producer (`gemmaforge`, etc.). Required: provenance must survive into final findings. */
  source: string;
  /** Producer-specific provenance keys (e.g. `gemmaforge_layer`, `gemmaforge_confidence`). */
  metadata?: Record<string, unknown>;
}

/**
 * Which cross-validating hunt produced a foxguard lead. The two lead sources on
 * the linux-kernel review path are the foxguard SARIF variant-hunt
 * (`runKernelVariantHunt` → `kernel-variant-*`) and the incomplete-fix sibling
 * hunt (`huntIncompleteFixSiblings` → `incfix:*`); `unknown` is the fail-soft
 * fallback when neither marker is present.
 */
export type CrossValidatedLeadSource =
  | "foxguard-variant-hunt"
  | "incomplete-fix"
  | "unknown";

/**
 * One ranked/deduped cross-validated foxguard lead, exposed as structured data.
 * Mirrors the fields the review prompt's "investigate FIRST" block renders as
 * text, so downstream consumers (console / TUI / cloud) can read the leads
 * directly instead of parsing them back out of the prompt string.
 */
export interface CrossValidatedLead {
  title: string;
  severity: Severity;
  /** Producer-assessed confidence in [0,1]; absent when the hunt set none. */
  confidence?: number;
  /** Stable dedupe key when the producing hunt set one (`kernel-variant-*` / `incfix:*`). */
  fingerprint?: string;
  /** Which hunt produced the lead. */
  source: CrossValidatedLeadSource;
}

/**
 * Structured view of the ranked/deduped foxguard leads that also feed the review
 * prompt (0 FoxGuard cross-validation, Phase 2). Additive: the prompt
 * injection is unchanged; this surfaces the SAME leads as typed data. Populated
 * (possibly empty) on the linux-kernel review path; empty for other profiles.
 */
export interface CrossValidatedLeads {
  /** Ranked (severity → confidence) + deduped leads, highest-priority first. */
  leads: CrossValidatedLead[];
  /** Total ranked/deduped lead count (may exceed what the prompt slice shows). */
  total: number;
}

export interface ReviewReport {
  accessProgram?: AssessmentAccessProgram;
  repo: string;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  semgrepFindings: number;
  summary: ReportSummary;
  findings: Finding[];
  reviewChecks?: ReviewCheckResult[];
  /** Non-fatal stage failures retained alongside any partial findings. */
  warnings?: Array<{ stage: string; message: string }>;
  /** True when the primary review agent failed; partial static results may remain. */
  researchFailed?: boolean;
  /**
   * Ranked/deduped cross-validated foxguard leads surfaced as structured data,
   * in ADDITION to the review-prompt injection (0 FoxGuard cross-validation,
   * Phase 2). Present (possibly empty) on the linux-kernel review path so
   * downstream consumers can read the leads instead of parsing prompt text.
   */
  crossValidatedLeads?: CrossValidatedLeads;
  /** LLM token usage (input + output). Undefined when no LLM agent ran. */
  usage?: TokenUsage;
  /** Estimated USD cost from token usage at the configured model rates. */
  estimatedCostUsd?: number;
}
