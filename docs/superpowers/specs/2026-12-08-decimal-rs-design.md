# decimal-rs — decimal.js en Rust/WebAssembly

Date : 2026-12-08
Statut : en attente de validation
Décideur : Benoît (@benoit)

## Intent / pourquoi

decimal.js v10.6.0 est la référence des décimaux à précision arbitraire en JavaScript,
mais c'est le plus lent des trois grands (big.js, bignumber.js, decimal.js) :
~1,3–2,6 M ops/s en arithmétique, ~273 K ops/s en `toFixed`, et des écarts jusqu'à
~2800× sur `atan` à 1000 chiffres face à une implémentation BigInt « scaled integer ».
Les causes identifiées dans le code (voir Analyse) sont structurelles : allocation à
chaque opération, multiplication/division O(n·m) naïves, représentation non
vectorisable, transcendantales par séries à précision gonflée.

Objectif : un fork **decimal-rs** — cœur Rust compilé en WebAssembly, API JS 1:1 avec
decimal.js — construit **selon le modèle de ubique-active** (le port Rust/WASM de
Ubique, qui a déjà validé cette stack et ce pipeline chez nous), pour obtenir une
accélération maximale mesurable.

## Objectifs

1. **Compatibilité API drop-in** : `import { Decimal } from "decimal-rs"` remplace
   `import Decimal from "decimal.js"` sans changer le code appelant. Couverture des
   ~60 méthodes prototype + méthodes statiques + `config` de decimal.js v10.6.0,
   y compris `toBinary`/`toOctal`/`toHexadecimal`, les 8 modes d'arrondi, les 5 modes
   modulo, `minE`/`maxE`/`toExpNeg`/`toExpPos`.
   Périmètre = **100 % de la surface v10.6.0** : statiques `atan2`, `hypot`, `log2`,
   `log10`, `sum`, `clamp`, `sign`, `random`, `clone`, `isDecimal`, prototype
   `toFraction`, `toNearest`, `isPos`, entrée constructeur `bigint`.
2. **Sémantique identique, bit pour bit** : pour la même entrée et le même `config`,
   decimal-rs produit exactement la même sortie que decimal.js (même arrondi, même
   string, mêmes exceptions `[DecimalError]`).
3. **Accélération mesurable** : gains documentés par benchmarks (harnais type Ubique)
   sur les workloads de référence, en Node et en navigateur. Cibles indicatives :
   ≥10× arithmétique 20 chiffres, ≥5× arithmétique 1000 chiffres (Karatsuba),
   ≥10× transcendantales 1000 chiffres.
4. **Double publication** : JSR (`@nodalstudio/decimal-rs`) + npm (`decimal-rs`,
   ESM + CJS via dnt), CI publish + runtime-compat, comme Ubique. Le publish public
   est déclenché par un tag `v*` poussé par @benoit après review (voir Décisions).
5. **Deux builds WASM** : scalaire (défaut, compatibilité max) + `simd128` (optionnel,
   détection runtime, fallback automatique), comme `pkg`/`pkg_simd` dans ubique-active.
   **v1 = build scalaire uniquement** ; le build SIMD + le dispatch runtime arrivent
   en v1.1 (phase 7).

## Non-objectifs

- Pas de threading WASM / WASM-GC en v1.
- Pas de cibles natives mobiles (iOS/Android).
- Pas de fonctionnalité au-delà de l'API decimal.js v10.6.0 (pas de features
  « bonus » qui alourdissent la surface).
- Pas de positionnement de bibliothèque bigint générale : c'est un port de
  decimal.js, pas un GMP.

## Anti-goals (échec même si techniquement « ça marche »)

- Être plus lent que decimal.js sur les workloads de référence (au moins un).
- La moindre divergence de sémantique (arrondi, string produit, exception levée)
  non documentée.
- Une API qui force les utilisateurs à modifier leur code (naming, signatures,
  comportement `this`/constructeurs).

## Contraintes

- **Modèle ubique-active à reproduire** :
  - workspace Cargo, crate en `cdylib` (nommé `decimal-rs`, lib target `decimal_rs` —
    `rs_lib` chez Ubique), `wasm-bindgen = 0.2.108` (pinned).
  - Build WASM : `@deno/wasmbuild --inline --skip-opt` (WASM inliné en base64 dans le
    JS, aucun fetch), variante SIMD via `RUSTFLAGS="-C target-feature=+simd128"`.
  - Profil release : `opt-level = 3`, `lto = true`, `codegen-units = 1`.
  - Wrapper TypeScript avec **fallback JS** et **heuristique de crossover**
    (wasm seulement quand il gagne, override explicite disponible).
  - Pattern **zéro-copie** pour le bulk (buffers WASM réutilisés + exposition de la
    mémoire, comme `MatrixBuffer`/`matrix_memory()` dans Ubique).
  - Benchmark : gate de justesse préalable, 9 batches à ordre rotatif, médianes,
    échantillons bruts conservés, artefacts JSON horodatés.
- **Rust sans `unsafe`** (wasm-bindgen + slices/Vec).
- **Runtimes** : npm engines Node ≥ 18, tests CI sur Node 24 (dernier), Deno, Bun,
  Chromium headless + **Firefox (SpiderMonkey)** — matrice Ubique + SpiderMonkey en
  couverture complète (job vitest + smoke navigateur) ; la CI runtime-compat le
  vérifie. Dev loop quotidien sur Node uniquement.
- **Toolchain pinnée** (vérifiée disponible chez Ubique) : wasm-bindgen 0.2.108,
  @deno/wasmbuild 0.23.0, dnt 0.41.3, Deno 2.x.
- **Pas de dépendance Rust** sur le chemin critique (pas de `bigdecimal`/`num-bigint`
  dans le cœur) — voir Approches. `libm` autorisé pour les fonctions spéciales
  si utile (c'est le cas dans Ubique).

## Approches (examinées)

### A — Cœur Rust écrit à la main, limbs u32 base 1e9 ✅ choisie

Port fidèle des algorithmes en Rust. Représentation `Decimal { sign, exp, limbs:
Vec<u32> }` en base 1e9 (produit d'un limb ≤ (1e9−1)² ≈ 1e18 < 2^63, exact en u64 ;
la boucle schoolbook accumule en u64 sans perte). Schoolbook + Karatsuba au-delà du
seuil mesuré ; division Algorithme D de Knuth ; `finalise` (arrondi) dédié ;
transcendantales en Rust (mêmes séries que decimal.js, mais sur le cœur rapide).
- *Pour* : contrôle total des sémantiques decimal.js, perf maximale, aucun code tiers
  à brider ou à forer, SIMD possible ensuite (décomposition 2×16 bits en `i32x4`).
- *Contre* : ~3–5 kloc de Rust à écrire et prouver exacts — absorbé par le plan par
  phases et le fuzzing différentiel.

### B — Façade wasm-bindgen sur le crate `bigdecimal` — écartée

`bigdecimal` (BigInt + scale) n'est pas optimisé perf, son modèle ne mappe pas les
sémantiques decimal.js (8 modes d'arrondi, minE/maxE, formatage exact), et on serait
limité par son implémentation interne. Un spike de 1 jour reste possible pour
valider/rejeter les ordres de grandeur avant de tout écrire.

### C — Cœur Rust pour les hot paths, transcendantales en TS — écartée

Réduit le scope initial mais ne corrige pas l'écart 10–2800× sur exp/log/atan/sqrt —
précisément le « beaucoup plus rapide » recherché.

**Décision** : A. Phases 0→6 en v1, SIMD (phase 7) et optimisations de bulk (phase 8b)
en v1.1.

## Architecture

### Représentation (Rust)

```rust
struct Decimal {
    sign: i8,        // 1, -1, 0 (0 => NaN ou spécial)
    exp: i64,        // exposant décimal de la MSB (base 10) — i64 car EXP_LIMIT = 9e15
    limbs: Vec<u32>, // base 1e9, little-endian, MSB non nul sauf zéro
}
// Spéciaux encodés : NaN, +Infinity, -Infinity, +0, -0
// (même tableau de cas que decimal.js : x.d manquant / x.s manquant)
```

- Base 1e9 au lieu de 1e7 : ~28 % de limbs en moins, produits exacts en u64,
  l'arrondi par chunks de 9 chiffres est trivial. Les sémantiques (précision en
  chiffres significatifs décimaux) sont inchangées.
- Les limites `EXP_LIMIT` (9e15), `MAX_DIGITS` (1e9), les plages de `config` sont
  copiées telles quelles.

### Cœur (Rust, crate `rs_lib`)

| Brique | Algorithme | Note |
|---|---|---|
| parse | string/number/bigint/Decimal, y compris préfixes `0x`/`0b`/`0o` et exposants | miroir du constructeur decimal.js |
| format | `toString`, `toFixed`, `toExponential`, `toPrecision`, `toSD`, `toDP`, `toBinary`, `toOctal`, `toHexadecimal` | `toExpNeg`/`toExpPos`/`minE`/`maxE` respectés à la lettre |
| cmp / add / sub | O(n) sur les limbs | borrow/carry en i64 |
| mul | schoolbook → **Karatsuba** au-delà d'un seuil (à mesurer, ~32–64 limbs) | accumu u64 exact |
| div / divToInt | **Algorithme D de Knuth** (diviseur multi-limbs) + chemin diviseur simple | commencer par le diviseur 1 limb, qui couvre l'immense majorité des cas |
| mod | 5 modes modulo | `r = a − b·q` avec le mode de q |
| finalise (arrondi) | les 8 modes d'arrondi, en un seul passe | c'est LE passe chaud : zéro allocation |
| sqrt / cbrt | Newton sur le cœur rapide | même méthode que decimal.js |
| pow | puissance entière + cas généraux (via exp/ln comme decimal.js) | idem sémantiques |
| transcendantales | exp, ln, log, sin, cos, tan, asin, acos, atan, sinh, cosh, tanh, asinh, acosh, atanh | mêmes séries que decimal.js (réduction < π/2, etc.), sur le cœur rapide |

### Frontière WASM

- Fonctions pures et stateless : la **config** (precision, rounding, modulo, minE,
  maxE, toExpNeg, toExpPos, crypto) vit dans le wrapper TS et est passée en
  arguments des appels WASM. Pas d'état global dans le module WASM → testable,
  thread-safe plus tard.
- Transfert par typed arrays (`Float64Array`/`UInt32Array`) + entiers ; les strings
  d'entrée/sortie passent en `JsValue`/`String` (parse et format restent des hot
  paths UI, à optimiser si le profil le montre).
- **API bulk** (v1.1, pattern `MatrixBuffer` d'Ubique) : buffers décimaux réutilisés
  côté WASM, exposition de la mémoire pour écriture zéro-copie, pour les workloads en
  vrac (N décimaux, opérations en lot).

### Wrapper TypeScript (API publique)

- `Decimal` classe, prototype complet, `Decimal.config`, méthodes statiques
  (`Decimal.add`, `.sub`, `.mul`, …, `Decimal.isDecimalInstance`), constructeurs,
  `toStringTag` `[object Decimal]`, messages d'erreur `[DecimalError]` identiques.
- Fallback JS = **decimal.js vendoré lui-même (MIT)** pour add/sub/mul/div/round :
  bit-for-bit garanti par construction. Crossover heuristique mesuré + override
  `backend` (pattern Ubique : paramètre optionnel par appel, défaut `auto`).
- Choix du build SIMD au chargement (detection `simd128`), fallback scalaire
  automatique, jamais d'échec.

### Tests

1. **Port de la suite officielle** de decimal.js (`vendor/decimal.js/test/` :
   harness maison `T` — setup.js + test.js + 60 modules) contre l'API TS —
   référence de compatibilité : on repointe le `require('../decimal')` vers
   decimal-rs et on exécute sous Node.
2. **Fuzzing différentiel** : entrées aléatoires (valeurs, exposants, précisions,
   modes) → sortie Rust == sortie decimal.js (Node), sur les 4 ops + arrondi + format.
3. **Property tests Rust** : invariants (commutativité, associativité à la
   précision près, x·(1/x) ≈ 1, idempotence du round), les 8 modes d'arrondi.
4. **Benchmarks** (harnais Ubique) : workloads 20 / 100 / 1000 chiffres, `toFixed`,
   sqrt/exp/log/atan, bulk 10⁵ ops ; baseline decimal.js dans le même processus.

## Phases (mode opératoire)

| # | Phase | Contenu | Livrable |
|---|---|---|---|
| 0 | Scaffold | `git init`, workspace Cargo, `rs_lib`, démo wasmbuild end-to-end, tâches Deno, CI skeleton, rename du dossier `decimalrs` → `decimal-rs` | build vert en 10 min |
| 1 | Baseline | harnais benchmarks (gate justesse, 9 batches, médianes, JSON), workloads de référence, decimal.js baseline | premier artefact JSON comparatif |
| 2 | Type + I/O | `Decimal`, parse, format complet (y compris bases 2/8/16) | round-trip string↔Decimal exact |
| 3 | add/sub/cmp + finalise | O(n), 8 modes d'arrondi, `config` | suite partielle verte |
| 4 | mul + pow | schoolbook → Karatsuba, seuil mesuré | gain documenté sur 1000 chiffres |
| 5 | div + mod + sqrt/cbrt/hypot | Knuth D (1 limb d'abord), 5 modes modulo | division exacte/arrondie conforme |
| 6 | Transcendantales | les 15 fonctions prototype (exp, ln, log, sin, cos, tan, asin, acos, atan, sinh, cosh, tanh, asinh, acosh, atanh) + statiques, séries sur le cœur rapide | écarts vs decimal.js = 0 (bit pour bit) |
| 7 | SIMD (v1.1) | build `simd128`, décomposition 2×16 bits, dispatch runtime | artefact SIMD mesuré |
| 8 | Pack & ship (v1) | API TS 1:1, JSR + npm (dnt), CI publish + runtime-compat (5 runtimes), README + benchmarks réels, fallback JS | publish-ready + dry-run vérifié ; tag `v*` poussé par @benoit |

La v1 livre les phases 0–6 + 8 ; la v1.1 ajoute 7 et l'API bulk.

## Risques & mitigations

| Risque | Mitigation |
|---|---|
| Transcendantales : justesse à haute précision (convergence, réduction d'argument) | Port terme à terme des séries de decimal.js + fuzzing différentiel à plusieurs précisions (20…1000) |
| Knuth D multi-limbs : le noyau le plus difficile | D'abord le chemin diviseur 1 limb (couvre la quasi-totalité des usages réels), multi-limbs ensuite avec tests dédiés. Le quotient correctement arrondi est unique : l'algorithme interne n'affecte pas la sortie si `finalise` et `r = a − b·q` sont portés fidèlement |
| SIMD `simd128` absent de certains moteurs | Build scalaire par défaut, SIMD optionnel avec détection + fallback (démarche Ubique : SIMD experimental, exclus des exports de base) |
| Divergences silencieuses de sémantique | Bit-for-bit imposé : fuzzing différentiel en CI sur échantillon large, suite officielle complète |
| Le fallback JS du wrapper réintroduit de la lenteur | Crossover mesuré et documenté, override `backend`, le fallback est un filet pas une voie rapide |

## Nom & packaging

- **Crate** : `decimal-rs` (kebab-case, convention Rust). Le lib target Rust : `decimal_rs`.
- **npm** : `decimal-rs` (dispo, vérifié le 2026-12-08).
- **JSR** : `@nodalstudio/decimal-rs` (miroir du scope Ubique).
- **Repo GitHub** : `NodalStudio/decimal-rs` (n'existe pas encore ; à créer en phase 0).
- **Dossier** : `decimal-rs` (rename de `decimalrs` au scaffold).
- `decimal.rs` écarté : invalide en nom de crate (point interdit), ressemble à un
  fichier source. `decimalrs` écarté : hors convention, moins lisible.

## Décisions tranchées (2026-12-08, avec @benoit)

1. **Pipeline de release** : l'implémentation crée le repo GitHub
   `NodalStudio/decimal-rs` et câble la CI, dry-run de publish validé en phase 0.
   @benoit gère l'enregistrement npm/JSR côté registry si nécessaire et **pousse le
   tag `v*` après review**. Critère de fin de phase 8 : « publish-ready + dry-run
   vérifié », tag poussé par @benoit — pas un publish effectué par l'implémentation.
2. **Matrice CI** : Ubique (Deno, Node, Bun, Chromium) **+ Firefox/SpiderMonkey** en
   couverture complète (job vitest + smoke navigateur). La matrice est la gate de
   publish, pas le dev loop (qui reste sur Node).
3. **Tests** : on reprend la suite de tests de decimal.js telle quelle, repointée
   vers decimal-rs (déjà acté dans la section Tests) — pas de réécriture des cas.

## Laisse au builder (décisions d'implémentation, pas des decisions de design)

- Seuils exacts Karatsuba / diviseur simple vs multi-limbs (mesure, pas a priori).
- Détail de la stratégie SIMD (décomposition 2×16 bits vs autres) — phase 7.
- Liste des méthodes exposées en bulk dans l'API v1.1.
- Organisation des modules Rust (un fichier par op vs regroupements).
