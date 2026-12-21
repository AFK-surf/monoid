// In-memory browser host using the same frame and queue protocol as test-stillfail-web.mjs.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
const bundle=resolve(process.argv[2] || "dist/cloud-org");
import { createHash } from "node:crypto";
const html=readFileSync(join(bundle,"index.html"),"utf8");
const assets=join(bundle,"assets");
const names=new Map();
for(const file of readdirSync(assets)){
  const path=join(assets,file);
  const hash=createHash("sha256").update(readFileSync(path)).digest("hex").slice(0,8);
  assert.ok(file.includes("-"+hash+"."),file);
  names.set(file.replace("-"+hash,""),file);
}
for(const key of ["host.js","org_console_web.mjs","theme.js"])assert.ok(html.includes("/assets/"+names.get(key)));
assert.ok(readFileSync(join(assets,names.get("host.js")),"utf8").includes(names.get("host_webgpu.js")));
assert.ok(readFileSync(join(assets,names.get("org_console_web.mjs")),"utf8").includes("/assets/"+names.get("org_console_web.wasm")));
const wasmBytes=readFileSync(join(assets,names.get("org_console_web.wasm")));
// ---- the browser host: host.js's queue (H.post/postTake/postNext/postJson/postBytes) and frames, drawing nothing ----
const OUTSIDE_POSTED = 11;
const unknownCalls = new Set();
const host = {
  runs: [],
  presents: 0,
  frameRequests: 0,
  stops: 0,
  faces: [],
  logs: [],
  frame: null,
  outside: null,
  clock: 1000,
};
const posted = [];
let postTaken = [];
let postCur = null;
let keyNext = 1;
const H = {
  env: () => "",
  now: () => host.clock,
  wallMs: () => 1_796_000_000_000 + host.clock,
  utcOffsetMin: () => 0,
  run(title, frame, pointer) { host.pointer=pointer;
    host.runs.push(title);
    host.frame = frame;
  },
  setOutside(f) {
    host.outside = f;
    return true;
  },
  requestFrame() {
    host.frameRequests++;
  },
  post(channel, json, bytes) {
    if (!channel) return;
    const first = posted.length === 0;
    const ch = String(channel);
    const js = String(json);
    const bs = bytes ? new Uint8Array(bytes) : new Uint8Array(0);
    const byteLen = Buffer.byteLength(ch, "utf8") + Buffer.byteLength(js, "utf8") + bs.length;
    posted.push([ch, js, bs, byteLen]);
    if (!first) return;
    if (host.outside) queueMicrotask(() => host.outside(OUTSIDE_POSTED, 0, 0));
    else H.requestFrame();
  },
  postTake() {
    if (posted.length > 0) postTaken = postTaken.concat(posted.splice(0));
    return postTaken.length;
  },
  postPeekBytes() {
    return postTaken.length === 0 ? -1 : postTaken[0][3];
  },
  postNext() {
    postCur = postTaken.shift() || null;
    return postCur ? postCur[0] : "";
  },
  postJson: () => (postCur ? postCur[1] : ""),
  postBytes: () => (postCur ? postCur[2] : new Uint8Array(0)),
  postDrop(channel) {
    const ch = String(channel || "");
    let w = 0;
    for (let i = 0; i < posted.length; i++) {
      if (posted[i][0] !== ch) posted[w++] = posted[i];
    }
    posted.length = w;
    postTaken = postTaken.filter((m) => m[0] !== ch);
  },
  fontMetrics(size, _weight, _style, out) {
    out[0] = size * 0.95;
    out[1] = size * 0.25;
    out[2] = Math.round(size * 1.42);
    out[3] = out[0];
    out[4] = out[1];
    out[5] = 0;
  },
  // one cluster a UTF-16 unit: [index, units, advance, glyph key]
  shape(text, size, _weight, _style, out) {
    const cap = out.length / 4;
    let k = 0;
    for (let i = 0; i < text.length && k < cap; i++, k++) {
      const cu = text.charCodeAt(i);
      out[k * 4] = i;
      out[k * 4 + 1] = 1;
      out[k * 4 + 2] = cu === 0x0a ? 0 : cu >= 0x2e80 ? size : size * 0.55;
      out[k * 4 + 3] = cu === 0x20 || cu === 0x0a ? -1 : keyNext++;
    }
    return k;
  },
  textKey: () => keyNext++,
  glyph: (_key, out) => out.fill(0),
  atlasSize: () => 4096,
  atlasGeneration: () => 0,
  present() {
    host.presents++;
  },
  stop() {
    host.stops++;
  },
  faceAddAsync(face) {
    host.faces.push({ face, bytes: null });
    return true;
  },
  faceAddBytes(face, bytes) {
    host.faces.push({ face, bytes: new Uint8Array(bytes) });
    return true;
  },
  log: (s) => host.logs.push(s),
};
H.ready=Promise.resolve({backend:"webgl2"});
H.backendKind=()=>"webgl2";
globalThis.__mbhost = new Proxy(H, {
  get(target, name) {
    if (name in target) return target[name];
    if (typeof name !== "string") return undefined;
    unknownCalls.add(name);
    return () => 0;
  },
});

const {boot,showBootError}=await import(pathToFileURL(join(assets,names.get("org_console_web.mjs"))));
const store=new Map();
const storage={getItem:key=>store.get(key),setItem:(k,v)=>store.set(k,v),removeItem:k=>store.delete(k)};
storage.setItem("org.account",JSON.stringify({access_token:"fixture-access",refresh_token:"fixture-refresh"}));
const paths=[];
const org={name:"Acme Robotics",id:"org_demo",status:"active",roles:["owner"],my_permissions:{owner:true,org:["org.settings.write","audit.read","roles.manage","bindings.manage","people.manage","workspaces.manage","infra.manage"],teams:{}}};
const sockets=[];
class Socket {
  constructor(url,protocols) { this.url=url; this.protocols=protocols; sockets.push(this); }
  message(event) { this.onmessage({data:JSON.stringify(event)}); }
  close() { this.closed=true; this.onclose(); }
}
const events=new EventTarget();
const page={
  WebSocket:Socket,
  __mbhost:globalThis.__mbhost,location:{origin:"https://org.example.com",pathname:"/",search:""},history:{replaceState(){}},
  navigator:{language:"en"},sessionStorage:storage,localStorage:storage,
  async fetch(url,opts) {
    if(url.startsWith("/assets/"))return new Response(readFileSync(join(bundle,url)));
    paths.push(url);
    assert.equal(opts.credentials,"include");
    assert.equal(opts.headers.authorization,"Bearer fixture-access");
    const results={
      "/v1/me":{email:"lin@example.com"},
      "/v1/orgs":{orgs:[org]},
      "/v1/orgs/org_demo":{...org,used:{seats:3},max:{seats:6}},
      "/v1/orgs/org_demo/audit?limit=8":{events:[]},
      "/v1/orgs/org_demo/workspaces":{workspaces:[]},
      "/v1/orgs/org_demo/members":{members:[]},
      "/v1/orgs/org_demo/stations":{stations:[]},
      "/v1/orgs/org_demo/teams":{teams:[]},
      "/v1/orgs/org_demo/roles":{roles:[]},
      "/v1/orgs/org_demo/bindings":{bindings:[]},
      "/v1/orgs/org_demo/pools":{pools:[]},
      "/v1/orgs/org_demo/provision-keys":{keys:[]},
    };
    return Response.json(results[url] || {},{status:results[url]?200:404});
  }
};
const bootPage={...page,addEventListener:events.addEventListener.bind(events)};
const {host:runtime,rt}=await boot(bootPage,wasmBytes);
for(const imp of WebAssembly.Module.imports(new WebAssembly.Module(wasmBytes))) {
  assert.ok(rt.imports[imp.module]?.[imp.name],imp.name);
}
async function frames(n) {
  for(let i=0;i<n;i++){
    await new Promise(resolve=>setImmediate(resolve));
    host.clock+=16;
    host.frame(1440,900,3,host.clock);
    assert.equal(runtime.dead(),null);
  }
}
await frames(16);
assert.ok(host.presents>0);
assert.ok(paths.includes("/v1/orgs/org_demo/audit?limit=8"),JSON.stringify(paths));
assert.ok(host.faces.some(f=>f.face===3));
assert.ok(host.faces.some(f=>f.face===1));
// (the sidebar's 工作区 / Workspaces, under its group's heading)
host.pointer(0,78,184,0);
host.pointer(2,78,184,0);
await frames(5);
assert.equal(sockets.length,1);
const [socket]=sockets;
assert.equal(socket.url,"wss://org.example.com/v1/events");
assert.deepEqual(socket.protocols,["stillfail-events","stillfail-token.fixture-access"]);
const reads=()=>paths.filter(p=>p==="/v1/orgs/org_demo/workspaces").length;
const before=reads();
assert.ok(paths.includes("/v1/orgs/org_demo/teams"),JSON.stringify(paths));
socket.message({type:"org",id:"other",lists:["workspaces"]});
socket.message({type:"org",id:org.id,lists:["members"]});
await frames(1);
assert.equal(reads(),before);
socket.message({type:"org",id:org.id,lists:["workspaces"]});
await frames(4);
assert.equal(reads(),before+1);
assert.ok(paths.includes("/v1/orgs/org_demo/workspaces"),JSON.stringify(paths));
assert.equal(host.stops,0);
console.log("org wasm boot, fonts, API, frame and pointer passed",host.presents,paths);

// Exercise the browser boundary independently of the frame clock.
const {bridge}=await import(pathToFileURL(join(assets,names.get("org_bridge.mjs"))));
let refreshes=0, redirected, download;
const browser={
  ...page,
  location:{origin:"https://org.example.com",pathname:"/",search:"?tab=audit",assign(url){redirected=url}},
  document:{createElement(tag){
    assert.equal(tag,"a");
    return {click(){assert.match(this.href,/^blob:/); download=this.download}};
  }},
  async fetch(url,opts){
    if(url==="/v1/auth/methods"){
      assert.equal(opts.headers,undefined);
      assert.equal(opts.cache,"no-store");
      return Response.json({afk:true,afk_name:" Example AFK ",google:false,apple:true,email:false,password:false});
    }
    const auth=opts.headers.authorization;
    if(url==="/v1/auth/refresh"){
      refreshes++;
      assert.equal(auth,"Bearer fixture-refresh");
      await new Promise(resolve=>setImmediate(resolve));
      return Response.json({access_token:"fresh",refresh_token:"new"});
    }
    if(url==="/v1/auth/logout"){
      assert.equal(auth,"Bearer new");
      return Response.json({});
    }
    if(url==="/v1/auth/password"){
      assert.equal(JSON.parse(opts.body).email,"lin@example.com");
      return Response.json({access_token:"fresh",refresh_token:"new"});
    }
    if(auth==="Bearer fixture-access")return Response.json({},{status:401});
    assert.equal(auth,"Bearer fresh");
    if(url.startsWith("/v1/orgs/error/"))return Response.json({error:"fixture"},{status:Number(url.split("/").pop())});
    if(url.includes("format=csv"))return new Response("a,b\n",{headers:{"x-truncated":"true","x-next-cursor":"1700000000.evt_9"}});
    if(url.includes("legacy=1"))return new Response("{}\n",{headers:{"x-truncated":"true"}});
    return Response.json({});
  }
};
const dispatch=bridge(browser);
const me={op:"api",path:"/v1/me"};
const results=await Promise.all([dispatch(me),dispatch(me)]);
assert.deepEqual(results.map(r=>r.status),[200,200]);
assert.equal(refreshes,1);
for(const status of [403,409,429]){
  assert.deepEqual(await dispatch({op:"api",path:"/v1/orgs/error/"+status}),{status,data:{error:"fixture"}});
}
{
  // (a call without a body says no JSON: the cloud reads an empty body sent as JSON as a broken one)
  const seen=[];
  const watched=bridge({...browser,fetch:async(url,opts)=>{seen.push([url,opts]);return browser.fetch(url,opts)}});
  assert.equal((await watched({op:"api",path:"/v1/orgs/org_demo/teams/t1/members/u1",method:"PUT"})).status,200);
  assert.equal((await watched({op:"api",path:"/v1/orgs/org_demo/teams",method:"POST",body:{name:"Ops"}})).status,200);
  const [put,post]=seen.filter(([url])=>url.startsWith("/v1/orgs/org_demo/teams")).map(([,opts])=>opts);
  assert.equal(put.method,"PUT");
  assert.equal(put.body,undefined);
  assert.equal(put.headers["content-type"],undefined);
  assert.equal(post.headers["content-type"],"application/json");
  assert.equal(post.body,JSON.stringify({name:"Ops"}));
}
for(const format of ["csv","jsonl"]){
  const done=await dispatch({op:"api",path:"/v1/orgs/org_demo/audit",format,query:{format}});
  assert.equal(download,"audit."+format);
  // (an export cut to a batch says so, and where the next batch begins)
  assert.equal(done.data.truncated,format==="csv"?"true":undefined);
  assert.equal(done.data.next_cursor,format==="csv"?"1700000000.evt_9":undefined);
}
// (an older server that sends x-truncated without x-next-cursor leaves next_cursor empty)
const legacy=await dispatch({op:"api",path:"/v1/orgs/org_demo/audit",format:"jsonl",query:{format:"jsonl",legacy:"1"}});
assert.deepEqual(legacy.data,{truncated:"true",next_cursor:""});
const ways={afk:true,afk_name:"Example AFK",other:true,password:false};
assert.deepEqual(await dispatch({op:"logout"}),{status:200,data:{auth:ways}});
assert.deepEqual(await dispatch(me),{status:401,data:{auth:ways}});
// The sign-in after a sign-out asks which account, once.
await dispatch({op:"oauth",provider:"afk"});
let redirect=new URL(redirected,browser.location.origin);
assert.equal(redirect.pathname,"/v1/auth/afk/start");
assert.equal(redirect.searchParams.get("code_challenge_method"),"S256");
assert.equal(redirect.searchParams.get("prompt"),"select_account");
assert.equal(storage.getItem("org.select_account"),undefined);
const {status:started,data:signedOut}=await dispatch({op:"start"});
assert.equal(started,200);
assert.deepEqual(signedOut.auth,ways);
// (a page that left for the sign-in and came back is a page of its own)
await bridge(browser)({op:"oauth",provider:"choose"});
redirect=new URL(redirected,browser.location.origin);
assert.equal(redirect.pathname,"/v1/auth/google/start");
assert.equal(redirect.searchParams.get("prompt"),null);
browser.location.pathname="/auth/callback";
browser.location.search="?state=mismatch&code=fixture";
const mismatch=await dispatch({op:"start"});
assert.equal(mismatch.status,401);
assert.equal(mismatch.data.error,"invalid_callback");
assert.deepEqual(mismatch.data.auth,ways);
assert.equal(storage.getItem("org.pending"),undefined);
// Only this tab's own sign-in says why it came back unfinished, and only in the words a sign-in has.
const callback=async error=>{
  const own=bridge(browser);
  browser.location.pathname="/";
  browser.location.search="";
  await own({op:"oauth",provider:"afk"});
  const state=new URL(redirected,browser.location.origin).searchParams.get("state");
  browser.location.pathname="/auth/callback";
  browser.location.search="?"+new URLSearchParams({state,error});
  return own({op:"start"});
};
const failed=await callback("afk_login_failed");
assert.equal(failed.status,401);
assert.equal(failed.data.error,"afk_login_failed");
assert.equal(failed.data.lang,"en");
assert.deepEqual(failed.data.auth,ways);
assert.equal((await callback("org_station_boundary")).data.error,"invalid_callback");
for(const search of ["?state=x&error=afk_login_failed","?error=afk_login_failed"]){
  browser.location.pathname="/auth/callback";
  browser.location.search=search;
  assert.equal((await bridge(browser)({op:"start"})).data.error,"invalid_callback");
}
// A cloud without the methods call still offers its sign-in page and the password.
const old=bridge({...browser,location:{origin:"https://org.example.com",pathname:"/",search:""},fetch:async()=>new Response("Not found",{status:404})});
assert.deepEqual((await old({op:"start"})).data.auth,{afk:false,afk_name:"AFK",other:true,password:true});
storage.setItem("org.select_account","1");
assert.equal((await dispatch({op:"password",body:{email:"lin@example.com",password:"fixture"}})).status,200);
assert.equal(storage.getItem("org.select_account"),undefined);
assert.equal((await dispatch(me)).status,200);
console.log("PKCE state, password, refresh, errors, exports and logout passed");
for (const [hostname,brand] of [["org.monoid.build","monoid"],["monoid.zone","monoid"],["notmonoid.build","still.fail"]]) {
  let show, visits=0;
  const doc={};
  const b=bridge({...browser,document:doc,location:{hostname,pathname:"/",search:"?org=o&tab=audit",assign(){visits++}},
    history:{replaceState(){assert.fail("deep link overwritten")}},addEventListener:(key,f)=>{if(key==="pageshow")show=f}});
  assert.equal((await b({op:"start"})).data.brand,brand);
  assert.ok(doc.title.startsWith(brand));
  await b({op:"route",body:{org:"",lang:"zh",dark:false}});
  await b({op:"oauth"}); show(); await b({op:"oauth"});
  assert.equal(visits,2);
}
for(const status of [429,502,503,0,401]){
  let broken=true;
  storage.setItem("org.account",JSON.stringify({access_token:"fixture",refresh_token:"refresh"}));
  const b=bridge({...browser,fetch:async url=>{
    if(url==="/v1/me")return Response.json({},{status:broken?401:200});
    if(!status)throw Error("offline");
    return new Response("unavailable",{status});
  }});
  if(status)assert.equal((await b(me)).status,status);
  else await assert.rejects(b(me),/offline/);
  broken=false;
  assert.equal((await b(me)).status,status===401?401:200);
  if(status)assert.equal((await b({op:"password",body:{}})).status,status);
}
console.log("hashed assets, brands, back navigation, deep links and transient refresh failures passed");

const body={setAttribute(k,v){this[k]=v}};
showBootError({document:{body},navigator:{language:"zh-CN"}},Error("WebGL2"));
assert.equal(body.role,"alert");
assert.match(body.textContent,/WebGL/);
// A failure after entry and one that happened before the page could subscribe.
{
  const body={style:{},setAttribute(k,v){this[k]=v}};
  bootPage.document={body};
  await Promise.resolve();
  events.dispatchEvent(new CustomEvent("invar:fatal",{detail:{reason:"webgl2-failed"}}));
  assert.equal(body.role,"alert");
  assert.match(body.textContent,/WebGL/);
  assert.ok(body.style.padding && body.style.color);
}
for(const renderer of [undefined,{}, {backendKind:()=>"none",post:H.post},{post:H.post,ready:Promise.resolve({backend:"none",fallbackReason:"webgl2-failed"})}]){
  const body={style:{},setAttribute(k,v){this[k]=v}};
  await boot({...page,__mbhost:renderer,document:{body}},wasmBytes);
  assert.equal(body.role,"alert");
  assert.match(body.textContent,/WebGL/);
}
console.log("missing host, asynchronous fatal and unavailable renderer at startup passed");
let attempts=0;
const asked=[];
storage.setItem("org.select_account","1");
const retryOAuth=bridge({...browser,location:{origin:"https://org.example.com",search:"",assign(url){
  asked.push(new URL(url,"https://org.example.com").searchParams.get("prompt"));
  if(++attempts===1)throw Error("navigation failed");
}}});
await assert.rejects(retryOAuth({op:"oauth"}),/navigation failed/);
assert.equal(storage.getItem("org.select_account"),"1");
await retryOAuth({op:"oauth"});
assert.equal(attempts,2);
assert.deepEqual(asked,["select_account","select_account"]);
assert.equal(storage.getItem("org.select_account"),undefined);
console.log("boot failure and OAuth retry passed");

for (const end of ["logout","401","deselect"]) {
  const saved=new Map([["org.account",JSON.stringify({access_token:"fixture",refresh_token:"fixture"})]]);
  let timer, denied=false;
  const notices=[];
  const dispatch=bridge({...page,
    sessionStorage:{getItem:k=>saved.get(k),removeItem:k=>saved.delete(k)},
    __mbhost:{post:(topic,data)=>notices.push([topic,JSON.parse(data)])},
    setTimeout(fn,ms){timer={fn,ms};return 1},
    clearTimeout(){timer=undefined},
    fetch:async()=>Response.json({},{status:denied?401:200})
  });
  await dispatch({op:"route",body:{org:"here",tab:"teams"}});
  const first=sockets.at(-1);
  first.close();
  assert.equal(timer.ms,1000);
  await timer.fn();
  const next=sockets.at(-1);
  assert.notEqual(first,next);
  next.onopen();
  assert.equal(notices[0][1].org,"here");
  next.message({type:"org",id:"here",lists:["audit"]});
  assert.deepEqual(notices[1],["org",{op:"orgEvent",org:"here",lists:["audit"]}]);
  if(end==="deselect") await dispatch({op:"route",body:{org:""}});
  else if(end==="logout") await dispatch({op:"logout"});
  else {denied=true;assert.equal((await dispatch(me)).status,401)}
  assert.ok(next.closed);
  assert.equal(timer,undefined);
  next.message({type:"org",id:"here",lists:["members"]});
  assert.equal(notices.length,2);
}
console.log("orgEvent delivery, reconnect, logout and 401 passed");

// The page for one with no organization listens too: an organization given to it is heard there.
{
  const saved=new Map([["org.account",JSON.stringify({access_token:"fixture",refresh_token:"fixture"})]]);
  const notices=[];
  const dispatch=bridge({...page,
    sessionStorage:{getItem:k=>saved.get(k),removeItem:k=>saved.delete(k)},
    __mbhost:{post:(topic,data)=>notices.push([topic,JSON.parse(data)])},
    setTimeout(){return 1},
    clearTimeout(){},
    fetch:async()=>Response.json({})
  });
  const count=sockets.length;
  await dispatch({op:"route",body:{org:"",tab:"none"}});
  assert.equal(sockets.length,count+1,"the page for none opened no socket");
  const ws=sockets.at(-1);
  ws.onopen();
  ws.message({type:"org",id:"given",lists:["members"]});
  assert.deepEqual(notices,[["org",{op:"orgEvent",org:"given",lists:["members"]}]]);
  // (leaving it for no organization at all closes it, as deselecting does)
  await dispatch({op:"route",body:{org:""}});
  assert.ok(ws.closed);
}
console.log("the page for none hears organization events passed");

// A session that ended while the console sat idle (its reconnect's probe refused, and the refresh too) signs it out
// at once, with the ways to sign in again.
{
  const saved=new Map([["org.account",JSON.stringify({access_token:"fixture",refresh_token:"fixture"})]]);
  let timer;
  const notices=[];
  const dispatch=bridge({...page,
    sessionStorage:{getItem:k=>saved.get(k),setItem:(k,v)=>saved.set(k,v),removeItem:k=>saved.delete(k)},
    __mbhost:{post:(topic,data)=>notices.push([topic,JSON.parse(data)])},
    setTimeout(fn,ms){timer={fn,ms};return 1},
    clearTimeout(){},
    fetch:async url=>url==="/v1/auth/methods" ? Response.json({afk:true,afk_name:"AFK"}) : Response.json({},{status:401})
  });
  await dispatch({op:"route",body:{org:"here",tab:"teams"}});
  const count=sockets.length;
  sockets.at(-1).close();
  await timer.fn();
  assert.equal(sockets.length,count,"no socket opened for an ended session");
  assert.equal(saved.get("org.account"),undefined);
  assert.equal(notices.length,1);
  assert.equal(notices[0][0],"org");
  assert.equal(notices[0][1].op,"sessionEnded");
  assert.equal(notices[0][1].data.auth.afk,true);
}
console.log("reconnect probe 401 signs out passed");

// The API's paths go by segment: an email's `a..b@` is let through, a dot segment (as is or encoded) never.
{
  const saved=new Map([["org.account",JSON.stringify({access_token:"fixture",refresh_token:"fixture"})]]);
  const seen=[];
  const dispatch=bridge({...page,
    sessionStorage:{getItem:k=>saved.get(k),setItem:(k,v)=>saved.set(k,v),removeItem:k=>saved.delete(k)},
    fetch:async url=>{seen.push(url);return new Response(null,{status:204})}
  });
  for (const email of ["a..b@example.com","a+b@example.com"]) {
    assert.equal((await dispatch({op:"api",method:"DELETE",path:"/v1/orgs/o/invited/"+encodeURIComponent(email)})).status,204);
  }
  for (const path of ["/v1/orgs/o/../x","/v1/orgs/..","/v1/orgs/o/%2e%2E/x","/v1/orgs/o/.%2e/x","/v1/orgs/o/%2E./x","/v1/orgs/o/./x","/v1/orgs/o/%2e","/v1/orgs/o/x?y=1","/v1/orgs/o/x#y","/v1/orgs/o\\..\\x"]) {
    await assert.rejects(dispatch({op:"api",path}),/invalid_path/,path);
  }
  assert.deepEqual(seen,["/v1/orgs/o/invited/a..b%40example.com","/v1/orgs/o/invited/a%2Bb%40example.com"]);
}
console.log("path segments passed");

// Opening the console signed out goes straight to sign in, once.
{
  const {autoSignIn}=await import(pathToFileURL(join(assets,names.get("org_bridge.mjs"))));
  const methods=(m)=>async url=>{assert.equal(url,"/v1/auth/methods");return Response.json(m)};
  const visit=({saved=[],pathname="/",search="",m={afk:true,google:true},assign}={})=>{
    const kept=new Map(saved), went=[], fetched=[];
    const tab={getItem:k=>kept.get(k),setItem:(k,v)=>kept.set(k,v),removeItem:k=>kept.delete(k)};
    const fetchMethods=methods(m);
    const page={sessionStorage:tab,location:{origin:"https://org.example.com",pathname,search,assign:assign||(url=>went.push(url))},
      fetch:async(url,opts)=>{fetched.push(url);return fetchMethods(url,opts)}};
    return {page,kept,went,fetched};
  };
  let v=visit({search:"?org=o"});
  assert.equal(await autoSignIn(v.page),true);
  assert.equal(new URL(v.went[0],"https://org.example.com").pathname,"/v1/auth/afk/start");
  assert.equal(new URL(v.went[0],"https://org.example.com").searchParams.get("prompt"),null);
  assert.equal(JSON.parse(v.kept.get("org.pending")).search,"?org=o");
  assert.equal(v.kept.get("org.auto_tried"),"1");
  assert.deepEqual(v.fetched,["/v1/auth/methods"]);
  // Back from the sign-in page, or a reload: the console starts, and the next opening goes again.
  assert.equal(await autoSignIn(v.page),false);
  assert.equal(v.went.length,1);
  assert.equal(v.kept.get("org.auto_tried"),undefined);
  v=visit({search:"?prompt=select_account",m:{afk:false,google:true}});
  assert.equal(await autoSignIn(v.page),true);
  const choose=new URL(v.went[0],"https://org.example.com");
  assert.equal(choose.pathname,"/v1/auth/google/start");
  assert.equal(choose.searchParams.get("prompt"),"select_account");
  for(const stay of [{saved:[["org.select_account","1"]]},{saved:[["org.account",JSON.stringify({access_token:"a",refresh_token:"r"})]]},
    {pathname:"/auth/callback",search:"?state=s&code=c"},{m:{afk:false,google:false,apple:false,email:false,password:true}}]) {
    v=visit(stay);
    assert.equal(await autoSignIn(v.page),false,JSON.stringify(stay));
    assert.equal(v.went.length,0);
    assert.equal(v.kept.get("org.auto_tried"),undefined);
    assert.equal(v.kept.get("org.pending"),undefined);
  }
  v=visit({assign(){throw Error("navigation failed")}});
  assert.equal(await autoSignIn(v.page),false);
  assert.equal(v.kept.get("org.pending"),undefined);
  assert.equal(v.kept.get("org.auto_tried"),undefined);
  // A sign-in begun by hand, a callback and a session saved each let the mark go.
  v=visit({saved:[["org.auto_tried","1"]]});
  await bridge({...v.page,localStorage:v.page.sessionStorage,history:{replaceState(){}}})({op:"oauth",provider:"afk"});
  assert.equal(v.kept.get("org.auto_tried"),undefined);
  assert.equal(v.went.length,1);
  v=visit({saved:[["org.auto_tried","1"]],pathname:"/auth/callback",search:"?state=s&error=login_cancelled"});
  const back=await bridge({...v.page,localStorage:v.page.sessionStorage,navigator:{language:"en"},history:{replaceState(){}}})({op:"start"});
  assert.equal(back.data.error,"invalid_callback");
  assert.equal(v.kept.get("org.auto_tried"),undefined);
  v=visit({saved:[["org.auto_tried","1"]]});
  v.page.fetch=async()=>Response.json({access_token:"a",refresh_token:"r"});
  assert.equal((await bridge({...v.page,localStorage:v.page.sessionStorage,history:{replaceState(){}}})({op:"password",body:{}})).status,200);
  assert.equal(v.kept.get("org.auto_tried"),undefined);
  console.log("signed-out visitors go to sign in once, never after signing out, on a callback or with the password alone");
}

// The browser's history: the person's moves push entries (the drawer in their state, never the address), everything
// else replaces, and Back and Forward hand the entry's place to the console, which puts it back without pushing.
{
  const saved=new Map([["org.account",JSON.stringify({access_token:"a",refresh_token:"r"})]]);
  const loc={origin:"https://org.example.com",hostname:"org.example.com",pathname:"/",search:"?org=o1&tab=workspaces&ws=w1&sub=client"};
  const entries=[{state:null,url:"/"+loc.search}];
  let at=0, pushes=0;
  const listeners={};
  const show=url=>{loc.search=new URL(url,loc.origin).search};
  const history={
    pushState(state,_,url){pushes++;entries.splice(at+1);entries.push({state:structuredClone(state),url});at++;show(url)},
    replaceState(state,_,url){entries[at]={state:structuredClone(state),url};show(url)},
    go(n){
      at+=n;
      assert.ok(at>=0 && at<entries.length,"left the console");
      show(entries[at].url);
      listeners.popstate?.({state:entries[at].state});
    },
  };
  const notices=[];
  const d=bridge({...page,WebSocket:undefined,location:loc,history,
    sessionStorage:{getItem:k=>saved.get(k),setItem:(k,v)=>saved.set(k,v),removeItem:k=>saved.delete(k)},
    localStorage:{getItem:()=>null,setItem(){}},
    __mbhost:{post:(topic,data)=>notices.push([topic,JSON.parse(data)])},
    addEventListener:(k,f)=>{listeners[k]=f},
    fetch:async url=>Response.json(url==="/v1/auth/methods"?{afk:true}:{})});
  const started=(await d({op:"start"})).data;
  assert.deepEqual([started.org,started.tab,started.ws,started.pool,started.sub],["o1","workspaces","w1",null,"client"]);
  const route=(mode,where)=>d({op:"route",body:{org:"o1",tab:"overview",ws:"",pool:"",sub:"",detail:"",item:"",lang:"en",dark:false,...where,mode}});
  const popped=()=>notices.filter(([,m])=>m.op==="popstate").map(([,m])=>m.data);
  // (the first word of where the console is replaces the entry it was opened at, even a move)
  await route("push",{tab:"workspaces",ws:"w1",sub:"client"});
  assert.equal(entries.length,1);
  assert.equal(entries[0].url,"/?org=o1&tab=workspaces&ws=w1&sub=client");
  assert.equal(entries[0].state.orgConsole,1);
  await route("push",{tab:"teams"});
  await route("push",{tab:"teams"});
  assert.equal(entries.length,2);
  assert.equal(entries[1].url,"/?org=o1&tab=teams");
  // (a drawer: an entry of its own at the same address, its person in the state alone)
  await route("push",{tab:"teams",detail:"members",item:"lin@example.com"});
  assert.equal(entries.length,3);
  assert.equal(entries[2].url,"/?org=o1&tab=teams");
  assert.ok(!entries.some(e=>e.url.includes("lin")));
  assert.deepEqual([entries[2].state.detail,entries[2].state.item],["members","lin@example.com"]);
  // (a language or theme changed replaces)
  await route("replace",{tab:"teams",detail:"members",item:"lin@example.com",lang:"zh",dark:true});
  assert.equal(entries.length,3);
  await route("push",{tab:"infra",pool:"p1"});
  assert.equal(entries.length,4);
  assert.equal(entries[3].url,"/?org=o1&tab=infra&pool=p1");
  // Back: the console told where, and putting it there (even said as a move) pushes nothing
  const before=pushes;
  history.go(-1);
  assert.deepEqual(popped().at(-1),{org:"o1",tab:"teams",ws:"",pool:"",sub:"",detail:"members",item:"lin@example.com"});
  await route("replace",{tab:"teams",detail:"members",item:"lin@example.com"});
  await route("push",{tab:"teams",detail:"members",item:"lin@example.com"});
  assert.equal(pushes,before);
  history.go(-1);
  assert.equal(popped().at(-1).detail,"");
  await route("replace",{tab:"teams"});
  history.go(-1);
  assert.deepEqual(popped().at(-1),{org:"o1",tab:"workspaces",ws:"w1",pool:"",sub:"client",detail:"",item:""});
  await route("replace",{tab:"workspaces",ws:"w1",sub:"client"});
  assert.equal(at,0);
  for(let i=0;i<3;i++){history.go(1);const p=popped().at(-1);await route("replace",p)}
  assert.equal(at,3);
  assert.equal(popped().at(-1).pool,"p1");
  assert.equal(entries.length,4);
  assert.equal(pushes,before);
  // (an entry with no state of the console's: its address says where, no drawer)
  entries[1].state=null;
  history.go(-2);
  assert.deepEqual(popped().at(-1),{org:"o1",tab:"teams",ws:"",pool:"",sub:"",detail:"",item:""});
  await route("replace",{tab:"teams"});
  // (a move after Back drops the entries ahead, as a browser does)
  await route("push",{tab:"policies",sub:"bindings"});
  assert.equal(entries.length,3);
  assert.equal(entries[2].url,"/?org=o1&tab=policies&sub=bindings");
  // Signing out lets the address go, and the history is no longer the console's to follow.
  await d({op:"logout"});
  assert.equal(entries[at].url,"/");
  assert.equal(entries[at].state,null);
  const heard=popped().length;
  history.go(-1);
  assert.equal(popped().length,heard);
  console.log("browser history: moves push, the rest replaces, Back and Forward put the console back");
}

// Support codes are single use. The tab keeps only the short-lived session.
{
  const {autoSignIn}=await import(pathToFileURL(join(assets,names.get("org_bridge.mjs"))));
  const support={org:"acme",expires_at:1810000000,platform_access_until:1810100000};
  for (const outcome of ["logout","ended","invalid","disabled"]) {
    const store=new Map(), calls=[], urls=[];
    const location={origin:"https://org.monoid.build",hostname:"org.monoid.build",pathname:"/",search:"?tab=settings&org=other",hash:"#support_code=sample%2Bvalue"};
    const fixture={...browser,location,sessionStorage:{getItem:k=>store.get(k),setItem:(k,v)=>store.set(k,v),removeItem:k=>store.delete(k)},
      history:{replaceState(_,__,url){urls.push(url);location.hash=""}},
      WebSocket:class {constructor(){assert.fail("support opened a socket")}},
      async fetch(path,opts){
        calls.push(path);
        if(path==="/v1/auth/methods")return Response.json({password:true});
        if(path==="/v1/me"){
          assert.equal(opts.headers.authorization,"Bearer fixture");
          return Response.json({error:"platform_access_ended"},{status:401});
        }
        assert.equal(path,"/v1/orgs/support/exchange");
        assert.deepEqual(urls,["/"+location.search]);
        assert.equal(opts.method,"POST");
        assert.deepEqual(JSON.parse(opts.body),{code:"sample+value"});
        if(outcome==="invalid")return Response.json({error:"invalid_support_code"},{status:401});
        if(outcome==="disabled")return Response.json({error:"platform_access_disabled"},{status:403});
        return Response.json({access_token:"fixture",...support});
      }};
    assert.equal(await autoSignIn(fixture),false);
    assert.deepEqual(calls,[]);
    store.set("org.account",JSON.stringify({access_token:"old",refresh_token:"old"}));
    const first=await bridge(fixture)({op:"start"});
    if(outcome==="invalid" || outcome==="disabled"){
      assert.equal(first.status,outcome==="invalid"?401:403);
      assert.equal(first.data.error,outcome==="invalid"?"invalid_support_code":"platform_access_disabled");
      assert.equal(first.data.auth.password,true);
    }else{
      assert.deepEqual(JSON.parse(store.get("org.account")),{access_token:"fixture",support});
      const dispatch=bridge(fixture);
      for(const r of [first,await dispatch({op:"start"})]){
        assert.equal(r.status,200);
        assert.equal(r.data.signed,true);
        assert.equal(r.data.org,"acme");
        assert.equal(r.data.tab,"settings");
        assert.deepEqual(r.data.support,support);
        assert.equal(r.data.access_token,undefined);
      }
      await dispatch({op:"route",body:{org:"acme",tab:"settings",lang:"zh"}});
      const exit=await dispatch(outcome==="logout"?{op:"logout"}:{op:"api",path:"/v1/me"});
      assert.equal(exit.data.auth.password,true);
      if(outcome==="logout"){assert.equal(exit.status,200);assert.equal(urls.at(-1),"/")}
      else {assert.equal(exit.status,401);assert.equal(exit.data.error,"platform_access_ended")}
    }
    assert.equal(store.has("org.account"),false);
    assert.deepEqual(calls,["/v1/orgs/support/exchange",...(outcome==="ended"?["/v1/me"]:[]),"/v1/auth/methods"]);
  }
}
console.log("support code exchange, reload, no OAuth or socket, expiry, logout and refused links passed");
