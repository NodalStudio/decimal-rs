# Benchmarks

`scripts/bench.ts` measures the fixed decimal-rs workload set against one or
more backends ("variants"). Today the only variant is the vendored
**decimal.js v10.6.0 baseline** (`vendor/decimal.js/decimal.mjs`); Task 20
re-runs the same workloads with the decimal-rs wasm variant appended (the
harness API is `runWorkloads({ label, variants })` in `scripts/bench.ts`).

## Running

From the repository root, with Deno 2.x:

```sh
deno task benchmark            # writes benchmarks/baseline-<YYYY-MM-DD>.json
deno run -A scripts/bench.ts final   # Task 20: writes benchmarks/final-<date>.json
```

## Protocol

- **Deterministic operands.** Each workload draws its operand pool from a
  splitmix64 PRNG seeded from the workload name (FNV-1a 64). The pool is
  identical on every run and for every variant, so the decimal-rs variant is
  measured on exactly the operands the baseline was measured on.
- **Workloads.** `add20`, `sub20`, `mul20`, `div20` (20 significant digits,
  precision 20); `mul100`, `div100`, `sqrt100` (100 digits, precision 110);
  `mul1000`, `div1000`, `sqrt1000`, `exp1000`, `log1000`, `atan1000` (1000
  digits, precision 1010); `toFixed20` (20-digit value, `toFixed(10)`);
  `bulk100k` (100,000 adds of 10-digit values). Binary ops draw a random sign
  per operand; unary transcendentals stay positive, and `exp` operands are
  scaled to [0.1, 1) so the result stays O(1) instead of overflowing.
  `log` operands are shaped into [1, 1.3] because the vendor's base-10 `log`
  (ln(x)/ln(10) with a 1025-digit ln10) throws "Precision limit exceeded" at
  precision 1010 for arguments whose reduction leaves a nonzero exponent;
  leading digits 1.0-1.3 skip that correction and keep the op defined.
- **Correctness gate.** Before anything is timed, every variant must produce
  identical result strings on the same operands (32 sampled ops per
  workload). Any mismatch fails the run — a wrong result earns no speed
  number.
- **Timing.** After a short untimed warm-up, 9 timed batches per variant with
  rotating start offsets into the operand pool and rotating variant order.
  One sample per batch: batch wall time / ops, in µs per op. The JSON keeps
  `mean_us`, `median_us`, `n` (9) and the raw `samples` per variant.

## Artifact schema

```json
{
  "name": "decimal-rs-benchmark",
  "date": "YYYY-MM-DD",
  "wasmBytes": 0,
  "wrapperBytes": 0,
  "timings": {
    "<workload>": {
      "<variant>": {
        "mean_us": 0, "median_us": 0, "n": 9,
        "samples": [0], "batch_ops": 0
      }
    }
  }
}
```

`wasmBytes` is the decoded size of the inlined WASM payload in
`rs_lib/pkg/decimal_rs.js`; `wrapperBytes` is the byte size of the
TypeScript wrapper surface (`index.ts` + `lib/**/*.ts`). Both grow as the
port lands; they are recorded so artifact comparisons stay honest.

## Reading the numbers

Samples vary with host load; treat the artifacts as **local observations**,
not portable speed guarantees. Repeat on quiet hardware before publishing
headline numbers (README speedup table, Task 20). The geometric mean over a
workload selection is only a summary of that selection, never a universal
speed claim.
