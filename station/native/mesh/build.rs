fn main() {
    // Node's symbols come from the process that loads the addon (-undefined dynamic_lookup on macOS).
    napi_build::setup();
    // aws-lc-sys's jitterentropy marks 9 `jent_*` functions `__declspec(dllexport)` on Windows.
    // With MinGW/gnullvm (`lld`), any explicit `dllexport` disables auto-export and drops
    // `napi_register_module_v1` from `mesh.node` (`ERR_DLOPEN_FAILED: Module did not self-register`).
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
        && std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("gnu")
    {
        println!("cargo:rustc-cdylib-link-arg=-Wl,--export-all-symbols");
    }
}
