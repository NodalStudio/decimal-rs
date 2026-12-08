// decimal-rs public entry point.
//
// Placeholder: the full `Decimal` class (complete decimal.js v10.6.0 surface)
// lands in Task 18. Until then the package re-exports the raw wasm build
// version as a smoke check that the build pipeline is wired.
export { wasm_version } from './rs_lib/pkg/decimal_rs.js';
