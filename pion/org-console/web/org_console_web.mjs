import { createPionRuntime } from "./pion_wasm_rt_web.mjs";
import { attachHostBridge } from "./pion_host_bridge.mjs";
import { autoSignIn, bridge } from "./org_bridge.mjs";
import { fonts } from "./fonts.mjs";

export async function boot(page=globalThis, bytes) {
  // The host may have failed before the module loaded. Its ready promise settles
  // only once, but a later device loss can still send a fatal event.
  const renderer=page.__mbhost;
  let failed=false;
  const fail=error=>{
    if(failed) return;
    failed=true;
    showBootError(page,error);
  };
  page.addEventListener?.("invar:fatal",ev=>fail(ev.detail?.error ?? Error(ev.detail?.reason ?? "WebGL host unavailable")),{once:true});
  if(!renderer || renderer?.backendKind?.()==="none") return fail(Error("WebGL host unavailable"));
  renderer?.ready?.then?.(state=>{
    if(state?.backend==="none") fail(Error(state?.fallbackReason ?? "WebGL host unavailable"));
  },fail);
  const rt=createPionRuntime({print:console.log,println:console.log,eprintln:console.error});
  const host=attachHostBridge(rt,{});
  const dispatch=bridge(page);
  rt.imports.pion_rt.org_send=(ptr,len)=>{
    const command=JSON.parse(rt.readUtf8(ptr,len));
    const reply=result=>{
      if(result) page.__mbhost.post("org",JSON.stringify({...result,id:command.id}));
    };
    dispatch(command).then(reply,()=>reply({status:0,data:{error:"network"}}));
  };
  const {instance}=bytes ? await WebAssembly.instantiate(bytes,rt.imports) :
    await WebAssembly.instantiateStreaming(page.fetch("/assets/org_console_web.wasm"),rt.imports);
  if(failed) return;
  if(typeof renderer.post!=="function") return fail(Error("WebGL host unavailable"));
  rt.bindExports(instance.exports);
  host.enter(instance.exports.main ?? instance.exports._start,0,0n);
  if(failed) return;
  if(host.dead()) throw host.dead();
  await Promise.all(Object.entries(fonts).map(async ([name,url])=>{
    const response=await page.fetch(url);
    if(!response.ok) throw Error(name);
    page.__mbhost.post("asset:"+name,"{}",new Uint8Array(await response.arrayBuffer()));
  }));
  return {host,instance,rt};
}
export function showBootError(page,error) {
  page.console?.error("Console failed to start",error);
  const doc=page.document;
  const text=page.navigator.language.startsWith("zh") ? "管理后台启动失败，请检查 WebGL 2 和 WebAssembly 支持，然后刷新。" : "Console failed to start. Check WebGL 2 and WebAssembly support, then reload.";
  if(doc.body.style) Object.assign(doc.body.style,{
    padding:"24px",boxSizing:"border-box",overflow:"auto",font:"16px/1.5 system-ui, sans-serif",
    color:doc.documentElement?.classList.contains("dark") ? "#f5f5f5" : "#202124",
  });
  doc.body.textContent=text;
  doc.body.setAttribute("role","alert");
}
// A signed-out visitor goes to sign in before anything of the console is fetched (org_bridge.mjs autoSignIn). A page
// the browser kept as it left for that sign-in, shown again by Back, starts then.
let booted=false;
async function launch() {
  if(booted) return;
  if(await autoSignIn()) return;
  booted=true;
  await boot();
}
if(typeof document!=="undefined") {
  globalThis.addEventListener?.("pageshow",event=>{
    if(event?.persisted && !booted) launch().catch(error=>showBootError(globalThis,error));
  });
  await launch().catch(error=>showBootError(globalThis,error));
}
