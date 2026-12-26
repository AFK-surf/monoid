// Fixed behavior of the web worker. No native sockets, Apple performance counters,
// E2E environment or secure-store self-test. The device mode is supplied separately.
import { collate } from "../../../client/collate.ts";
import type { PionMemory } from "./pion-host.ts";

const decode = new TextDecoder("utf-8", { fatal: true });
const logDecode = new TextDecoder("utf-8");
const encode = new TextEncoder();

export function pionCapabilities(mem: PionMemory) {
  return {
    pion_core_log_open: (_ptr: bigint, _len: bigint) => 0,
    pion_core_log_close() {},
    pion_core_log_warn(ptr: bigint, len: bigint) {
      if (!ptr || len <= 0n) return;
      try {
        console.warn("[pion-core] " + logDecode.decode(mem.view(ptr, len)));
      } catch {
        // Diagnostic warning logs must never trap a live core.
      }
    },
    pion_core_thread_cpu_us: () => -1n,
    pion_core_open_sample: () => 0n,
    pion_core_thread_csw: () => -1n,
    pion_core_thread_faults: () => -1n,
    pion_core_thread_sched_wait_us: () => -1n,
    pion_core_thread_nice: () => 1000,
    pion_core_process_cpu_us: () => -1n,
    pion_core_asleep_us: () => -1n,
    pion_core_turn_begin() {},
    pion_core_turn_end() {},
    pion_core_turn_seen: (_out: bigint, _cap: bigint) => 0n,
    pion_core_dscp_supported: () => 0,
    // Non-Apple and non-E2E branches of core_runtime_bridge.c.
    pion_core_perf_on: () => 0,
    pion_core_perf_note(_ptr: bigint, _len: bigint) {},
    pion_core_e2e_handover_auto: () => 0,
    pion_core_e2e_handover_by_tests: () => 0,
    pion_core_e2e_trace_requests: () => 0,
    pion_core_e2e_use_mesh: () => 0,
    pion_core_e2e_hub_timeout_ms: (_which: number) => 0,
    pion_core_e2e_trace_export_ms: () => 0,
    pion_core_e2e_emit_trace_line(_ptr: bigint, _len: bigint) {},
    pion_core_secure_test_asked: () => 0,
    // The web host cannot create native TCP listeners (core_app_calls.h).
    pion_core_listen_can: () => 0,
    pion_core_listen_close_all() {},

    // browse_collation.pion expects a rank per input, including equal ranks for ties.
    pion_core_collate_names(ptr: bigint, len: bigint, out: bigint) {
      if (!ptr || !len) return mem.answer(undefined, out);
      const bytes = mem.view(ptr, len);
      let ask;
      try { ask = JSON.parse(decode.decode(bytes)) } catch { return mem.answer(undefined, out) }
      const names: unknown = ask?.names;
      if (!Array.isArray(names) || !names.every(name => typeof name === "string")) {
        return mem.answer(undefined, out);
      }
      return mem.answer(encode.encode(JSON.stringify({ value: collate(names) })), out);
    },
    // The collation answer shares the allocator and release contract of core_secure.h.
    pion_core_secure_free(ptr: bigint, len: bigint) {
      if (!ptr) return;
      try {
        if (len > 0n) mem.view(ptr, len).fill(0);
      } catch {
        // Always release the allocation even if wiping fails on an invalid length.
      } finally {
        mem.free(ptr);
      }
    },
  };
}
