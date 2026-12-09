import assert from "node:assert/strict";
import test from "node:test";
import { findViolations } from "../scripts/pq-tls-guard.ts";

test("pq-tls guard rejects bare ring::default_provider and Endpoint::builder(Minimal)", () => {
  const bad = [
    "fn init() {",
    "  let p = rustls::crypto::ring::default_provider();",
    "  let b = Endpoint::builder(Minimal);",
    "  let c = IrohEndpoint::builder(iroh::endpoint::presets::Minimal);",
    "}",
  ].join("\n");
  const hits = findViolations("client/shell/src/example.rs", bad);
  assert.equal(hits.length, 3);
  assert.match(hits[0]!, /pq_tls::provider/);
  assert.match(hits[1]!, /pq_endpoint_builder/);
  assert.match(hits[2]!, /pq_endpoint_builder/);
});

test("pq-tls guard allows libs/pq-tls, #[cfg(test)] modules, test files, and pq-exempt lines", () => {
  const exempted = [
    "fn local_tv() {",
    "  // pq-exempt: local LAN embedded BoringSSL",
    "  #[allow(deprecated)]",
    "  let p = rustls::crypto::ring::default_provider();",
    "}",
    "#[cfg(test)]",
    "mod tests {",
    "  fn legacy() { let _ = Endpoint::builder(Minimal); }",
    "}",
  ].join("\n");
  assert.deepEqual(findViolations("client/shell/src/android_tv_tls.rs", exempted), []);
  assert.deepEqual(
    findViolations("libs/pq-tls/src/lib.rs", "let p = rustls::crypto::ring::default_provider();"),
    [],
  );
  assert.deepEqual(
    findViolations("client/shell/tests/interop.rs", "let b = Endpoint::builder(Minimal);"),
    [],
  );
});
