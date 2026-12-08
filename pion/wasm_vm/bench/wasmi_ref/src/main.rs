//! Same-machine `wasmi` 1.x reference runner for `pion/wasm_vm/bench`.
//! Usage: wasm_vm_wasmi_ref <bench.wasm> [fuel|nofuel] [samples] [eager|lazy-translation]
//!        wasm_vm_wasmi_ref e2e <tests/e2e/plugin.wasm>   (prints the parity transcript)
//! Prints `name<TAB>median_ms<TAB>min_ms<TAB>checksum` per workload; the workloads,
//! inner repeat counts and checksums match `bench/runner` (pion/wasm_vm).

use std::time::Instant;
use wasmi::{Caller, CompilationMode, Config, Engine, Error, Extern, Instance, Linker, Module, Store, TrapCode, TypedFunc};

const FUEL: u64 = u64::MAX / 4;

fn fnv(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in bytes {
        h ^= b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    h
}

/// `eager` (the default here, and what `pion/wasm_vm` does: every body translated
/// at compile time) or `lazy-translation` (wasmi 1.x's own default: bodies validated
/// at compile time, translated on first call). `lazy` (validation deferred too) is
/// not offered: it is not deterministic across engines.
fn compilation_mode(arg: Option<&String>) -> CompilationMode {
    match arg.map(String::as_str) {
        None | Some("eager") => CompilationMode::Eager,
        Some("lazy-translation") => CompilationMode::LazyTranslation,
        Some(m) => panic!("unknown compilation mode {m} (eager|lazy-translation)"),
    }
}

struct Host {
    engine: Engine,
    fuel: bool,
}

impl Host {
    fn new(fuel: bool, mode: CompilationMode) -> Self {
        let mut config = Config::default();
        config.consume_fuel(fuel);
        config.compilation_mode(mode);
        Host { engine: Engine::new(&config), fuel }
    }

    fn instantiate(&self, bytes: &[u8]) -> (Store<()>, Instance) {
        let module = Module::new(&self.engine, bytes).expect("compile");
        let mut store = Store::new(&self.engine, ());
        if self.fuel {
            store.set_fuel(FUEL).expect("fuel");
        }
        let linker = Linker::<()>::new(&self.engine);
        let inst = linker
            .instantiate_and_start(&mut store, &module)
            .expect("instantiate");
        (store, inst)
    }
}

fn read_buf(store: &Store<()>, inst: &Instance, ptr: i64) -> Vec<u8> {
    let mem = inst.get_memory(store, "memory").expect("memory");
    let data = mem.data(store);
    let p = ptr as u32 as usize;
    let n = i32::from_le_bytes([data[p], data[p + 1], data[p + 2], data[p + 3]]) as usize;
    data[p + 4..p + 4 + n].to_vec()
}

fn time<F: FnMut() -> u64>(samples: usize, inner: usize, mut f: F) -> (f64, f64, u64) {
    let mut sum = f();
    let mut times = Vec::new();
    for _ in 0..samples {
        let t = Instant::now();
        for _ in 0..inner {
            sum = f();
        }
        times.push(t.elapsed().as_secs_f64() * 1000.0 / inner as f64);
    }
    times.sort_by(|a, b| a.partial_cmp(b).unwrap());
    (times[times.len() / 2], times[0], sum)
}

/// The `tests/e2e` transcript: the same calls `wasm_vm`'s `e2e_test.pion` makes.
fn e2e(path: &str) {
    struct St {
        logs: Vec<String>,
    }
    let mut config = Config::default();
    config.consume_fuel(true);
    config.compilation_mode(CompilationMode::Eager);
    let engine = Engine::new(&config);
    let module = Module::new(&engine, std::fs::read(path).unwrap()).unwrap();
    let mut store = Store::new(&engine, St { logs: Vec::new() });
    let mut linker = Linker::<St>::new(&engine);
    fn mem(c: &mut Caller<'_, St>) -> wasmi::Memory {
        match c.get_export("memory") {
            Some(Extern::Memory(m)) => m,
            _ => panic!("memory"),
        }
    }
    linker
        .func_wrap("host", "log", |mut c: Caller<'_, St>, p: i64, n: i32| {
            let m = mem(&mut c);
            let mut b = vec![0u8; n as usize];
            m.read(&c, p as u32 as usize, &mut b).unwrap();
            c.data_mut().logs.push(String::from_utf8(b).unwrap());
        })
        .unwrap();
    linker
        .func_wrap("host", "kv_get", |mut c: Caller<'_, St>, kp: i64, kn: i32, lp: i64| -> Result<i64, Error> {
            let m = mem(&mut c);
            let mut k = vec![0u8; kn as usize];
            m.read(&c, kp as u32 as usize, &mut k).unwrap();
            let v: &[u8] = if k == b"mode" { b"fast" } else { b"" };
            if v.is_empty() {
                m.write(&mut c, lp as u32 as usize, &0i32.to_le_bytes()).unwrap();
                return Ok(0);
            }
            let alloc = c.get_export("pion_plugin_alloc").unwrap().into_func().unwrap().typed::<i32, i32>(&c).unwrap();
            let vp = alloc.call(&mut c, v.len() as i32)?;
            m.write(&mut c, vp as u32 as usize, v).unwrap();
            m.write(&mut c, lp as u32 as usize, &(v.len() as i32).to_le_bytes()).unwrap();
            Ok(vp as u32 as i64)
        })
        .unwrap();
    linker.func_wrap("host", "add64", |a: i64, b: i64| -> i64 { a.wrapping_add(b) }).unwrap();
    store.set_fuel(50_000_000).unwrap();
    let inst = linker.instantiate_and_start(&mut store, &module).unwrap();
    let m = inst.get_memory(&store, "memory").unwrap();
    let alloc: TypedFunc<i32, i32> = inst.get_typed_func(&store, "pion_plugin_alloc").unwrap();
    let free: TypedFunc<i32, ()> = inst.get_typed_func(&store, "pion_plugin_free").unwrap();
    let handle: TypedFunc<(i64, i32), i64> = inst.get_typed_func(&store, "handle").unwrap();
    let i32f = |s: &Store<St>, n: &str| inst.get_typed_func::<i32, i32>(s, n).unwrap();
    let kind = |e: &Error| match e.as_trap_code() {
        Some(TrapCode::OutOfFuel) => "out of fuel".to_string(),
        Some(TrapCode::StackOverflow) => "stack exhausted".to_string(),
        Some(_) => "trap".to_string(),
        None => "host error".to_string(),
    };
    let mut out = Vec::new();
    store.set_fuel(50_000_000).unwrap();
    out.push(format!("alloc(0) = {}", alloc.call(&mut store, 0).unwrap()));
    free.call(&mut store, 0).unwrap();
    let mut long = String::from("count:");
    for i in 0..300 {
        long.push_str(&format!("w{},", i % 37));
    }
    for req in ["count:a,b,a,c,b,a", "echo:x", long.as_str()] {
        store.set_fuel(50_000_000).unwrap();
        let p = alloc.call(&mut store, req.len() as i32).unwrap();
        m.write(&mut store, p as u32 as usize, req.as_bytes()).unwrap();
        let o = handle.call(&mut store, (p as u32 as i64, req.len() as i32)).unwrap();
        let d = m.data(&store);
        let q = o as u32 as usize;
        let n = i32::from_le_bytes([d[q], d[q + 1], d[q + 2], d[q + 3]]) as usize;
        let r = String::from_utf8(d[q + 4..q + 4 + n].to_vec()).unwrap();
        free.call(&mut store, o as i32).unwrap();
        out.push(format!("handle -> {r}"));
    }
    for l in &store.data().logs {
        out.push(format!("log: {l}"));
    }
    store.set_fuel(50_000_000).unwrap();
    let av: TypedFunc<(i64, i64), i64> = inst.get_typed_func(&store, "add_via_host").unwrap();
    out.push(format!("add_via_host(40, 2) = {}", av.call(&mut store, (40, 2)).unwrap()));
    for i in [1, 5, 2] {
        store.set_fuel(50_000_000).unwrap();
        let f = i32f(&store, "trigger_oob");
        out.push(match f.call(&mut store, i) {
            Ok(v) => format!("trigger_oob({i}) = {v}"),
            Err(e) => format!("trigger_oob({i}) -> {}", kind(&e)),
        });
    }
    store.set_fuel(50_000_000).unwrap();
    let tp: TypedFunc<(), i32> = inst.get_typed_func(&store, "trigger_panic").unwrap();
    out.push(match tp.call(&mut store, ()) {
        Ok(v) => format!("trigger_panic = {v}"),
        Err(e) => format!("trigger_panic -> {}", kind(&e)),
    });
    for (n, fuel) in [(1000, 50_000_000u64), (-1, 1_000_000)] {
        store.set_fuel(fuel).unwrap();
        let f = i32f(&store, "spin");
        out.push(match f.call(&mut store, n) {
            Ok(v) => format!("spin({n}) = {v}"),
            Err(e) => format!("spin({n}) -> {}", kind(&e)),
        });
    }
    for n in [100, 100_000_000] {
        store.set_fuel(2_000_000_000).unwrap();
        let f = i32f(&store, "recurse");
        out.push(match f.call(&mut store, n) {
            Ok(v) => format!("recurse({n}) = {v}"),
            Err(e) => format!("recurse({n}) -> {}", kind(&e)),
        });
    }
    store.set_fuel(50_000_000).unwrap();
    let mix: TypedFunc<i64, i64> = inst.get_typed_func(&store, "mix").unwrap();
    out.push(format!("mix(12345) = {}", mix.call(&mut store, 12345).unwrap()));
    // The instance stays usable after the traps above.
    store.set_fuel(50_000_000).unwrap();
    let req = "after:trap,trap";
    let p = alloc.call(&mut store, req.len() as i32).unwrap();
    m.write(&mut store, p as u32 as usize, req.as_bytes()).unwrap();
    let o = handle.call(&mut store, (p as u32 as i64, req.len() as i32)).unwrap();
    let d = m.data(&store);
    let q = o as u32 as usize;
    let n = i32::from_le_bytes([d[q], d[q + 1], d[q + 2], d[q + 3]]) as usize;
    out.push(format!("handle -> {}", String::from_utf8(d[q + 4..q + 4 + n].to_vec()).unwrap()));
    for l in out {
        println!("{l}");
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args[1] == "e2e" {
        e2e(&args[2]);
        return;
    }
    let bytes = std::fs::read(&args[1]).expect("read wasm");
    let fuel = args.get(2).map(|s| s == "fuel").unwrap_or(true);
    let samples: usize = args.get(3).map(|s| s.parse().unwrap()).unwrap_or(7);
    let host = Host::new(fuel, compilation_mode(args.get(4)));
    let (mut store, inst) = host.instantiate(&bytes);
    let alloc: TypedFunc<i32, i32> = inst.get_typed_func(&store, "pion_plugin_alloc").unwrap();
    let free: TypedFunc<i32, ()> = inst.get_typed_func(&store, "pion_plugin_free").unwrap();
    let mem = inst.get_memory(&store, "memory").unwrap();
    let report = |name: &str, r: (f64, f64, u64)| {
        println!("{name}\t{:.4}\t{:.4}\t{:016x}", r.0, r.1, r.2);
    };

    let fib: TypedFunc<i32, i32> = inst.get_typed_func(&store, "bench_fib").unwrap();
    report("fib_rec", time(samples, 1, || fnv(fib.call(&mut store, 30).unwrap().to_string().as_bytes())));

    let sieve: TypedFunc<i32, i32> = inst.get_typed_func(&store, "bench_sieve").unwrap();
    report("sieve_100k", time(samples, 2, || fnv(sieve.call(&mut store, 100_000).unwrap().to_string().as_bytes())));

    let prep: TypedFunc<i32, i64> = inst.get_typed_func(&store, "sha256_prepare").unwrap();
    let sha: TypedFunc<(i64, i32), i64> = inst.get_typed_func(&store, "bench_sha256").unwrap();
    let data = prep.call(&mut store, 65536).unwrap();
    report("sha256_64kb", time(samples, 2, || {
        let out = sha.call(&mut store, (data, 65536)).unwrap();
        let b = read_buf(&store, &inst, out);
        free.call(&mut store, out as i32).unwrap();
        fnv(&b)
    }));

    for (name, gen, run, n, inner) in [
        ("json_filter_1k", "json_input", "json_filter", 1000, 20usize),
        ("sched_score_100", "sched_input", "sched_score", 100, 200usize),
    ] {
        let g: TypedFunc<i32, i64> = inst.get_typed_func(&store, gen).unwrap();
        let f: TypedFunc<(i64, i32), i64> = inst.get_typed_func(&store, run).unwrap();
        let p = g.call(&mut store, n).unwrap();
        let input = read_buf(&store, &inst, p);
        free.call(&mut store, p as i32).unwrap();
        report(name, time(samples, inner, || {
            let ip = alloc.call(&mut store, input.len() as i32).unwrap();
            mem.write(&mut store, ip as u32 as usize, &input).unwrap();
            let out = f.call(&mut store, ((ip as u32) as i64, input.len() as i32)).unwrap();
            let b = read_buf(&store, &inst, out);
            free.call(&mut store, out as i32).unwrap();
            fnv(&b)
        }));
    }

    report("cold_instantiate", time(samples, 50, || {
        let (mut s, i) = host.instantiate(&bytes);
        let ping: TypedFunc<(), i32> = i.get_typed_func(&s, "ping").unwrap();
        fnv(ping.call(&mut s, ()).unwrap().to_string().as_bytes())
    }));

    // The module compiled once and kept: instantiate + first call.
    let module = Module::new(&host.engine, &bytes[..]).expect("compile");
    report("warm_instantiate", time(samples, 50, || {
        let mut s = Store::new(&host.engine, ());
        if host.fuel {
            s.set_fuel(FUEL).unwrap();
        }
        let linker = Linker::<()>::new(&host.engine);
        let i = linker.instantiate_and_start(&mut s, &module).unwrap();
        let ping: TypedFunc<(), i32> = i.get_typed_func(&s, "ping").unwrap();
        fnv(ping.call(&mut s, ()).unwrap().to_string().as_bytes())
    }));
}
