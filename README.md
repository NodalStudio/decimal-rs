# decimal-rs

A high-performance Rust/WebAssembly port of
[decimal.js](https://github.com/MikeMcl/decimal.js) v10.6.0 — bit-for-bit
identical semantics, dramatically faster.

Built on the ubique-active model: a stateless Rust core (`rs_lib`, crate
`decimal-rs`) compiled to inline WebAssembly (no fetch), a thin TypeScript
`Decimal` wrapper with a JS fallback backend, published to JSR
(`@nodalstudio/decimal-rs`) and npm (`decimal-rs`).

## Status

Phase 0 (scaffold): the workspace builds and the wasm pipeline is green. The
full `Decimal` API, the benchmark harness and the CI matrix follow.

## Development

```sh
deno task build        # cargo -> wasm -> rs_lib/pkg (base64-inlined)
deno test -A test/wrapper.test.ts
```

## License

MIT
