use wasm_bindgen::prelude::*;

/// Returns the version of the decimal-rs core crate, as compiled into the
/// wasm build. Used as an end-to-end smoke check of the build pipeline.
#[wasm_bindgen]
pub fn wasm_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}
