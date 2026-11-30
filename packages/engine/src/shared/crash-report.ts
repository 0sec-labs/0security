import type { OutputFormat } from "./scan-config.js";

// ── Kernel Crash Reports ──

export type CrashType =
  | "kasan-oob"          // KASAN: heap out-of-bounds
  | "kasan-stack-oob"    // KASAN: stack-out-of-bounds
  | "kasan-uaf"          // KASAN: use-after-free
  | "kasan-double-free"  // KASAN: double-free
  | "kasan-invalid-free" // KASAN: invalid-free (freeing non-allocated memory)
  | "kasan-null"         // KASAN: null-ptr-deref
  | "kasan-wild"         // KASAN: wild-memory-access
  | "ubsan"              // UBSAN: undefined behavior (unrecognized subtype)
  | "ubsan-shift"        // UBSAN: shift-out-of-range
  | "ubsan-overflow"     // UBSAN: signed/unsigned integer overflow
  | "ubsan-bounds"       // UBSAN: array-index-out-of-bounds
  | "ubsan-alignment"    // UBSAN: misaligned access
  | "kernel-bug"         // BUG()/BUG_ON()
  | "kernel-oops"        // Kernel oops
  | "kernel-panic"       // Kernel panic
  | "general-protection" // general protection fault
  | "rcu-stall"          // RCU stall
  | "soft-lockup"        // watchdog: BUG: soft lockup - CPU#N stuck
  | "lockdep"            // Lock dependency violation
  | "unknown";

export interface CrashReport {
  rawText: string;
  crashType: CrashType;
  faultingFunction: string;
  callStack: string[];
  subsystem: string;
  accessType?: "read" | "write";
  accessSize?: number;
  accessAddress?: string;
  allocSite?: string;
  freeSite?: string;
  reproducer?: string;
  reproducerLanguage?: "c" | "syz" | "bash";
  kernelVersion?: string;
  commitHash?: string;
  configFragment?: string;
  /**
   * Faulting program counter as `symbol+0xoffset/0xsize` (e.g.
   * `snd_rawmidi_kernel_write1+0x1ba/0x210`), parsed from the `in <sym>` token
   * on the `BUG: KASAN:` line. Optional and additive — undefined when the
   * splat has no such token. Distinct from `faultingFunction` (symbol only).
   */
  faultingPc?: string;
  /**
   * Slab cache the faulting object lives in (e.g. `kmalloc-192`), parsed from
   * the KASAN `cache kmalloc-NNN` / `Allocated by task … kmalloc-NNN` token.
   * Optional and additive — drives spray-bucket matching in later phases.
   */
  slabCache?: string;
}

export interface IngestConfig {
  inputPath: string;
  format?: "auto" | "kasan" | "ubsan" | "oops" | "syzkaller" | "generic";
  outputFormat: OutputFormat;
  verbose?: boolean;
}
