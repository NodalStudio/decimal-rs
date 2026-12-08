# decimal-rs Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **Execution method (fixed by the user):** multi-agent workflow orchestration. Each task below is a **self-contained brief** for one low-context agent: it states the mission, the files, the exact interfaces it consumes/produces, and the exact commands that must pass before the task is done. An agent never needs our conversation to execute a task — this plan + the spec + the files on disk are everything.

**Goal:** A Rust/WebAssembly port of decimal.js v10.6.0 (`decimal-rs`), bit-for-bit identical in semantics, 10×+ faster, published JSR + npm — built on the ubique-active model.

**Architecture:** Rust core (`rs_lib`, crate `decimal-rs`) with `Dec { sign, kind, exp, limbs: Vec<u32> }` in base 1e9 (product of two limbs exact in u64). All decimal.js algorithms ported by hand (schoolbook + Karatsuba mul, Knuth D div, series transcendentals). The core is stateless: `Cfg` (precision, rounding, modulo, minE, maxE, toExpNeg, toExpPos) is passed on every call. wasm-bindgen exposes thin classes `WDec`/`WCfg`. A TypeScript `Decimal` class wraps them, with a JS fallback = the vendored decimal.js itself (MIT), switched per-op by a measured crossover, module-level override `Decimal.backend`.

**Tech Stack:** Rust (edition 2021, no unsafe, zero runtime deps), wasm-bindgen =0.2.108 (pinned), @deno/wasmbuild 0.23.0 (pinned), Deno 2.x, dnt 0.41.3 for npm (ESM+CJS), vitest-free (official suite + differential fuzzer), GitHub Actions (Node 24, Deno, Bun, Chromium, Firefox).

**Spec:** `docs/superpowers/specs/2026-12-08-decimal-rs-design.md` — read it first; this plan implements it. The source of truth for **behavior** is `vendor/decimal.js/decimal.mjs` (v10.6.0, vendored) and the official suite `vendor/decimal.js/test/` — when a task is in doubt about expected behavior, read the vendor source, and when in doubt about test expectations, read the official module.

## Global Constraints

- **Bit-for-bit with decimal.js v10.6.0** for the same input and same `config` — exact same strings, same exceptions, same special values. This is a hard requirement, not a goal.
- Rust: **no `unsafe`**, zero runtime dependencies (dev-dependency allowed: `proptest`). Edition 2021.
- wasm-bindgen **pinned `=0.2.108`**; wasmbuild **pinned `0.23.0`**; Deno 2.x; Node 24 in CI (npm engines `>= 18`).
- Copy, don't reinvent, from `/home/bemayer/Projects/ubique-active` (the reference model, on this machine): root `Cargo.toml` (workspace + `[profile.release]` = `codegen-units = 1, incremental = false, lto = true, opt-level = 3`), `deno.json` (tasks shape), `scripts/build_npm.ts` (dnt), `rs_lib/Cargo.toml` (cdylib shape), CI workflows.
- Build command (fixed): `deno run -A jsr:@deno/wasmbuild@0.23.0 --out ./rs_lib/pkg --inline --skip-opt` → produces `rs_lib/pkg/decimal_rs.js` (inlined base64 WASM) + `.d.ts`. Commit `rs_lib/pkg/` and `npm/` build outputs (ubique model).
- Representation (fixed): base `1e9`, little-endian `Vec<u32>`, MSB limb ≠ 0, `value = sign · D · 10^exp` where `D = Σ limb[i]·1e(9i)`.
- Rounding modes (fixed): `0 UP, 1 DOWN, 2 CEIL, 3 FLOOR, 4 HALF_UP, 5 HALF_DOWN, 6 HALF_EVEN, 7 HALF_CEIL, 8 HALF_FLOOR`.
- Modulo modes (fixed): `0 ZERO, 1 EUCLID (default), 3 FLOOR, 6 TRUNC, 9 ROUND`.
- `Cfg` defaults (fixed, decimal.js DEFAULTS): precision 20, rounding 4, modulo 1, minE −9e15, maxE 9e15, toExpNeg −7, toExpPos 21.
- Formatting threshold (fixed): `to_string` uses exponential notation iff `lead_exp < to_exp_neg` **or** `lead_exp >= to_exp_pos`, where `lead_exp = exp + digits_count − 1`.
- Commits: **Conventional Commits, English** (`feat:`, `test:`, `chore:`…). Code, identifiers, comments: English.
- **Never publish** to npm/JSR — dry-runs only. The `v*` tag that triggers the real publish is pushed by @benoit, not by the implementation.
- The folder is renamed `decimalrs` → `decimal-rs` in Task 1. All paths in this plan assume the post-rename root.

## Review Focus

Failure modes the spec implies but whose tests must be pinned explicitly (each is wired into the named task):

1. **Rounding ties** — a value whose discarded digits are exactly 5 followed by zeros (e.g. `0.125` at 2 significant digits), under each of the 8 rounding modes, positive and negative. A wrong tie rule silently corrupts every financial rounding. → pinned in Task 6 (table of all 8 modes × ±) and Task 19 (fuzzer weights ties).
2. **minE/maxE boundaries** — results landing exactly on `minE − 1` (→ 0, with the right ±0 sign) or `maxE + 1` (→ ±Infinity), including intermediate overflow inside multi-step ops. → pinned in Task 6 (underflow/overflow table) and Task 19 (fuzzer ranges around minE/maxE).
3. **−0 and sign propagation** — `−0 + 0`, `−1e−10000` underflow, `toString` of `−0`, `cmp(−0, 0) === 0`, `−0 × −5`. Sign of zero is observable in decimal.js and users test it. → pinned in Task 3 (cmp/signum of ±0) and Task 7 (add/sub sign cases).
4. **Huge constructor inputs** — exponents near ±9e15 (`1e9000000000000000` ok, `1e9000000000000001` → NaN) and digit counts near 1e9 (must not allocate/loop away). A crash or hang here is a DoS via `new Decimal(userInput)`. → pinned in Task 4 (bounds table).
5. **Repeating decimals at precision limits** — `1/3`, `2/7`, `1/49` at precisions 1, 20, 50, 1000: the correctly-rounded quotient is unique but easy to get one ulp wrong in the division estimate. → pinned in Task 10/11 (exact-value table) and Task 19 (fuzzer cross-checks div against decimal.js on randoms).

## File Structure

```
decimal-rs/                     # root (renamed from decimalrs in Task 1)
├── Cargo.toml                  # workspace [rs_lib] + [profile.release]  (copied from ubique-active)
├── deno.json                   # name @nodalstudio/decimal-rs, tasks, exports
├── index.ts                    # export { Decimal } from './lib/decimal.ts'
├── .gitignore
├── README.md
├── rs_lib/
│   ├── Cargo.toml              # package "decimal-rs", crate-type cdylib, wasm-bindgen =0.2.108
│   ├── src/
│   │   ├── lib.rs              # module wiring + wasm-bindgen classes WDec/WCfg + dec_parse
│   │   ├── decimal.rs          # Dec, Kind, Cfg, consts, predicates, cmp, helpers
│   │   ├── parse.rs            # parse_str (all constructor input forms)
│   │   ├── format.rs           # to_string, to_fixed, to_exponential, to_precision,
│   │   │                         to_sd, to_dp, to_base_string (2|8|16)
│   │   ├── round.rs            # round = decimal.js finalise (8 modes, minE/maxE)
│   │   ├── addsub.rs           # add, sub (O(n), 9-digit-chunk alignment with limb split)
│   │   ├── mul.rs              # mul (schoolbook + Karatsuba), KARATSUBA_MIN const
│   │   ├── div.rs              # div, div_to_int (1-limb path + Knuth D multi-limb)
│   │   ├── modop.rs            # rem (5 modulo modes)
│   │   ├── pow.rs              # pow (integer: binary exponentiation; general: via exp/ln)
│   │   ├── hypot.rs            # hypot binary (sqrt of sum of squares)
│   │   ├── root.rs             # sqrt, cbrt (Newton, decimal.js iteration scheme)
│   │   ├── exp_ln.rs           # exp, ln, log, LN10/PI 1025-digit consts
│   │   ├── trig.rs             # sin, cos, tan, asin, acos, atan (reduction + series)
│   │   ├── trig_hyp.rs         # sinh, cosh, tanh, asinh, acosh, atanh
│   │   └── fraction.rs         # to_fraction, to_nearest, atan2, log2, log10
│   ├── tests/
│   │   ├── core.rs, parse.rs, format.rs, round.rs, addsub.rs, mul.rs, div.rs,
│   │   ├── modop.rs, pow.rs, root.rs, exp_ln.rs, trig.rs, trig_hyp.rs, fraction.rs,
│   │   └── property.rs         # proptest invariants (one per task that needs them)
│   └── pkg/                    # generated, committed (decimal_rs.js inlined)
├── lib/
│   ├── backend.ts              # wasm loading, Decimal.backend ('auto'|'wasm'|'js'), crossover
│   ├── config.ts               # module config state → WCfg rebuild
│   └── decimal.ts              # the Decimal class (full decimal.js surface)
├── test/
│   ├── wrapper.test.ts         # Deno unit tests of the TS wrapper
│   ├── official/run.js         # repointed official suite runner (Node, CJS)
│   └── differential/fuzz.ts    # differential fuzzer wasm vs vendored decimal.js
├── scripts/
│   ├── bench.ts                # benchmark harness (9 batches, medians, JSON artifacts)
│   └── build_npm.ts            # dnt build (copied/adapted from ubique-active)
├── npm/                        # dnt output, committed
├── benchmarks/                 # JSON artifacts
├── vendor/decimal.js/          # already cloned (v10.6.0) — DO NOT MODIFY
└── .github/workflows/
    ├── ci.yml                  # test matrix: Node 24, Deno, Bun, Chromium, Firefox
    └── publish.yml             # on tag v* → npm+JSR publish; on PR → dry-run job
```

**Dependency DAG (workflow waves):**
`T1 → T2 → T3 → (T4 ∥ T5) → T6 → T7 → T8 → T9 → T10 → T11 → T12 → (T13 ∥ T14) → (T15 ∥ T16, both need T13) → T17 → T18 → T19 → T20`.

---

### Task 1: Repo scaffold + WASM hello pipeline

**Files:**
- Rename: `decimalrs/` → `decimal-rs/` (root; `git`-less rename of the directory)
- Create: `Cargo.toml`, `rs_lib/Cargo.toml`, `rs_lib/src/lib.rs`, `deno.json`, `index.ts`, `.gitignore`, `README.md`, `test/wrapper.test.ts`
- Reference (copy from): `/home/bemayer/Projects/ubique-active/Cargo.toml`, `deno.json`, `rs_lib/Cargo.toml`

**Interfaces:**
- Consumes: nothing (first task).
- Produces: a workspace where `deno task build` produces `rs_lib/pkg/decimal_rs.js` exporting `wasm_version(): string`; git repo initialized, pushed to `NodalStudio/decimal-rs` (public, `gh` CLI).

- [ ] **Step 1: Rename folder and init git**

Run: `cd /home/bemayer/Projects && mv decimalrs decimal-rs && cd decimal-rs && rm -rf vendor/decimal.js/.git && git init -b main`
(the vendored clone's own `.git` would become an embedded repo — remove it, keep the sources as plain files.)
Create `.gitignore`: `node_modules/`, `test/official/.tmp/`, `*.log`.
- [ ] **Step 2: Write root `Cargo.toml` and `rs_lib/Cargo.toml`**

Copy `/home/bemayer/Projects/ubique-active/Cargo.toml` verbatim (workspace + `[profile.release]`).
`rs_lib/Cargo.toml`: `[package] name = "decimal-rs"`, `version = "0.1.0"`, `edition = "2021"`, `[lib] crate-type = ["cdylib"]`; `[dependencies] wasm-bindgen = "=0.2.108"`; `[dev-dependencies] proptest = "1"`.
- [ ] **Step 3: Write the hello export and a failing test**

`rs_lib/src/lib.rs`:
```rust
#[wasm_bindgen]
pub fn wasm_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}
```
`test/wrapper.test.ts` (Deno test, mirroring ubique's style):
```ts
import { assertEquals } from 'jsr:@std/assert';
import { wasm_version } from '../rs_lib/pkg/decimal_rs.js';
Deno.test('wasm builds and loads', () => {
  assertEquals(wasm_version(), '0.1.0');
});
```
- [ ] **Step 4: Build and verify green**

Run: `deno task build` (task defined in `deno.json`, copied from ubique's shape: `deno run -A jsr:@deno/wasmbuild@0.23.0 --out ./rs_lib/pkg --inline --skip-opt`).
Run: `deno test -A test/wrapper.test.ts`
Expected: PASS. (Commit `rs_lib/pkg/`.)
- [ ] **Step 5: Create the GitHub repo and push**

Run: `gh repo create NodalStudio/decimal-rs --public --source . --push`
- [ ] **Step 6: Commit**

```bash
git add -A && git commit -m "chore: scaffold decimal-rs workspace with inlined wasm build"
git push
```

---

### Task 2: Benchmark harness + decimal.js baseline

**Files:**
- Create: `scripts/bench.ts`, `benchmarks/README.md`, `deno.json` (add `"benchmark"` task), `index.ts` (re-export placeholder stays)
- Reference (copy conventions from): `/home/bemayer/Projects/ubique-active/benchmarks/README.md`, `scripts/benchmark.ts`

**Interfaces:**
- Consumes: `vendor/decimal.js/decimal.mjs` (baseline); nothing from the Rust core yet — the harness must run baseline-only.
- Produces: `deno task benchmark` → writes `benchmarks/baseline-<YYYY-MM-DD>.json` with schema `{ name, date, wasmBytes, wrapperBytes, timings: { <workload>: { <variant>: { mean_us, median_us, n } } } }`; a reusable `runWorkloads({ label, variants })` that Task 20 re-runs with the wasm variant added.

**Workloads (fixed, deterministic — generate operands with a splitmix64 PRNG seeded per workload, digit counts as stated):**
`add20`, `sub20`, `mul20`, `div20` (20 significant digits, precision 20); `mul100`, `div100`, `sqrt100` (100 digits, precision 110); `mul1000`, `div1000`, `sqrt1000`, `exp1000`, `log1000`, `atan1000` (1000 digits, precision 1010); `toFixed20` (20-digit value, `toFixed(10)`); `bulk100k` (100,000 adds of 10-digit values). Each workload: correctness gate first (all variants must produce identical strings on the same operands before timing), then 9 batches with rotating start offset, record medians, keep raw samples in the JSON.

- [ ] **Step 1: Write the harness skeleton with the baseline variant**

`scripts/bench.ts`: workloads table, splitmix64 generator, correctness-gate function, batch/median loop, JSON writer. The variant list is parameterized; today it contains only `decimaljs` (import from `vendor/decimal.js/decimal.mjs`).
- [ ] **Step 2: Verify it runs and produces the artifact**

Run: `deno run -A scripts/bench.ts`
Expected: exit 0, `benchmarks/baseline-<date>.json` exists, contains all 15 workloads with `decimaljs` timings, `wasmBytes`/`wrapperBytes` present.
- [ ] **Step 3: Commit**

```bash
git add scripts/ benchmarks/ deno.json && git commit -m "test: benchmark harness with decimal.js baseline"
```

---

### Task 3: Core `Dec` type, `Cfg`, `cmp`, predicates

**Files:**
- Create: `rs_lib/src/decimal.rs`, `rs_lib/tests/core.rs`
- Modify: `rs_lib/src/lib.rs` (add `pub mod decimal;`)

**Interfaces:**
- Consumes: nothing.
- Produces (exact — every later task relies on these):

```rust
pub const BASE: u32 = 1_000_000_000;              // 1e9
pub const MAX_DIGITS: u32 = 1_000_000_000;        // 1e9
pub const EXP_LIMIT: i64 = 9_000_000_000_000_000; // 9e15

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind { Zero, Inf, Fin }

#[derive(Clone, Debug)]
pub struct Dec {
    pub sign: i8,        // 0 => NaN; else 1 | -1 (sign applies to ±Zero and ±Inf too)
    pub kind: Kind,
    pub exp: i64,        // Fin only: value = sign * D * 10^exp
    pub limbs: Vec<u32>, // Fin only: base 1e9 little-endian, MSB != 0
}

#[derive(Clone, Copy, Debug)]
pub struct Cfg {
    pub precision: u32, pub rounding: u8, pub modulo: u8,
    pub min_e: i64, pub max_e: i64, pub to_exp_neg: i64, pub to_exp_pos: i64,
}

impl Cfg { pub fn default_cfg() -> Cfg } // 20, 4, 1, -9e15, 9e15, -7, 21

impl Dec {
    pub fn nan() -> Self; pub fn inf(sign: i8) -> Self; pub fn zero(sign: i8) -> Self;
    pub fn is_nan(&self) -> bool; pub fn is_zero(&self) -> bool;
    pub fn is_inf(&self) -> bool; pub fn is_finite(&self) -> bool; pub fn is_int(&self) -> bool;
    pub fn signum(&self) -> i8;        // 0 for NaN and ±0; else sign
    pub fn digits_count(&self) -> i64; // significant digits; 0 for ±0
    pub fn lead_exp(&self) -> i64;     // Fin only: exp + digits_count - 1
    pub fn cmp(&self, y: &Dec) -> i8;  // -1|0|1; NaN involved => 0 (TS maps to null)
    // invariants: after any construction, MSB limb != 0 and < BASE (checked in tests)
}
```
Also `impl Dec { pub fn from_limbs(sign: i8, exp: i64, limbs: Vec<u32>) -> Self }` normalizing (strips leading zero limbs, empty limbs → Zero).

- [ ] **Step 1: Write failing tests** — `rs_lib/tests/core.rs`:
```rust
// anchors (exact)
assert_eq!(Dec::from_limbs(1, 2, vec![123]).digits_count(), 3);   // 123
assert_eq!(Dec::from_limbs(1, -1, vec![5]).lead_exp(), -1);       // 0.5
assert_eq!(Dec::from_limbs(1, 0, vec![0]).kind, Kind::Zero);      // normalization
assert_eq!(Dec::from_limbs(1, 2, vec![0, 123]).lead_exp(), 13);  // D = 123e9 (12 digits), value = 1.23e13
// cmp
assert_eq!(Dec::from_limbs(1, 0, vec![10]).cmp(&Dec::from_limbs(1, 1, vec![1])), 0); // 10 == 10
assert_eq!(Dec::zero(-1).cmp(&Dec::zero(1)), 0);                    // -0 cmp 0 == 0
assert_eq!(Dec::nan().cmp(&Dec::from_limbs(1, 0, vec![1])), 0);     // NaN cmp => 0
assert!(Dec::inf(1).cmp(&Dec::from_limbs(1, 5, vec![999999999])) > 0);
assert_eq!(Dec::zero(-1).signum(), 0);
```
Run: `cargo test -p decimal-rs --test core` → FAIL (module missing).
- [ ] **Step 2: Implement `decimal.rs`** per the interfaces above.
- [ ] **Step 3: Verify green** — Run: `cargo test -p decimal-rs` → PASS.
- [ ] **Step 4: Commit** — `git add rs_lib && git commit -m "feat: core Dec type, Cfg, cmp and predicates"`

---

### Task 4: `parse_str` (all constructor input forms)

**Files:**
- Create: `rs_lib/src/parse.rs`, `rs_lib/tests/parse.rs`
- Modify: `rs_lib/src/lib.rs`

**Interfaces:**
- Consumes: `Dec` (Task 3).
- Produces: `pub fn parse_str(s: &str) -> Dec` — mirrors the decimal.js constructor exactly (read `decimal.mjs` lines ~195–320 for the exact rules): trim, decimal with optional `e`/`E` exponent, hex/octal/binary `0x`/`0X`/`0o`/`0O`/`0b`/`0B` with optional `p`/`P` binary exponent, `"Infinity"`/`"-Infinity"`/`"NaN"` (case-insensitive, no sign on NaN), invalid → `NaN`. **No minE/maxE clamping in the constructor** (results only) — but exponents with |e| > EXP_LIMIT → NaN. Number/bigint inputs are handled on the TS side (JS `String(n)`) — Rust sees strings only.

- [ ] **Step 1: Write failing tests** — `rs_lib/tests/parse.rs`:
```rust
// value equality via a to-digits helper is overkill: assert fields on small cases
let d = parse_str("123");
assert_eq!((d.sign, d.kind, d.exp, d.limbs), (1, Kind::Fin, 2, vec![123]));
assert_eq!(parse_str("-0").kind, Kind::Zero);          assert_eq!(parse_str("-0").sign, -1);
assert!(parse_str("abc").is_nan());
assert_eq!(parse_str("  42  ").exp, 1);
assert_eq!(parse_str(".5"), parse_str("0.5"));
assert_eq!(parse_str("5."), parse_str("5"));
assert_eq!(parse_str("1.23e5").cmp(&parse_str("123000")), 0);
assert_eq!(parse_str("0x1F").exp, 1);                   // 31
assert_eq!(parse_str("0x1.8P3").cmp(&parse_str("12")), 0); // 1.5 * 8 = 12
assert_eq!(parse_str("0o17").cmp(&parse_str("15")), 0);
assert_eq!(parse_str("0b101").cmp(&parse_str("5")), 0);
assert_eq!(parse_str("Infinity").kind, Kind::Inf);
assert!(parse_str("1e9000000000000001").is_nan());       // |e| > 9e15
assert_eq!(parse_str("1e9000000000000000").exp, 9_000_000_000_000_000);
assert!(parse_str("1.2.3").is_nan());
```
Run: `cargo test -p decimal-rs --test parse` → FAIL.
- [ ] **Step 2: Implement `parse_str`** in `rs_lib/src/parse.rs` (read the vendor constructor first; mirror its acceptance exactly, including `+1`, `- 5`, and the single-decimal-point rule).
- [ ] **Step 3: Verify green** — Run: `cargo test -p decimal-rs --test parse` → PASS.
- [ ] **Step 4: Commit** — `git commit -am "feat: parse_str mirroring the decimal.js constructor"`

---

### Task 5: Formatting — `to_string`, `to_fixed`, `to_exponential`, `to_precision`, base strings

**Files:**
- Create: `rs_lib/src/format.rs`, `rs_lib/tests/format.rs`
- Modify: `rs_lib/src/lib.rs`

**Interfaces:**
- Consumes: `Dec`, `Cfg` (Task 3).
- Produces:
```rust
impl Dec {
    pub fn to_string(&self, cfg: &Cfg) -> String;                    // finiteToString w/ toExpNeg/toExpPos
    pub fn to_fixed(&self, dp: Option<u32>, rm: u8, cfg: &Cfg) -> String;
    pub fn to_exponential(&self, dp: Option<u32>, rm: u8, cfg: &Cfg) -> String;
    pub fn to_precision(&self, sd: Option<u32>, rm: u8, cfg: &Cfg) -> String;
    pub fn to_sd(&self, y: Option<&Dec>, rm: Option<u8>) -> Option<i64>;   // None => null in JS
    pub fn to_dp(&self, y: Option<&Dec>, rm: Option<u8>) -> Option<i64>;
    pub fn to_base_string(&self, base: u32, sd: Option<u32>, rm: u8, cfg: &Cfg) -> String; // base 2|8|16, "0x1.999p-2" shape
}
```
Rounding inside formatting uses the given `rm` (decimal.js passes the method's rm param, not cfg.rounding — mirror the vendor). Exponent format: `e+21` / `e-7` (sign always present, no zero-padding — verify against vendor `finiteToString`).

- [ ] **Step 1: Write failing tests** — `rs_lib/tests/format.rs` (use a local helper `fn d(s: &str) -> Dec { parse_str(s) }`):
```rust
let cfg = Cfg::default_cfg();
assert_eq!(d("123.456").to_string(&cfg), "123.456");
assert_eq!(d("1e-7").to_string(&cfg), "0.0000001");        // lead_exp -7 is NOT < toExpNeg -7
assert_eq!(d("1e-8").to_string(&cfg), "1e-8");
assert_eq!(d("1e21").to_string(&cfg), "1e+21");            // lead_exp 21 >= toExpPos 21
assert_eq!(d("1e20").to_string(&cfg), "1000000000000000000000");
assert_eq!(d("0").to_exponential(Some(2), 4, &cfg), "0.0e+0");
assert_eq!(d("1234.56").to_exponential(Some(3), 4, &cfg), "1.23e+3");
assert_eq!(d("123.456").to_fixed(Some(2), 4, &cfg), "123.46");
assert_eq!(d("0.5").to_fixed(Some(0), 4, &cfg), "1");
assert_eq!(d("1.5").to_fixed(Some(0), 6, &cfg), "2");      // half-even
assert_eq!(d("0.5").to_fixed(Some(0), 6, &cfg), "0");
assert_eq!(d("1234.56").to_precision(Some(3), 4, &cfg), "1230");
assert_eq!(d("0.00123").to_precision(Some(2), 4, &cfg), "0.0012");
assert_eq!(d("1.5").to_base_string(16, Some(1), 4, &cfg), "0x1.8p0");
assert_eq!(d("1").to_base_string(16, Some(4), 4, &cfg) /* 1/3 not constructible here: see property below */, "0x1p0");
assert_eq!(d("10").to_base_string(2, None, 4, &cfg), "0x1.01p3");
```
Plus: port **every case** from `vendor/decimal.js/test/modules/toString.js`, `toFixed.js`, `toExponential.js`, `toPrecision.js`, `toSD.js`, `toDP.js`, `toBinary.js`, `toOctal.js`, `toHex.js` into this file (adapt `T(...)` calls to plain asserts; these are the bit-for-bit reference).
Run: `cargo test -p decimal-rs --test format` → FAIL.
- [ ] **Step 2: Implement `format.rs`** (read vendor `finiteToString`/`convertBase` first — mirror the algorithms, especially the `convertBase` for 2/8/16 which works on the integer significand).
- [ ] **Step 3: Verify green** — Run: `cargo test -p decimal-rs --test format` → PASS.
- [ ] **Step 4: Commit** — `git commit -am "feat: formatting (toString/toFixed/toExponential/toPrecision/bases)"`

---

### Task 6: `round` — the finalise pass, 8 modes, minE/maxE

**Files:**
- Create: `rs_lib/src/round.rs`, `rs_lib/tests/round.rs`
- Modify: `rs_lib/src/lib.rs`

**Interfaces:**
- Consumes: `Dec`, `Cfg` (Task 3).
- Produces: `pub fn round(x: &Dec, sd: Option<i64>, rm: u8, cfg: &Cfg) -> Dec` — decimal.js `finalise` semantics: truncate `x` to `sd` significant digits (None = keep all) with rounding mode `rm`, drop trailing zeros, then overflow/underflow: if result `lead_exp > cfg.max_e` → `±Inf` (sign of x), if `lead_exp < cfg.min_e` → `±0` (sign per vendor rules — read `finalise` in `decimal.mjs` for the exact underflow-zero sign). NaN/Inf pass through unchanged (except NaN stays NaN).

- [ ] **Step 1: Write failing tests** — `rs_lib/tests/round.rs` (the Review Focus #1/#2 tables, exact):
```rust
let mut cfg = Cfg::default_cfg();
// 0.125 at 2 significant digits, all 8 modes, positive
let x = parse_str("0.125");
let cases: [(u8, &str); 9] = [(0,"0.13"),(1,"0.12"),(2,"0.13"),(3,"0.12"),(4,"0.13"),(5,"0.12"),(6,"0.12"),(7,"0.13"),(8,"0.12")];
for (rm, exp) in cases { assert_eq!(round(&x, Some(2), rm, &cfg).to_string(&cfg), exp); }
// negative
let y = parse_str("-0.125");
assert_eq!(round(&y, Some(2), 0, &cfg).to_string(&cfg), "-0.13");
assert_eq!(round(&y, Some(2), 2, &cfg).to_string(&cfg), "-0.12");
assert_eq!(round(&y, Some(2), 3, &cfg).to_string(&cfg), "-0.13");
assert_eq!(round(&y, Some(2), 6, &cfg).to_string(&cfg), "-0.12"); // half-even keeps 2
assert_eq!(round(&y, Some(2), 7, &cfg).to_string(&cfg), "-0.12");
assert_eq!(round(&y, Some(2), 8, &cfg).to_string(&cfg), "-0.13");
// carry propagating
assert_eq!(round(&parse_str("9.99"), Some(2), 4, &cfg).to_string(&cfg), "10");
// overflow / underflow
cfg.max_e = 5;  assert!(round(&parse_str("1e10"), None, 4, &cfg).is_inf());
cfg.min_e = -5; assert!(round(&parse_str("1.23e-10"), None, 4, &cfg).is_zero());
// passthrough
assert!(round(&Dec::nan(), Some(2), 4, &cfg).is_nan());
assert!(round(&Dec::inf(-1), None, 4, &cfg).is_inf());
```
Plus: port the cases from `vendor/decimal.js/test/modules/round.js`, `ceil.js`, `floor.js`, `trunc.js` that concern rounding behavior.
Run: `cargo test -p decimal-rs --test round` → FAIL.
- [ ] **Step 2: Implement `round.rs`** (mirror vendor `finalise` including the `isTruncated` and trailing-zero removal).
- [ ] **Step 3: Verify green** — Run: `cargo test -p decimal-rs --test round` → PASS.
- [ ] **Step 4: Commit** — `git commit -am "feat: round (finalise) with the 8 rounding modes and minE/maxE"`

---

### Task 7: `add` / `sub`

**Files:**
- Create: `rs_lib/src/addsub.rs`, `rs_lib/tests/addsub.rs`
- Modify: `rs_lib/src/lib.rs`

**Interfaces:**
- Consumes: `Dec`, `Cfg`, `round` (Tasks 3, 6).
- Produces: `impl Dec { pub fn add(&self, y: &Dec, cfg: &Cfg) -> Dec; pub fn sub(&self, y: &Dec, cfg: &Cfg) -> Dec; }`
- Specials (mirror vendor `plus`/`minus`): NaN → NaN; Inf ± Inf opposite signs → NaN; Inf otherwise → Inf (sign); 0 + (−0) → +0, (−0) + 0 → +0 (read vendor for the exact sign rule); finite: align exponents, accumulate with carry/borrow, `round` to `cfg.precision`.
- **Alignment subtlety (the part that bites):** exponent offsets that are not multiples of 9 require splitting the boundary limb (vendor does the equivalent with its base-7 `reverse`/`unshift`). Align in 9-digit chunks: shift the smaller by `offset/9` chunks and split the boundary digit group by `10^(offset%9)`.

- [ ] **Step 1: Write failing tests** — `rs_lib/tests/addsub.rs`:
```rust
let cfg = Cfg::default_cfg();
assert_eq!(parse_str("0.1").add(&parse_str("0.2"), &cfg).to_string(&cfg), "0.3"); // exact, unlike f64
assert_eq!(parse_str("1e9").add(&parse_str("1e-9"), &cfg).to_string(&cfg), "1000000000.000000001");
assert_eq!(parse_str("99999999999999999999").add(&parse_str("1"), &cfg).to_string(&cfg), "100000000000000000000"); // 21 digits -> 20
assert_eq!(parse_str("1").sub(&parse_str("1"), &cfg).sign, 1); // +0
// -0 + 0 and friends: do NOT guess — port the exact -0 cases from the official plus.js/minus.js
assert!(parse_str("Infinity").add(&parse_str("-Infinity"), &cfg).is_nan());
assert!(parse_str("Infinity").add(&parse_str("Infinity"), &cfg).is_inf());
// non-multiple-of-9 offsets (the limb-split case)
assert_eq!(parse_str("1e10").add(&parse_str("1"), &cfg).to_string(&cfg), "10000000001");
assert_eq!(parse_str("1.5").sub(&parse_str("1e-5"), &cfg).to_string(&cfg), "1.49999");
assert_eq!(parse_str("1e-10").add(&parse_str("1e-19"), &cfg).to_string(&cfg), "0.00000000010000000001");
```
Plus: port **every case** from `vendor/decimal.js/test/modules/plus.js` and `minus.js` (they are the bit-for-bit reference for sign/rounding edges).
Run: `cargo test -p decimal-rs --test addsub` → FAIL.
- [ ] **Step 2: Implement `addsub.rs`** (read vendor `plus`/`minus` first).
- [ ] **Step 3: Verify green** — Run: `cargo test -p decimal-rs --test addsub` → PASS.
- [ ] **Step 4: Commit** — `git commit -am "feat: add and sub with 9-digit chunk alignment"`

---

### Task 8: `mul` — schoolbook + Karatsuba

**Files:**
- Create: `rs_lib/src/mul.rs`, `rs_lib/tests/mul.rs`, `rs_lib/tests/property.rs`
- Modify: `rs_lib/src/lib.rs`

**Interfaces:**
- Consumes: `Dec`, `Cfg`, `round` (Tasks 3, 6).
- Produces: `impl Dec { pub fn mul(&self, y: &Dec, cfg: &Cfg) -> Dec; }`
- Internals: `fn schoolbook(a: &[u32], b: &[u32]) -> Vec<u32>` (u64 accumulator — exact, max term ≈ 1e18 < 2^63); `fn karatsuba(a: &[u32], b: &[u32]) -> Vec<u32>`; `const KARATSUBA_MIN: usize = 64;` (limb threshold, fixed start value — tuning is a later benchmark, not a v1 gate). exp = exp_a + exp_b; NaN/Inf/zero specials mirror vendor `times`.

- [ ] **Step 1: Write failing tests** — `rs_lib/tests/mul.rs`:
```rust
let cfg = Cfg::default_cfg();
assert_eq!(parse_str("999999999").mul(&parse_str("999999999"), &cfg).to_string(&cfg), "999999998000000001");
assert_eq!(parse_str("1e20").mul(&parse_str("1e-20"), &cfg).to_string(&cfg), "1");
assert_eq!(parse_str("1000000000").mul(&parse_str("1000000000"), &cfg).to_string(&cfg), "1e+18"); // 10^18, 19 digits
assert_eq!(parse_str("-0").mul(&parse_str("-5"), &cfg).sign, 1); // +0
assert!(parse_str("Infinity").mul(&parse_str("0"), &cfg).is_nan());
// 1000-digit known square (needs precision 2000, not the default 20):
let mut c = cfg; c.precision = 2000;
let a = parse_str(&format!("1{}1", "0".repeat(499)));           // a = 10^500 + 1 (501 digits)
let sq = a.mul(&a, &c);
assert_eq!(sq.to_string(&c), format!("1{}2{}1", "0".repeat(999), "0".repeat(499))); // 10^1000 + 2·10^500 + 1
```
Plus: port every case from `vendor/decimal.js/test/modules/times.js`.
Run: `cargo test -p decimal-rs --test mul` → FAIL.
- [ ] **Step 2: Implement `mul.rs`** (schoolbook first; then Karatsuba — split at the limb midpoint, standard 3-multiply form on base-1e9 with the `BASE`/`BASE²` recombination — the recombination must use u128 or two u64 halves since `(1e9)²·c` exceeds u64).
- [ ] **Step 3: Add the Karatsuba==schoolbook property test** — `rs_lib/tests/property.rs`:
```rust
proptest! {
  #[test]
  fn karatsuba_matches_schoolbook(a in 0..128usize, b in 0..128usize) {
      let va: Vec<u32> = (0..a).map(|i| (splitmix(i) % 1_000_000_000) as u32).collect();
      let vb: Vec<u32> = (0..b).map(|i| (splitmix(i + 999) % 1_000_000_000) as u32).collect();
      prop_assert_eq!(karatsuba(&va, &vb), schoolbook(&va, &vb));
  }
}
```
(Expose `schoolbook`/`karatsuba` as `#[doc(hidden)] pub` or use `#[cfg(test)] pub mod` so the test can call them; `splitmix` = a small deterministic hash in the test file.)
- [ ] **Step 4: Verify green** — Run: `cargo test -p decimal-rs` → PASS.
- [ ] **Step 5: Commit** — `git commit -am "feat: mul with schoolbook and Karatsuba"`

---

### Task 9: `pow` + binary `hypot`

**Files:**
- Create: `rs_lib/src/pow.rs`, `rs_lib/src/hypot.rs`, `rs_lib/tests/pow.rs`
- Modify: `rs_lib/src/lib.rs`

**Interfaces:**
- Consumes: `Dec`, `Cfg`, add/sub/mul (Tasks 3, 6, 7, 8). `exp`/`ln` are **not** available yet (Task 13) — for non-integer exponents, delegate to a `#[doc(hidden)] pub fn pow_general(x: &Dec, y: &Dec, cfg: &Cfg) -> Dec` that Task 13 fills in (declare it now with a `todo!()` body; Task 13 replaces the body and Task 9's tests cover only integer-exponent paths + special cases).
- Produces: `impl Dec { pub fn pow(&self, y: &Dec, cfg: &Cfg) -> Dec; pub fn hypot(&self, y: &Dec, cfg: &Cfg) -> Dec; }` (hypot = sqrt(x² + y²) via Task 12's `sqrt`? — **no**: `sqrt` lands in Task 12, after this task. So `hypot` is implemented here with its own Newton loop, or Task 9 defers the Newton loop to a shared `fn newton_sqrt(x: &Dec, cfg: &Cfg) -> Dec` in `root.rs` created now and reused by Task 12. **Do the latter:** create `rs_lib/src/root.rs` now with `newton_sqrt` used by both.)

- [ ] **Step 1: Write failing tests** — `rs_lib/tests/pow.rs`:
```rust
let cfg = Cfg::default_cfg();
assert_eq!(parse_str("2").pow(&parse_str("10"), &cfg).to_string(&cfg), "1024");
assert_eq!(parse_str("2").pow(&parse_str("-10"), &cfg).to_string(&cfg), "0.0009765625");
assert_eq!(parse_str("0").pow(&parse_str("0"), &cfg).to_string(&cfg), "1");
assert_eq!(parse_str("-8").pow(&parse_str("3"), &cfg).to_string(&cfg), "-512");
#[ignore = "task 13 fills pow_general"]
fn fractional_cases() { assert!(parse_str("-1").pow(&parse_str("0.5"), &Cfg::default_cfg()).is_nan()); }
assert!(parse_str("0").pow(&parse_str("-1"), &cfg).is_inf());
assert_eq!(parse_str("3").hypot(&parse_str("4"), &cfg).to_string(&cfg), "5");
assert_eq!(parse_str("0").hypot(&parse_str("0"), &cfg).to_string(&cfg), "0");
assert!(parse_str("Infinity").hypot(&parse_str("1"), &cfg).is_inf());
```
Plus: port every case from `vendor/decimal.js/test/modules/intPow.js`, `pow.js` (integer-exp and special rows only — the non-integer rows will be re-run in Task 13), `hypot.js` (2-arg rows).
Run: `cargo test -p decimal-rs --test pow` → FAIL.
- [ ] **Step 2: Implement** `pow.rs` (integer exponent: repeated squaring on the significand, exactly as vendor `intPow`; specials mirror vendor) and `root.rs::newton_sqrt` + `hypot.rs` (read vendor `hypotenuse` first — it guards against overflow/underflow of the intermediate squares).
- [ ] **Step 3: Verify green** — Run: `cargo test -p decimal-rs --test pow` → PASS.
- [ ] **Step 4: Commit** — `git commit -am "feat: pow (integer paths) and hypot"`

---

### Task 10: `div` / `div_to_int` — single-limb divisor path

**Files:**
- Create: `rs_lib/src/div.rs`, `rs_lib/tests/div.rs`
- Modify: `rs_lib/src/lib.rs`

**Interfaces:**
- Consumes: `Dec`, `Cfg`, add/sub/mul/round (Tasks 3, 6, 7, 8).
- Produces: `impl Dec { pub fn div(&self, y: &Dec, cfg: &Cfg) -> Dec; pub fn div_to_int(&self, y: &Dec, cfg: &Cfg) -> Dec; }`
- This task implements the **divisor-fits-in-one-limb** path only (y's significand < 1e9) — that is vendor's `yL === 1` fast path, which covers nearly all real-world division (division by small constants, by precision-scaled values). Multi-limb divisors return `todo!()` with a clear `#[track_caller]` panic for now (Task 11 replaces it).
- Correctly-rounded quotient: compute to `precision + guard digits` (vendor computes extra working digits — mirror its count exactly from the `divide` IIFE in `decimal.mjs`), then `round` to `precision`. `div_to_int` = quotient truncated toward zero. Specials mirror vendor (÷0 → ±Inf or NaN per sign).

- [ ] **Step 1: Write failing tests** — `rs_lib/tests/div.rs`:
```rust
let cfg = Cfg::default_cfg();
assert_eq!(parse_str("1").div(&parse_str("3"), &cfg).to_string(&cfg), "0.33333333333333333333");
let mut c2 = cfg; c2.precision = 2;
assert_eq!(parse_str("2").div(&parse_str("3"), &c2).to_string(&c2), "0.67");
assert_eq!(parse_str("1").div(&parse_str("6"), &c2).to_string(&c2), "0.17"); // 0.1666… -> 2 sig digits
assert_eq!(parse_str("10").div(&parse_str("3"), &cfg).to_string(&cfg), "3.3333333333333333333");
// divToInt truncation
assert_eq!(parse_str("10").div_to_int(&parse_str("3"), &cfg).to_string(&cfg), "3");
assert_eq!(parse_str("-10").div_to_int(&parse_str("3"), &cfg).to_string(&cfg), "-3");
// remainder identity (review focus #5)
let a = parse_str("123456789.123456789"); let b = parse_str("7");
let q = a.div_to_int(&b, &cfg);
let r = a.sub(&b.mul(&q, &cfg), &cfg);
assert!(r.cmp(&Dec::zero(1)) >= 0);   // 0 <= r
assert!(r.cmp(&b) < 0);               // r < b
assert!(parse_str("1").div(&parse_str("0"), &cfg).is_inf());
assert!(parse_str("0").div(&parse_str("0"), &cfg).is_nan());
```
Plus: port every case from `vendor/decimal.js/test/modules/div.js` and `divToInt.js` whose divisor has ≤ 9 significant digits (tag the multi-limb-divisor cases with `#[ignore = "task 11"]` so the file is the complete reference).
Run: `cargo test -p decimal-rs --test div` → FAIL.
- [ ] **Step 2: Implement the single-limb path** in `div.rs` (read the vendor `divide` IIFE — lines ~2674–2810 of `decimal.mjs` — and mirror its long-division loop and working-digit count).
- [ ] **Step 3: Verify green** — Run: `cargo test -p decimal-rs --test div` → PASS (ignored cases listed).
- [ ] **Step 4: Commit** — `git commit -am "feat: div with single-limb divisor path"`

---

### Task 11: `div` — multi-limb divisor (Knuth Algorithm D)

**Files:**
- Modify: `rs_lib/src/div.rs`, `rs_lib/tests/div.rs`

**Interfaces:**
- Consumes: Task 10's single-limb path (keep it — dispatch on divisor size).
- Produces: multi-limb divisor support replacing the `todo!()`: normalize (shift both so divisor MSB ≥ BASE/2), Knuth D quotient estimation (`qhat` from the top two limbs of the dividend window), correct by subtraction. Result then `round`ed exactly as in Task 10.
- [ ] **Step 1: Un-ignore + extend tests** — enable the `#[ignore]`d cases from Task 10; add:
```rust
// multi-limb divisors (review focus #5)
assert_eq!(parse_str("1").div(&parse_str("33333333333333333333"), &cfg).to_string(&cfg), "3e-20");
let a = parse_str("123456789012345678901234567890");
let b = parse_str("987654321987654321");
let q = a.div_to_int(&b, &cfg);
let r = a.sub(&b.mul(&q, &cfg), &cfg);
// r must be 0 < r < b
assert!(r.sign() > 0);
assert!(r.cmp(&b) < 0);
```
Add a property test in `property.rs`: 200 random pairs (dividend ≤ 200 limbs, divisor 10–200 limbs, seed splitmix): `q = div_to_int(a,b)` satisfies `0 ≤ a − b·q < b` (for positive operands).
Run: `cargo test -p decimal-rs --test div` → FAIL (panics on the multi-limb cases).
- [ ] **Step 2: Implement Knuth D** in `div.rs` (Knuth TAOCP Vol. 2 §4.3.1 Algorithm D; normalization factor = BASE / (divisor MSB + 1)).
- [ ] **Step 3: Verify green** — Run: `cargo test -p decimal-rs` → PASS (all div cases + property).
- [ ] **Step 4: Commit** — `git commit -am "feat: div with Knuth D multi-limb divisor"`

---

### Task 12: `rem` (5 modulo modes), `sqrt`, `cbrt`

**Files:**
- Create: `rs_lib/src/modop.rs`, `rs_lib/tests/modop.rs`; move/finish `rs_lib/src/root.rs` (`sqrt`, `cbrt` public)
- Modify: `rs_lib/src/lib.rs`, `rs_lib/tests/pow.rs` (re-enable `newton_sqrt` usage)

**Interfaces:**
- Consumes: Tasks 3, 6, 7, 8, 10, 11 (`div_to_int` with the mode-appropriate rounding), `newton_sqrt` (Task 9).
- Produces:
```rust
impl Dec {
    pub fn rem(&self, y: &Dec, cfg: &Cfg) -> Dec;       // r = x - y * q, q per cfg.modulo mode
    pub fn sqrt(&self, cfg: &Cfg) -> Dec;               // public wrapper over newton_sqrt
    pub fn cbrt(&self, cfg: &Cfg) -> Dec;
}
```
Modulo modes (fixed): `0 ZERO` → q = `div_to_int` (toward zero); `1 EUCLID` (default) → r takes the sign of y; `3 FLOOR` → r takes the sign of x (q floored); `6 TRUNC` → q truncated, r sign of x; `9 ROUND` → q rounded half-up. Implement via the vendor `modulo` logic (read it — it recomputes q per mode from the same division). Specials mirror vendor (`rem` by 0 → NaN, `rem` of 0 → ±0 with the right sign, Inf → NaN).

- [ ] **Step 1: Write failing tests** — `rs_lib/tests/modop.rs`:
```rust
let cfg = Cfg::default_cfg();                    // EUCLID
assert_eq!(parse_str("10").rem(&parse_str("3"), &cfg).to_string(&cfg), "1");
assert_eq!(parse_str("-10").rem(&parse_str("3"), &cfg).to_string(&cfg), "2");
let mut c = cfg; c.modulo = 3;                   // FLOOR
assert_eq!(parse_str("-10").rem(&parse_str("3"), &c).to_string(&c), "-2");
let mut t = cfg; t.modulo = 6;                   // TRUNC
assert_eq!(parse_str("-10").rem(&parse_str("3"), &t).to_string(&t), "-1");
let mut z = cfg; z.modulo = 0;                   // ZERO
assert_eq!(parse_str("-10").rem(&parse_str("3"), &z).to_string(&z), "-1");
let mut r = cfg; r.modulo = 9;                   // ROUND
assert_eq!(parse_str("10").rem(&parse_str("4"), &r).to_string(&r), "-2"); // q = round(2.5) = 3 -> 10-12
assert!(parse_str("1").rem(&parse_str("0"), &cfg).is_nan());
assert_eq!(parse_str("0").rem(&parse_str("5"), &cfg).sign, 1); // +0
// sqrt / cbrt
assert_eq!(parse_str("2").sqrt(&cfg).to_string(&cfg), "1.4142135623730950488");
assert_eq!(parse_str("4").sqrt(&cfg).to_string(&cfg), "2");
assert_eq!(parse_str("0.0009").sqrt(&cfg).to_string(&cfg), "0.03");
assert_eq!(parse_str("-27").cbrt(&cfg).to_string(&cfg), "-3");
assert_eq!(parse_str("8").cbrt(&cfg).to_string(&cfg), "2");
assert!(parse_str("-1").sqrt(&cfg).is_nan());
```
Plus: port every case from `vendor/decimal.js/test/modules/mod.js`, `sqrt.js`, `cbrt.js`. Port only the **sqrt rows** of `powSqrt.js` now — its pow rows stay deferred to Task 13 (`pow_general` is still `todo!()` here).
Run: `cargo test -p decimal-rs --test modop` → FAIL.
- [ ] **Step 2: Implement** `modop.rs` (mirror vendor `modulo`) and finish `root.rs` (`cbrt` = vendor's Newton scheme; read its `cbrt` — it uses a specific iteration count and temporary precision).
- [ ] **Step 3: Verify green** — Run: `cargo test -p decimal-rs` → PASS.
- [ ] **Step 4: Commit** — `git commit -am "feat: rem (5 modulo modes), sqrt and cbrt"`

---

### Task 13: `exp`, `ln`, `log` (+ fills `pow_general`)

**Files:**
- Create: `rs_lib/src/exp_ln.rs`, `rs_lib/tests/exp_ln.rs`
- Modify: `rs_lib/src/pow.rs` (replace `pow_general` `todo!()` with the vendor scheme via `exp`/`ln`)

**Interfaces:**
- Consumes: Tasks 3, 6, 7, 8, 10, 11, 12 (all core ops).
- Produces: `impl Dec { pub fn exp(&self, cfg: &Cfg) -> Dec; pub fn ln(&self, cfg: &Cfg) -> Dec; pub fn log(&self, base: &Dec, cfg: &Cfg) -> Dec; }` and the public constants `pub const PI: &str` and `pub const LN10: &str` (1025-digit literals copied from the vendor file — Tasks 14/16 tests import these).
- **Method (fixed):** mirror the vendor's series exactly — read `naturalExponential` and `naturalLogarithm` in `decimal.mjs`: temporary precision = `precision + max(5, lead_exp)` (the vendor formula), argument reduction (ln: reduce x toward 1 via square-root extraction and powers of 2; exp: range reduction), series until the term is negligible, then `round`. Constants `LN10` and `PI` at 1025 digits (copy the string literals from the vendor file — they are right there at the top of `decimal.mjs`). Bit-for-bit is achievable because the vendor's iteration structure is deterministic once the core ops are bit-exact.

- [ ] **Step 1: Write failing tests** — `rs_lib/tests/exp_ln.rs`:
```rust
let cfg = Cfg::default_cfg();
assert_eq!(parse_str("1").exp(&cfg).to_string(&cfg), "2.7182818284590452354");
assert_eq!(parse_str("0").exp(&cfg).to_string(&cfg), "1");
assert_eq!(parse_str("1").ln(&cfg).to_string(&cfg), "0");
assert_eq!(parse_str("1000").log(&parse_str("10"), &cfg).to_string(&cfg), "3");
assert!(parse_str("-1").exp(&cfg).is_nan());  // negative exp? vendor: exp of negative is fine — use ln(-1) instead:
assert!(parse_str("-1").ln(&cfg).is_nan());
assert!(parse_str("0").ln(&cfg).is_inf());    // ln(0) = -Infinity
let e20 = parse_str("2.7182818284590452353602874713526624977572470937"); // 40 digits
let back = e20.ln(&cfg);
// |ln(e) - 1| < 1e-18 at 20 digits. Define the helper HERE (Tasks 14-16 reuse it):
// fn abs_lt_1e(&self, n: i32) -> bool { self.cmp(&parse_str(&format!("1e-{}", n))) < 0 }  (on |x|)
assert!(back.sub(&parse_str("1"), &cfg).abs_lt_1e(-18));
// 1000-digit convergence: exp(1) at precision 1010 must agree with the 1000-digit known prefix of e (embed the 1000-digit string of e in the test)
```
Plus: port every case from `vendor/decimal.js/test/modules/exp.js`, `ln.js`, `log.js`; re-run the previously deferred non-integer rows of `pow.js` + `powSqrt.js` (now that `pow_general` works).
Run: `cargo test -p decimal-rs --test exp_ln` → FAIL.
- [ ] **Step 2: Implement `exp_ln.rs`** (mirror the vendor series; wire `pow_general` in `pow.rs`: vendor `intPow` for integers, else `exp(y * ln(x))` with the vendor's special-case handling — copy the control flow from `pow` in `decimal.mjs`).
- [ ] **Step 3: Verify green** — Run: `cargo test -p decimal-rs` → PASS.
- [ ] **Step 4: Commit** — `git commit -am "feat: exp, ln, log and full pow"`

---

### Task 14: Circular trig — `sin`, `cos`, `tan`, `asin`, `acos`, `atan`

**Files:**
- Create: `rs_lib/src/trig.rs`, `rs_lib/tests/trig.rs`
- Modify: `rs_lib/src/lib.rs`

**Interfaces:**
- Consumes: Tasks 3–13 (all core ops incl. `ln`/`exp` for `atan` if the vendor uses it).
- Produces: `impl Dec { pub fn sin(&self, cfg: &Cfg) -> Dec; pub fn cos(&self, cfg: &Cfg) -> Dec; pub fn tan(&self, cfg: &Cfg) -> Dec; pub fn asin(&self, cfg: &Cfg) -> Dec; pub fn acos(&self, cfg: &Cfg) -> Dec; pub fn atan(&self, cfg: &Cfg) -> Dec; }`
- Method: mirror vendor `sine`/`cosine`/`tangent`/`arcSine`/`arcCosine`/`arcTangent` — range reduction to ±π/4 (or the vendor's exact reduction, read it), series with the vendor's temporary-precision formula, `PI` constant from Task 13. Domain errors per vendor (asin/acos |x| > 1 → NaN; atan(±Inf) → ±π/2).

- [ ] **Step 1: Write failing tests** — `rs_lib/tests/trig.rs`:
```rust
let cfg = Cfg::default_cfg();
assert_eq!(parse_str("0").sin(&cfg).to_string(&cfg), "0");
assert_eq!(parse_str("0").cos(&cfg).to_string(&cfg), "1");
assert_eq!(parse_str("0").tan(&cfg).to_string(&cfg), "0");
let pi100 = parse_str(&crate::exp_ln::PI[..101]); // PI from Task 13, truncated to 100 significant digits
assert!(pi100.div(&parse_str("2"), &cfg).sin(&cfg).sub(&parse_str("1"), &cfg).abs_lt_1e(-50)); // sin(pi/2) ~ 1
assert!(parse_str("1").atan(&cfg).sub(&pi100.div(&parse_str("4"), &cfg)).abs_lt_1e(-10)); // atan(1) ~ pi/4
assert!(parse_str("1").asin(&cfg).sub(&pi100.div(&parse_str("2"), &cfg)).abs_lt_1e(-10));
assert!(parse_str("2").asin(&cfg).is_nan());
assert!(parse_str("2").acos(&cfg).is_nan());
assert!(parse_str("Infinity").atan(&cfg).sub(&pi100.div(&parse_str("2"), &cfg)).abs_lt_1e(-10));
```
(`abs_lt_1e(n)`: helper asserting |this| < 10^-n via comparison to `parse_str(&format!("1e-{}", n))`.)
Plus: port every case from `vendor/decimal.js/test/modules/sin.js`, `cos.js`, `tan.js`, `asin.js`, `acos.js`, `atan.js`.
Run: `cargo test -p decimal-rs --test trig` → FAIL.
- [ ] **Step 2: Implement `trig.rs`** (mirror the vendor functions).
- [ ] **Step 3: Verify green** — Run: `cargo test -p decimal-rs --test trig` → PASS.
- [ ] **Step 4: Commit** — `git commit -am "feat: sin cos tan asin acos atan"`

---

### Task 15: Hyperbolic — `sinh`, `cosh`, `tanh`, `asinh`, `acosh`, `atanh`

**Files:**
- Create: `rs_lib/src/trig_hyp.rs`, `rs_lib/tests/trig_hyp.rs`
- Modify: `rs_lib/src/lib.rs`

**Interfaces:**
- Consumes: Tasks 3–14 (uses `exp` for sinh/cosh/tanh per the vendor).
- Produces: `impl Dec { pub fn sinh(&self, cfg: &Cfg) -> Dec; pub fn cosh(&self, cfg: &Cfg) -> Dec; pub fn tanh(&self, cfg: &Cfg) -> Dec; pub fn asinh(&self, cfg: &Cfg) -> Dec; pub fn acosh(&self, cfg: &Cfg) -> Dec; pub fn atanh(&self, cfg: &Cfg) -> Dec; }`

- [ ] **Step 1: Write failing tests** — `rs_lib/tests/trig_hyp.rs`:
```rust
let cfg = Cfg::default_cfg();
assert_eq!(parse_str("0").sinh(&cfg).to_string(&cfg), "0");
assert_eq!(parse_str("0").cosh(&cfg).to_string(&cfg), "1");
assert_eq!(parse_str("0").tanh(&cfg).to_string(&cfg), "0");
assert_eq!(parse_str("1").acosh(&cfg).to_string(&cfg), "0");
assert!(parse_str("0.5").acosh(&cfg).is_nan());
assert!(parse_str("1").atanh(&cfg).is_inf());       // atanh(1) = +Infinity
assert!(parse_str("-1").atanh(&cfg).is_inf());      // -Infinity
// cross-check: sinh(1) ~ (e - 1/e)/2 at 15 digits
let s = parse_str("1").sinh(&cfg);
let e = parse_str("1").exp(&cfg);
let one_over_e = parse_str("1").div(&e, &cfg);
let rhs = e.sub(&one_over_e, &cfg).div(&parse_str("2"), &cfg);
assert!(s.sub(&rhs, &cfg).abs_lt_1e(-15));
```
Plus: port every case from `vendor/decimal.js/test/modules/sinh.js`, `cosh.js`, `tanh.js`, `asinh.js`, `acosh.js`, `atanh.js`.
Run: `cargo test -p decimal-rs --test trig_hyp` → FAIL.
- [ ] **Step 2: Implement `trig_hyp.rs`** (mirror the vendor — `sinh`/`cosh`/`tanh` are built on `exp`; `asinh`/`acosh`/`atanh` on `ln`).
- [ ] **Step 3: Verify green** — Run: `cargo test -p decimal-rs --test trig_hyp` → PASS.
- [ ] **Step 4: Commit** — `git commit -am "feat: hyperbolic functions"`

---

### Task 16: `to_fraction`, `to_nearest`, `atan2`, `log2`, `log10`

**Files:**
- Create: `rs_lib/src/fraction.rs`, `rs_lib/tests/fraction.rs`
- Modify: `rs_lib/src/lib.rs`

**Interfaces:**
- Consumes: Tasks 3–13 (`ln` for log2/log10; all core ops).
- Produces:
```rust
impl Dec {
    pub fn to_fraction(&self, max_denominator: &Dec, cfg: &Cfg) -> Vec<Dec>; // [numerator, denominator], both ≥ 0 for x ≥ 0
    pub fn to_nearest(&self, y: &Dec, cfg: &Cfg) -> Dec;
    pub fn atan2(&self, y: &Dec, cfg: &Cfg) -> Dec;   // atan2(self, y) — matches P.atan2(y)
    pub fn log2(&self, cfg: &Cfg) -> Dec;             // ln(x) / ln(2)
    pub fn log10(&self, cfg: &Cfg) -> Dec;            // ln(x) / LN10
}
```

- [ ] **Step 1: Write failing tests** — `rs_lib/tests/fraction.rs`:
```rust
let cfg = Cfg::default_cfg();
let f = parse_str("1.5").to_fraction(&parse_str("100"), &cfg);
assert_eq!(f[0].to_string(&cfg), "3"); assert_eq!(f[1].to_string(&cfg), "2");
let f = parse_str("22").div(&parse_str("7"), &cfg).to_fraction(&parse_str("100"), &cfg);
assert_eq!(f[0].to_string(&cfg), "22"); assert_eq!(f[1].to_string(&cfg), "7");
let f = parse_str("22").div(&parse_str("7"), &cfg).to_fraction(&parse_str("10"), &cfg);
assert_eq!(f[0].to_string(&cfg), "3"); assert_eq!(f[1].to_string(&cfg), "2");
assert_eq!(parse_str("1.6").to_nearest(&parse_str("0.5"), &cfg).to_string(&cfg), "1.5");
assert_eq!(parse_str("1.8").to_nearest(&parse_str("0.5"), &cfg).to_string(&cfg), "2");
let pi100 = parse_str(&PI100);
assert!(parse_str("1").atan2(&parse_str("1"), &cfg).sub(&pi100.div(&parse_str("4"), &cfg)).abs_lt_1e(-10));
assert!(parse_str("1").atan2(&parse_str("0"), &cfg).sub(&pi100.div(&parse_str("2"), &cfg)).abs_lt_1e(-10));
assert!(parse_str("-1").atan2(&parse_str("1"), &cfg).add(&pi100.div(&parse_str("4"), &cfg)).abs_lt_1e(-10)); // atan2(-1,1) = -pi/4
assert_eq!(parse_str("8").log2(&cfg).to_string(&cfg), "3");
assert_eq!(parse_str("1000").log10(&cfg).to_string(&cfg), "3");
assert!(parse_str("0").log2(&cfg).is_inf()); // -Infinity
```
Plus: port every case from `vendor/decimal.js/test/modules/toFraction.js`, `toNearest.js`, `atan2.js`, `log2.js`, `log10.js`.
Run: `cargo test -p decimal-rs --test fraction` → FAIL.
- [ ] **Step 2: Implement `fraction.rs`** (mirror vendor `toFraction` — continued fractions with the max-denominator stop; `toNearest` via `round(x/y)*y`; `atan2` via the vendor quadrant logic; log2/log10 via `ln` and the constants).
- [ ] **Step 3: Verify green** — Run: `cargo test -p decimal-rs` → PASS.
- [ ] **Step 4: Commit** — `git commit -am "feat: toFraction, toNearest, atan2, log2, log10"`

---

### Task 17: wasm-bindgen layer — `WDec`/`WCfg` classes, rebuilt `pkg/`

**Files:**
- Modify: `rs_lib/src/lib.rs` (add the wasm layer) — or `rs_lib/src/wasm.rs` if `lib.rs` exceeds ~150 lines
- Create: `test/wasm.test.ts` (replace the hello test's content, keep the file)

**Interfaces:**
- Consumes: every Rust core item from Tasks 3–16.
- Produces (the exact public wasm API — Task 18 codes against this, names must match):

```js
// rs_lib/pkg/decimal_rs.js exports:
class WCfg { constructor(precision, rounding, modulo, minE, maxE, toExpNeg, toExpPos) }
class WDec {
  constructor(sign, exp, limbs)      // limbs: Uint32Array (LE, base 1e9); sign 0 => NaN
  static fromStr(s: string): WDec
  // getters
  signum(): number; isNan(): boolean; isZero(): boolean; isInf(): boolean;
  isFinite(): boolean; isInt(): boolean; dp(): number; sd(): number
  toStr(): string
  // ops (y: WDec, cfg: WCfg)
  add(y, cfg): WDec; sub(y, cfg): WDec; cmp(y): number; mul(y, cfg): WDec;
  div(y, cfg): WDec; divToInt(y, cfg): WDec; mod(y, cfg): WDec;   // js_name "mod"
  pow(y, cfg): WDec; hypot(y, cfg): WDec; sqrt(cfg): WDec; cbrt(cfg): WDec;
  exp(cfg): WDec; ln(cfg): WDec; log(base, cfg): WDec; log2(cfg): WDec; log10(cfg): WDec;
  sin(cfg): WDec; cos(cfg): WDec; tan(cfg): WDec; asin(cfg): WDec; acos(cfg): WDec; atan(cfg): WDec;
  atan2(y, cfg): WDec; sinh(cfg): WDec; cosh(cfg): WDec; tanh(cfg): WDec;
  asinh(cfg): WDec; acosh(cfg): WDec; atanh(cfg): WDec;
  ceil(cfg): WDec; floor(cfg): WDec; trunc(cfg): WDec; round(sd, rm, cfg): WDec; // sd: number|null
  toFraction(maxDen, cfg): WDec[];  toNearest(y, cfg): WDec;
  // formatting (dp/sd: number|null, rm: number, cfg: WCfg)
  toFixed(dp, rm, cfg): string; toExponential(dp, rm, cfg): string;
  toPrecision(sd, rm, cfg): string; toSD(y, rm): number|null; toDP(y, rm): number|null;
  toBinary(sd, rm, cfg): string; toOctal(sd, rm, cfg): string; toHexadecimal(sd, rm, cfg): string;
}
```
Notes: `#[wasm_bindgen(js_name = "mod")]` on the `mod` method; `Option<u32>`/`Option<i64>`/`Option<&WDec>` map to JS `undefined`/`null` — use them so the TS side passes plain `undefined`/`null`. `dp()`/`sd()` return the digit counts (0 for ±0).

- [ ] **Step 1: Write the failing smoke test** — `test/wasm.test.ts`:
```ts
import { WDec, WCfg } from '../rs_lib/pkg/decimal_rs.js';
import { assertEquals } from 'jsr:@std/assert';
Deno.test('wasm layer smoke', () => {
  const cfg = new WCfg(20, 4, 1, -9000000000000000n, 9000000000000000n, -7n, 21n);
  const a = WDec.fromStr('0.1'); const b = WDec.fromStr('0.2');
  assertEquals(a.add(b, cfg).toStr(), '0.3');
  assertEquals(WDec.fromStr('1').div(WDec.fromStr('3'), cfg).toStr(), '0.33333333333333333333');
  assertEquals(WDec.fromStr('2').pow(WDec.fromStr('10'), cfg).toStr(), '1024');
  assertEquals(WDec.fromStr('1').ln(cfg).toStr(), '0');
  assertEquals(WDec.fromStr('1234.56').toExponential(3, 4, cfg), '1.23e+3');
});
```
(Adjust the i64 args: wasm-bindgen `i64` ← JS `bigint` — if you prefer `number`-sized, use `i32` for the four exponent fields in `WCfg` **only if** you clamp config to ±2^31; the spec allows ±9e15, so keep `i64`/bigint.)
Run: `deno task build && deno test -A test/wasm.test.ts` → FAIL (classes missing).
- [ ] **Step 2: Implement the wasm layer** in Rust (`#[wasm_bindgen]` thin wrappers delegating to the core).
- [ ] **Step 3: Rebuild and verify** — Run: `deno task build && deno test -A test/wasm.test.ts` → PASS.
- [ ] **Step 4: Commit** — `git commit -am "feat: wasm-bindgen layer WDec/WCfg"` (commit `rs_lib/pkg/`).

---

### Task 18: TS `Decimal` class (full surface) + official suite green on Node

**Files:**
- Create: `lib/backend.ts`, `lib/config.ts`, `lib/decimal.ts`, `index.ts` (real content), `test/official/run.js`, `scripts/build_npm.ts` (adapted from `/home/bemayer/Projects/ubique-active/scripts/build_npm.ts`), `npm/` (dnt output)
- Modify: `test/wrapper.test.ts` (extend), `deno.json` (exports, `test` + `build:npm` tasks)

**Interfaces:**
- Consumes: `rs_lib/pkg/decimal_rs.js` (Task 17 API, exact names), `vendor/decimal.js/decimal.mjs` (fallback backend + behavior reference).
- Produces: `import { Decimal } from 'index.ts'` — the complete decimal.js v10.6.0 surface (all prototype methods, statics `add/sub/mul/div/pow/mod/max/min/clamp/sum/atan2/hypot/random/clone/isDecimal`, `Decimal.config`, `Decimal.ROUND_*`/`Decimal.MOD_*` constants, `toStringTag`, `[DecimalError]` messages **identical** to decimal.js).
- Backend switching (fixed design decision — supersedes the spec's "per-call param", which would break drop-in compatibility): module-level `Decimal.backend: 'auto' | 'wasm' | 'js'` (default `'auto'`). In `'auto'`, an op uses wasm iff `totalSignificantDigits(a, b) > CROSSOVER_DIGITS` (`const CROSSOVER_DIGITS = 24`, named, tuned later by Task 20's benchmarks). `'js'` = vendored decimal.js instance; `'wasm'` forces wasm. Config is module state: `Decimal.config(...)` rebuilds the `WCfg` (and the fallback Decimal's config, keeping the two backends in lockstep, exactly as decimal.js shares config between clones).

- [ ] **Step 1: Write failing wrapper tests** — extend `test/wrapper.test.ts`:
```ts
Deno.test('drop-in surface', () => {
  assertEquals(new Decimal('0.1').plus(new Decimal('0.2')).toString(), '0.3');
  assertEquals(new Decimal(1).div(3).toString(), '0.33333333333333333333');
  assertEquals(new Decimal('1234.56').toExponential(3), '1.23e+3');
  assertEquals(new Decimal('-0').neg().toString(), '0');
  // exact error string: read the vendor's error messages in decimal.mjs and assert equality (do not guess)
  const expected = '[DecimalError] Precision out of range: 0'; // VERIFY against vendor first; fix if different
  assertThrows(() => Decimal.config({ precision: 0 }), Error, expected);
  assertEquals(Decimal.add(1, 2).toString(), '3');           // static
  assertEquals(Decimal.max(1, '2', 0.5).toString(), '2');
  assertEquals(typeof new Decimal(1).valueOf(), 'string');
});
```
Run: `deno test -A test/` → FAIL.
- [ ] **Step 2: Implement `lib/backend.ts` + `lib/config.ts` + `lib/decimal.ts`** — mirror the vendor class method by method; each method: validate args (vendor's exact error strings), dispatch wasm vs fallback, convert results. `toNumber()` = `Number(this.toString())` (TS side). `random(p)` per vendor (crypto if configured). Keep the wrapper thin — no reimplementation of math.
- [ ] **Step 3: Build the npm package and wire the official-suite runner**

`test/official/run.js` (Node, CJS — the repointing trick, do **not** modify vendor files):
```js
const Module = require('module');
const path = require('path');
const ours = path.resolve(__dirname, '../../npm/dist/cjs/index.js'); // dnt CJS entry — confirm exact path from build_npm output
const origLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === '../decimal') return origLoad.call(this, ours, ...rest);
  return origLoad.call(this, request, ...rest);
};
require('../../vendor/decimal.js/test/test.js');
```
Verify the runner makes CI fail on any test failure (check `test.js` exit code; if it doesn't exit non-zero, parse its output for the failure count and `process.exit(1)`).
Run: `deno task build && deno task build:npm && node test/official/run.js` → the **full official suite** must pass on Node.
- [ ] **Step 4: Verify green** — Run: `deno test -A test/` → PASS; official suite 100 % pass.
- [ ] **Step 5: Commit** — `git add lib index.ts test scripts npm deno.json && git commit -m "feat: Decimal wrapper with wasm/js backends; official suite green on Node"` (commit `npm/` per the ubique model).

---

### Task 19: CI — 5-runtime matrix + differential fuzzer

**Files:**
- Create: `.github/workflows/ci.yml`, `test/differential/fuzz.ts`

**Interfaces:**
- Consumes: Tasks 18 (package builds), Task 2 (harness conventions).
- Produces: green CI on `NodalStudio/decimal-rs` with jobs: `test-node` (npm build + official suite + differential fuzzer), `test-deno`, `test-bun`, `browser-chromium`, `browser-firefox` (playwright, loads the inlined wasm in a real page — this is the SpiderMonkey coverage). Fuzzer: `test/differential/fuzz.ts` — deterministic seed (fixed constant), 10,000 iterations: random values (1–1000 digits, exponents −500..500, incl. ±0, Inf, NaN), random configs (precision 5–60, all 8 rounding modes, minE/maxE sampled around ±{5, 100}), random op (add/sub/mul/div/rem/pow/sqrt/exp/ln/trig…) → assert `wasmResult.toString() === jsResult.toString()` for both backends on the same call. Weighted extra sampling of ties (values ending in exactly 5000…) and minE/maxE boundaries (Review Focus #1, #2, #5).

- [ ] **Step 1: Write the fuzzer and make it pass locally**

Run: `deno task build && deno run -A test/differential/fuzz.ts`
Expected: 10,000 iterations, 0 mismatches (any mismatch = a real bug: fix the Rust core, not the fuzzer).
- [ ] **Step 2: Write `ci.yml`** (copy job shapes from `/home/bemayer/Projects/ubique-active/.github/workflows/`; adapt: add the `test-differential` step in `test-node`, add the `browser-firefox` job; the publish workflow stays out of this task — Task 20).
- [ ] **Step 3: Push and watch CI green**

Run: `git add -A && git commit -m "ci: 5-runtime matrix and differential fuzzer" && git push`
Expected: all jobs green on the PR/main run. (If a browser job needs playwright setup, mirror ubique's `runtime-compat` job exactly.)
- [ ] **Step 4: Commit/push is the deliverable** — the merge commit is the check.

---

### Task 20: Benchmarks report, README, packaging, dry-run publish

**Files:**
- Create: `README.md` (real content), `.github/workflows/publish.yml`, `benchmarks/final-<date>.json`
- Modify: `scripts/bench.ts` (add the `decimalrs` variants: wasm-on, wasm-off/JS-fallback, crossover), `deno.json` (version 1.0.0, publish config), `npm/package.json` (engines `>= 18`, version)

**Interfaces:**
- Consumes: Tasks 2, 18.
- Produces: **publish-ready state** — `deno publish --dry-run` and `npm publish --dry-run` both succeed; README with the real speedup table; the `v1.0.0` tag is **not** pushed (that is @benoit's action, per the design decision).

- [ ] **Step 1: Extend the harness with the decimal-rs variants and run it**

Run: `deno run -A scripts/bench.ts` → `benchmarks/final-<date>.json` with `decimaljs`, `decimalrs-wasm`, `decimalrs-js-fallback` per workload (correctness gate first).
- [ ] **Step 2: Tune `CROSSOVER_DIGITS`** from the measured per-size crossover (record the measurement in `benchmarks/README.md`); if no clean crossover exists, set the fallback path to never win in `'auto'` and document why.
- [ ] **Step 3: Write the README** — what it is, install (JSR + npm), API = decimal.js (link), the speedup table from the final artifact (Node + browser numbers if measured), backend/`Decimal.backend` docs, benchmark methodology, license (MIT).
- [ ] **Step 4: Write `publish.yml`** (on tag `v*.*.*`: npm publish + `deno publish`; on PR: both `--dry-run` jobs). Do **not** push the tag.
- [ ] **Step 5: Dry-run both registries**

Run: `deno publish --dry-run` and `npm pack && npm publish --dry-run`
Expected: both succeed. (Registry-side registration, if required, is @benoit's step — report what the dry-run says is missing.)
- [ ] **Step 6: Commit and push**

```bash
git add -A && git commit -m "docs: README with measured benchmarks; publish pipeline dry-run verified"
git push
```

---

## Out of scope for this plan (v1.1, separate plan)

- SIMD build (`simd128`, 2×16-bit limb decomposition, runtime dispatch) — design phase 7.
- Bulk API (resident WASM decimal buffers, zero-copy, `matrix_memory`-style).
- Karatsuba threshold tuning / Toom-Cook.
