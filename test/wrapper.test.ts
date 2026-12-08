import { assertEquals } from 'jsr:@std/assert';
import { wasm_version } from '../rs_lib/pkg/decimal_rs.js';
Deno.test('wasm builds and loads', () => {
  assertEquals(wasm_version(), '0.1.0');
});
