#!/usr/bin/env -S deno run -A
/**
 * decimal-rs benchmark harness.
 *
 * Measures a fixed set of deterministic workloads against one or more
 * backends ("variants"). Today the only variant is the vendored decimal.js
 * v10.6.0 baseline; Task 20 re-runs the same workloads with the decimal-rs
 * wasm variant appended (see `runWorkloads`).
 *
 * Protocol (per workload):
 *   1. generate a pool of operand sets with a splitmix64 PRNG seeded from the
 *      workload name — deterministic across runs and across tasks, so the
 *      wasm variant in Task 20 is measured on the identical operands;
 *   2. correctness gate: every variant must produce identical result strings
 *      for the same operands before anything is timed;
 *   3. 9 timed batches with rotating start offsets into the pool and
 *      rotating variant order; each batch is a fixed number of ops and the
 *      sample is batch wall time / ops (µs per op);
 *   4. report mean and median of the 9 samples; raw samples are kept in the
 *      JSON artifact.
 *
 * Usage:
 *   deno run -A scripts/bench.ts [label]   # label defaults to "baseline"
 *   deno task benchmark
 * Writes benchmarks/<label>-<YYYY-MM-DD>.json.
 */

// deno-lint-ignore-file no-explicit-any
import Decimal from "../vendor/decimal.js/decimal.mjs";

// Repository root (this file lives in scripts/).
const ROOT = new URL("../", import.meta.url).pathname.replace(/\/$/, "");
const join = (...ps: string[]) => ps.join("/");

// ---------------------------------------------------------------------------
// Deterministic operands: splitmix64 PRNG, seeded per workload name
// ---------------------------------------------------------------------------

const U64 = 1n << 64n;

/** FNV-1a 64-bit: turn a workload name into a stable 64-bit seed. */
function fnv64(s: string): bigint {
  let h = 0xcbf29ce484222325n;
  for (let i = 0; i < s.length; i++) {
    h ^= BigInt(s.charCodeAt(i));
    h = (h * 0x100000001b3n) % U64;
  }
  return h;
}

/** splitmix64; returns a stream of 64-bit values. */
export function splitmix64(seed: bigint): () => bigint {
  let state = seed % U64;
  return () => {
    state = (state + 0x9e3779b97f4a7c15n) % U64;
    let z = state;
    z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) % U64;
    z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) % U64;
    return (z ^ (z >> 31n)) % U64;
  };
}

// ---------------------------------------------------------------------------
// Workloads (fixed and deterministic)
// ---------------------------------------------------------------------------

export type Op =
  | "add"
  | "sub"
  | "mul"
  | "div"
  | "sqrt"
  | "exp"
  | "log"
  | "atan"
  | "toFixed10";

export interface Workload {
  name: string;
  /** Significant digits of each generated operand. */
  digits: number;
  /** Decimal precision every variant is configured with for this workload. */
  precision: number;
  op: Op;
  /** Size of the deterministic operand pool. */
  pool: number;
  /** Ops per timed batch. */
  batchOps: number;
}

export const WORKLOADS: Workload[] = [
  {
    name: "add20",
    digits: 20,
    precision: 20,
    op: "add",
    pool: 2048,
    batchOps: 512,
  },
  {
    name: "sub20",
    digits: 20,
    precision: 20,
    op: "sub",
    pool: 2048,
    batchOps: 512,
  },
  {
    name: "mul20",
    digits: 20,
    precision: 20,
    op: "mul",
    pool: 2048,
    batchOps: 512,
  },
  {
    name: "div20",
    digits: 20,
    precision: 20,
    op: "div",
    pool: 2048,
    batchOps: 512,
  },
  {
    name: "mul100",
    digits: 100,
    precision: 110,
    op: "mul",
    pool: 512,
    batchOps: 64,
  },
  {
    name: "div100",
    digits: 100,
    precision: 110,
    op: "div",
    pool: 512,
    batchOps: 64,
  },
  {
    name: "sqrt100",
    digits: 100,
    precision: 110,
    op: "sqrt",
    pool: 512,
    batchOps: 64,
  },
  {
    name: "mul1000",
    digits: 1000,
    precision: 1010,
    op: "mul",
    pool: 128,
    batchOps: 16,
  },
  {
    name: "div1000",
    digits: 1000,
    precision: 1010,
    op: "div",
    pool: 128,
    batchOps: 16,
  },
  {
    name: "sqrt1000",
    digits: 1000,
    precision: 1010,
    op: "sqrt",
    pool: 128,
    batchOps: 16,
  },
  {
    name: "exp1000",
    digits: 1000,
    precision: 1010,
    op: "exp",
    pool: 64,
    batchOps: 6,
  },
  {
    name: "log1000",
    digits: 1000,
    precision: 1010,
    op: "log",
    pool: 64,
    batchOps: 6,
  },
  {
    name: "atan1000",
    digits: 1000,
    precision: 1010,
    op: "atan",
    pool: 64,
    batchOps: 6,
  },
  {
    name: "toFixed20",
    digits: 20,
    precision: 20,
    op: "toFixed10",
    pool: 2048,
    batchOps: 512,
  },
  {
    name: "bulk100k",
    digits: 10,
    precision: 20,
    op: "add",
    pool: 100_000,
    batchOps: 20_000,
  },
];

/** One operand set: 2 operands for binary ops, 1 for unary ops. */
export type OperandSet = string[];

function genDigits(rand: () => bigint, digits: number): string {
  let s = "";
  for (let i = 0; i < digits; i++) {
    // First digit 1-9 (exact digit count), the rest 0-9.
    s += i === 0
      ? String(1 + Number(rand() % 9n))
      : String(Number(rand() % 10n));
  }
  return s;
}

/**
 * Deterministic operand pool for a workload. Binary ops draw a random sign
 * per operand; unary transcendentals stay positive (log of a negative would
 * be NaN, sqrt likewise). `exp` operands are scaled to [0.1, 1) so the result
 * stays O(1) instead of overflowing to Infinity.
 *
 * `log` operands are shaped into [1, 1.3] (leading digits 1.0-1.3): the
 * vendor's base-10 log computes ln(x) / ln(10) with a 1025-digit ln10, so at
 * high precision (wpr = pr + 17 needed for the ln10 correction) it throws
 * "[DecimalError] Precision limit exceeded" whenever the argument reduction
 * leaves a nonzero exponent. Leading digits 1.0-1.3 make the reduction
 * exponent 0, so the correction is skipped and the op is defined at any
 * precision up to 1010. The port must keep producing the same results (and
 * the same throw elsewhere) — this shaping only keeps the workload runnable.
 */
export function generatePool(wl: Workload): OperandSet[] {
  const rand = splitmix64(fnv64(wl.name));
  const binary = wl.op === "add" || wl.op === "sub" || wl.op === "mul" ||
    wl.op === "div";
  const pool: OperandSet[] = new Array(wl.pool);
  for (let i = 0; i < wl.pool; i++) {
    const sign = () => (rand() % 2n === 1n ? "-" : "");
    const a = wl.op === "log"
      ? "1." + String(Number(rand() % 4n)) + genDigits(rand, wl.digits - 2)
      : (binary ? sign() : "") + genDigits(rand, wl.digits) +
        (wl.op === "exp" ? `e-${wl.digits}` : "");
    pool[i] = binary ? [a, sign() + genDigits(rand, wl.digits)] : [a];
  }
  return pool;
}

// ---------------------------------------------------------------------------
// Variants (backends under test)
// ---------------------------------------------------------------------------

/** Minimal structural surface of the decimal.js API the harness drives. */
export interface DecimalLike {
  toString(): string;
  plus(o: DecimalLike): DecimalLike;
  minus(o: DecimalLike): DecimalLike;
  times(o: DecimalLike): DecimalLike;
  div(o: DecimalLike): DecimalLike;
  sqrt(): DecimalLike;
  exp(): DecimalLike;
  log(): DecimalLike;
  atan(): DecimalLike;
  toFixed(dp: number): string;
}

export type DecimalCtor = new (v: string) => DecimalLike;

export interface Variant {
  name: string;
  /**
   * Build a Decimal class configured for `precision` significant digits.
   * May be async (the wasm variant instantiates its module here).
   */
  make(precision: number): DecimalCtor | Promise<DecimalCtor>;
}

/** The vendored decimal.js v10.6.0 baseline. */
export const decimalJsVariant: Variant = {
  name: "decimaljs",
  make(precision: number): DecimalCtor {
    const C: any = (Decimal as any).clone();
    C.set({ precision });
    return C as DecimalCtor;
  },
};

// ---------------------------------------------------------------------------
// Op execution, correctness gate, timing
// ---------------------------------------------------------------------------

function opString(C: DecimalCtor, wl: Workload, set: OperandSet): string {
  const x = new C(set[0]);
  const y = set[1];
  switch (wl.op) {
    case "add":
      return x.plus(new C(y)).toString();
    case "sub":
      return x.minus(new C(y)).toString();
    case "mul":
      return x.times(new C(y)).toString();
    case "div":
      return x.div(new C(y)).toString();
    case "sqrt":
      return x.sqrt().toString();
    case "exp":
      return x.exp().toString();
    case "log":
      return x.log().toString();
    case "atan":
      return x.atan().toString();
    case "toFixed10":
      return x.toFixed(10);
  }
}

const GATE_SAMPLES = 32;

/**
 * Every variant must produce identical result strings for the same operands
 * before anything is timed. Throws on the first mismatch.
 */
export function correctnessGate(
  ctors: DecimalCtor[],
  wl: Workload,
  pool: OperandSet[],
): void {
  const n = Math.min(GATE_SAMPLES, pool.length);
  for (let i = 0; i < n; i++) {
    const ref = opString(ctors[0], wl, pool[i]);
    for (let v = 1; v < ctors.length; v++) {
      const got = opString(ctors[v], wl, pool[i]);
      if (got !== ref) {
        throw new Error(
          `correctness gate failed: ${wl.name} op #${i} — variant ${v} ` +
            `returned "${got}", expected "${ref}" (operands: ${
              pool[i].join(", ")
            })`,
        );
      }
    }
  }
}

const BATCHES = 9;

// Intentionally write-only: keeps batch outputs observable so the engine
// cannot dead-code-eliminate the timed loops.
let _sink = "";

function mean(xs: number[]): number {
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

function median(xs: number[]): number {
  const s = xs.slice().sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function timeBatch(
  C: DecimalCtor,
  wl: Workload,
  pool: OperandSet[],
  start: number,
): number {
  const t0 = performance.now();
  for (let k = 0; k < wl.batchOps; k++) {
    _sink = opString(C, wl, pool[(start + k) % pool.length]);
  }
  return ((performance.now() - t0) * 1000) / wl.batchOps; // µs per op
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

export interface VariantTiming {
  mean_us: number;
  median_us: number;
  /** Number of timed batches (samples). */
  n: number;
  /** Raw samples, one per batch (µs per op). */
  samples: number[];
  batch_ops: number;
}

export interface Report {
  name: string;
  date: string;
  wasmBytes: number;
  wrapperBytes: number;
  timings: Record<string, Record<string, VariantTiming>>;
}

function dateStamp(): string {
  const d = new Date();
  const p = (x: number) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function fileBytes(path: string): number {
  try {
    return Deno.statSync(path).size;
  } catch {
    return 0;
  }
}

/** Decoded byte size of the inlined WASM payload in rs_lib/pkg/decimal_rs.js. */
function wasmBytes(): number {
  try {
    const src = Deno.readTextFileSync(join(ROOT, "rs_lib/pkg/decimal_rs.js"));
    const m = /base64decode\("([\s\S]*?)"\)/.exec(src);
    if (!m) return 0;
    const b64 = m[1].replace(/\\\n/g, "").replace(/\s+/g, "");
    const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
    return Math.floor((b64.length / 4) * 3) - pad;
  } catch {
    return 0;
  }
}

// Byte size of the TypeScript wrapper surface (index.ts + all lib/*.ts files).
function dirBytes(dir: string): number {
  let entries: Deno.DirEntry[];
  try {
    entries = [...Deno.readDirSync(dir)];
  } catch {
    return 0;
  }
  let total = 0;
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory) total += dirBytes(p);
    else if (e.isFile && e.name.endsWith(".ts")) total += fileBytes(p);
  }
  return total;
}

function wrapperBytes(): number {
  return fileBytes(join(ROOT, "index.ts")) + dirBytes(join(ROOT, "lib"));
}

/**
 * Run every workload against every variant (correctness gate first) and
 * assemble the report. Task 20 calls this again with the decimal-rs wasm
 * variant appended to `variants`.
 */
export async function runWorkloads(opts: {
  label: string;
  variants: Variant[];
}): Promise<Report> {
  const timings: Report["timings"] = {};
  for (const wl of WORKLOADS) {
    const ctors = await Promise.all(
      opts.variants.map((v) => v.make(wl.precision)),
    );
    const pool = generatePool(wl);

    // Correctness gate: identical strings on the same operands, before timing.
    correctnessGate(ctors, wl, pool);

    // Short untimed warm-up per variant (JIT / wasm instantiation).
    for (const C of ctors) {
      for (let i = 0; i < Math.min(8, pool.length); i++) {
        _sink = opString(C, wl, pool[i]);
      }
    }

    // 9 timed batches: rotating start offset into the pool and rotating
    // variant order, so no variant systematically benefits from cache or
    // scheduling order.
    const step = Math.max(1, Math.floor(pool.length / BATCHES));
    const samples = ctors.map(() => [] as number[]);
    for (let b = 0; b < BATCHES; b++) {
      const start = (b * step) % pool.length;
      for (let v = 0; v < ctors.length; v++) {
        const i = (v + b) % ctors.length; // rotated variant index
        samples[i].push(timeBatch(ctors[i], wl, pool, start));
      }
    }

    timings[wl.name] = {};
    opts.variants.forEach((v, i) => {
      timings[wl.name][v.name] = {
        mean_us: mean(samples[i]),
        median_us: median(samples[i]),
        n: samples[i].length,
        samples: samples[i],
        batch_ops: wl.batchOps,
      };
    });
  }

  return {
    name: "decimal-rs-benchmark",
    date: dateStamp(),
    wasmBytes: wasmBytes(),
    wrapperBytes: wrapperBytes(),
    timings,
  };
}

export function writeReport(report: Report, label: string): string {
  const out = join(ROOT, "benchmarks", `${label}-${report.date}.json`);
  Deno.mkdirSync(join(ROOT, "benchmarks"), { recursive: true });
  Deno.writeTextFileSync(out, JSON.stringify(report, null, 2) + "\n");
  return out;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const label = Deno.args[0] ?? "baseline";
  const report = await runWorkloads({ label, variants: [decimalJsVariant] });
  const out = writeReport(report, label);

  console.log(`\ndecimal-rs benchmark — ${label} (${report.date})`);
  console.log(
    `wasm ${report.wasmBytes} bytes, wrapper ${report.wrapperBytes} bytes\n`,
  );
  const colW = (s: string[]) => Math.max(...s.map((x) => x.length)) + 2;
  const names = WORKLOADS.map((w) => w.name);
  const vnames = report.timings[names[0]]
    ? Object.keys(report.timings[names[0]])
    : [];
  let line = "workload".padEnd(colW(names));
  for (const v of vnames) line += v.padStart(colW(vnames));
  console.log(line);
  for (const w of names) {
    line = w.padEnd(colW(names));
    for (const v of vnames) {
      line += (report.timings[w][v].median_us.toFixed(3) + " µs/op")
        .padStart(colW(vnames));
    }
    console.log(line);
  }
  console.log(`\nwrote ${out}`);
}

if (import.meta.main) {
  await main();
}
