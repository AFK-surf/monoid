// Keep account credentials in this tab. Only API results enter the view tree.
const account = "org.account", pending = "org.pending";
// After a sign-out in this tab the next sign-in asks the identity provider which account (`prompt=select_account`),
// so the account it remembers, perhaps one without this organization, is not signed in again without asking
// (web/src/login/select-account.ts). Taken by the sign-in it is for.
const selectAccount = "org.select_account";
// What a sign-in that came back unfinished may say (cloud/src/login.ts), and only for this tab's own sign-in.
const callbackErrors = new Set(["afk_login_failed","google_login_failed","apple_login_failed","login_cancelled"]);
const random = () => crypto.getRandomValues(new Uint8Array(32));
const b64 = bytes => btoa(String.fromCharCode(...bytes)).replaceAll("+","-").replaceAll("/","_").replaceAll("=","");
const requestId = () => "0"+Array.from(random().slice(0,25), x=>"0123456789ABCDEFGHJKMNPQRSTVWXYZ"[x&31]).join("");
const name = "Organization console";
// A sign-in this tab began by itself on opening (`autoSignIn`). Coming back to the console with it still set (the
// browser's Back from the sign-in page, a reload) shows the sign-in page instead of leaving again.
const autoTried = "org.auto_tried";

// The ways this cloud signs in (`GET /v1/auth/methods`). A cloud from before it, or one not reached, offers the
// sign-in page's choice and the password, so the page never loses its way in.
async function loadMethods(page) {
  try {
    const r = await page.fetch("/v1/auth/methods",{credentials:"include",redirect:"error",cache:"no-store"});
    if (r.status !== 200) throw Error("methods");
    const m = await r.json();
    if (!m || typeof m !== "object") throw Error("methods");
    return {afk:Boolean(m.afk),afk_name:typeof m.afk_name === "string" && m.afk_name.trim() ? m.afk_name.trim() : "AFK",
      other:Boolean(m.google || m.apple || m.email),password:Boolean(m.password)};
  } catch {
    return {afk:false,afk_name:"AFK",other:true,password:true};
  }
}

// Sends the browser to sign in (AFK's, or the cloud's sign-in page), keeping the PKCE verifier and state for its
// callback in this tab.
async function startOAuth(page, provider, pick) {
  const {sessionStorage: tab, location} = page;
  const verifier=b64(random()), state=b64(random());
  const code_challenge=b64(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(verifier))));
  tab.setItem(pending,JSON.stringify({verifier,state,search:location.search}));
  const start=new URLSearchParams({name,state,code_challenge,code_challenge_method:"S256",redirect_uri:location.origin+"/auth/callback"});
  if (pick) start.set("prompt","select_account");
  location.assign("/v1/auth/"+(provider==="afk" ? "afk" : "google")+"/start?"+start);
}

/**
 * Before the console loads: a signed-out visitor goes straight to sign in, as the app does, with nothing to press and
 * no console downloaded. Not after signing out here (they chose to), not on the way back from a sign-in this tab began
 * by itself (no loop), not where the cloud offers only the password. Whether it left.
 */
export async function autoSignIn(page = globalThis) {
  const {sessionStorage: tab, location} = page;
  try {
    if (new URLSearchParams(location.hash?.slice(1)).has("support_code")) return false;
    let signed = null;
    try { signed = JSON.parse(tab.getItem(account) || "null"); } catch {}
    if (signed || location.pathname === "/auth/callback" || tab.getItem?.(selectAccount) === "1") return false;
    if (tab.getItem?.(autoTried) === "1") { tab.removeItem?.(autoTried); return false; }
    const auth = await loadMethods(page);
    if (!auth.afk && !auth.other) return false;
    tab.setItem?.(autoTried,"1");
    try {
      await startOAuth(page,auth.afk ? "afk" : "choose",new URLSearchParams(location.search).get("prompt") === "select_account");
      return true;
    } catch {
      tab.removeItem?.(pending);
      tab.removeItem?.(autoTried);
      return false;
    }
  } catch {
    return false;
  }
}

// A path of the API, never one leaving it: no query or fragment of its own and no dot segment, as is or encoded
// (an email's `a..b@` is a segment's middle, not one).
const safePath = path => !/[\\?#]/.test(path) && !path.split("/").some(s => /^(\.|%2e){1,2}$/i.test(s));

// Where the console is, as the browser's history keeps it: the page (`tab`), a workspace's or pool's own page and the
// inner tab in the address, so a reload or a link opens there; the drawer open (`detail`, `item`) in the entry's state
// alone, never in the address (a member's drawer names their email).
const routeFields = ["org","tab","ws","pool","sub","detail","item"];
const routeOf = from => Object.fromEntries(routeFields.map(k => [k, typeof from?.[k] === "string" ? from[k] : ""]));
function routeUrl(r) {
  const p = new URLSearchParams({org:r.org,tab:r.tab || "overview"});
  for (const k of ["ws","pool","sub"]) if (r[k]) p.set(k,r[k]);
  return "/?"+p;
}
const routeKey = r => JSON.stringify([routeUrl(r),r.detail,r.item]);

export function bridge(page = globalThis) {
  const {sessionStorage: tab, localStorage: prefs, location, history} = page;
  const brand = /(^|\.)monoid\.(build|zone)$/i.test(location.hostname) ? "monoid" : "still.fail";
  function read(key) {
    try { return JSON.parse(tab.getItem(key) || "null"); }
    catch { tab.removeItem(key); return null; }
  }
  let current = read(account), refreshing, generation = 0;
  // (the key of the history entry the console stands on: a move the person makes pushes an entry only where it goes
  // elsewhere, and none before the console first said where it is)
  let lastKey = "";
  // (`noneTab`: the page for one with no organization yet, which listens too, to be taken into one it is given)
  let socket, retry, delay=1000, selected="", noneTab=false;
  function stopEvents() {
    const old=socket;
    socket=undefined;
    selected="";
    noneTab=false;
    page.clearTimeout?.(retry);
    retry=undefined;
    delay=1000;
    old?.close();
  }
  function postChange(org,lists) {
    page.__mbhost?.post?.("org",JSON.stringify({op:"orgEvent",org,lists}));
  }
  function subscribe(reconnecting=false) {
    if (current?.support || !page.WebSocket || !current || !(selected || noneTab) || socket || retry!==undefined) return;
    const url=new URL("/v1/events",location.origin);
    url.protocol=url.protocol==="https:" ? "wss:" : "ws:";
    const ws=socket=new page.WebSocket(url.href,["stillfail-events","stillfail-token."+current.access_token]);
    ws.onmessage=({data})=>{
      if (socket!==ws) return;
      let event;
      try { event=JSON.parse(data); } catch { return; }
      if (event?.type==="org" && typeof event.id==="string" && Array.isArray(event.lists)) postChange(event.id,event.lists);
    };
    ws.onopen=()=>{
      if (socket!==ws) return;
      delay=1000;
      if (reconnecting) postChange(selected,["overview","teams","members","grants","workspaces","access","pools","stations","audit"]);
    };
    ws.onclose=()=>{
      if (socket!==ws) return;
      socket=undefined;
      const epoch=generation;
      // A browser hides the HTTP status of a failed upgrade. Reuse the API
      // refresh path before retrying an expired access token.
      retry=page.setTimeout(async()=>{
        let probe;
        try { probe=await dispatch({op:"api",path:"/v1/me"}); } catch {}
        if (epoch!==generation) return;
        retry=undefined;
        // (a session that ended while the console sat idle signs it out now, not at its next read)
        if (probe?.status===401 && !current) {
          page.__mbhost?.post?.("org",JSON.stringify({op:"sessionEnded",data:probe.data ?? {}}));
          return;
        }
        subscribe(true);
      },delay);
      delay=Math.min(delay*2,30000);
    };
  }
  function save(tokens) {
    if (tokens && (!tokens.access_token || (!tokens.refresh_token && !tokens.support?.org))) throw Error("invalid_session");
    current = tokens;
    if (tokens) { tab.removeItem?.(selectAccount); tab.removeItem?.(autoTried); tab.setItem(account,JSON.stringify(tokens)); }
    else { stopEvents(); lastKey = ""; tab.removeItem(account); }
  }
  const send = (path,method,body,token) => page.fetch(path,{
    method, credentials:"include", redirect:"error", cache:"no-store",
    headers: {...(body === undefined ? {} : {"content-type":"application/json"}), ...(token ? {authorization:"Bearer "+token} : {})},
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  async function login(path,body) {
    const epoch = ++generation;
    const response = await send("/v1/auth/"+path,"POST",body);
    let result;
    try { result = await response.json(); }
    catch { return {status:response.ok ? 502 : response.status,data:{error:"invalid_response"}}; }
    if (!response.ok) return {status:response.status,data:result};
    if (epoch === generation) save(result);
    return {status:200,data:{}};
  }
  async function refresh(old) {
    const r = await send("/v1/auth/refresh","POST",{request_id:requestId()},old.refresh_token);
    if (r.status === 401 && current === old) save(null);
    if (!r.ok) return {status:r.status,data:{}};
    const tokens = await r.json();
    if (current === old) save(tokens);
  }
  const prefsOf = () => ({lang:prefs.getItem("org.lang")||page.navigator.language,dark:prefs.getItem("org.dark")==="true",
    reduce:page.matchMedia?.("(prefers-reduced-motion: reduce)").matches||false});
  async function start() {
    const code = new URLSearchParams(location.hash?.slice(1)).get("support_code");
    if (code !== null) {
      history.replaceState(null,"",location.pathname+location.search);
      const epoch = ++generation;
      save(null);
      tab.removeItem(pending);
      const r = await send("/v1/orgs/support/exchange","POST",{code}).catch(()=>null);
      const data = await r?.json().catch(()=>null);
      if (epoch !== generation) return {status:401,data:{}};
      if (r?.status !== 200 || !data?.access_token || !data.org || !data.expires_at || !data.platform_access_until) {
        return {status:r?.status === 200 ? 401 : r?.status || 401,
          data:{...(r?.status === 200 ? {} : data),error:data?.error || (r ? "invalid_support_code" : "offline"),
            brand,...prefsOf(),auth:await loadMethods(page)}};
      }
      const {access_token,org,expires_at,platform_access_until} = data;
      save({access_token,support:{org,expires_at,platform_access_until}});
    }
    if (code === null && location.pathname === "/auth/callback") {
      const params = new URLSearchParams(location.search);
      const p = read(pending);
      tab.removeItem(pending);
      tab.removeItem?.(autoTried);
      history.replaceState(null,"","/"+(p?.search||""));
      const stateOk = Boolean(p && p.state === params.get("state"));
      const authError = stateOk ? params.get("error") : null;
      if (authError || !stateOk || !params.get("code"))
        return {status:401,data:{brand,...prefsOf(),auth:await loadMethods(page),error:callbackErrors.has(authError) ? authError : "invalid_callback"}};
      const result = await login("token",{code:params.get("code"),code_verifier:p.verifier,redirect_uri:location.origin+"/auth/callback"});
      if (result.status === 401) return {status:401,data:{...result.data,brand,...prefsOf(),auth:await loadMethods(page)}};
      if (result.status !== 200) return result;
    }
    return {status:200,data:{brand,...entryOf(),...prefsOf(),signed:!!current,
      ...(current?.support ? {org:current.support.org,support:current.support} : current ? {} : {auth:await loadMethods(page)})}};
  }
  // Where the address asks the console to open (a reload, a link): the page, a workspace's or pool's own and its tab.
  function entryOf() {
    const q = new URLSearchParams(location.search);
    return {org:q.get("org"),tab:q.get("tab"),ws:q.get("ws"),pool:q.get("pool"),sub:q.get("sub")};
  }
  let navigating=false;
  page.addEventListener?.("pageshow",()=>{ navigating=false; });
  // The browser's Back and Forward within the console: the entry's place handed to it, which only replaces (lastKey
  // set first, so putting it back pushes nothing); entries of no organization, or once signed out, left alone.
  page.addEventListener?.("popstate",ev=>{
    if (!current) return;
    const st = ev?.state && ev.state.orgConsole === 1 ? ev.state : null;
    const q = new URLSearchParams(location.search);
    const data = st ? routeOf(st) : {...routeOf(Object.fromEntries(q)),detail:"",item:""};
    lastKey = data.org ? routeKey(data) : "";
    page.__mbhost?.post?.("org",JSON.stringify({op:"popstate",data}));
  });
  return dispatch;
  async function dispatch({op,path,method="GET",body,format,query,provider}) {
    if (op==="start") {
      const result=await start();
      if (page.document) page.document.title = brand + " | " + name;
      if (!result.data || typeof result.data !== "object") result.data={};
      result.data.brand=brand;
      return result;
    }
    if (op==="oauth") {
      if (navigating) return;
      navigating=true;
      let pick=false;
      try {
        pick = tab.getItem?.(selectAccount) === "1" || new URLSearchParams(location.search).get("prompt") === "select_account";
        tab.removeItem?.(selectAccount);
        tab.removeItem?.(autoTried);
        await startOAuth(page,provider,pick);
      } catch(error) {
        navigating=false;
        tab.removeItem(pending);
        if (pick) tab.setItem?.(selectAccount,"1");
        throw error;
      }
      return;
    }
    if (op==="password") {
      navigating=false;
      tab.removeItem(pending);
      const result=await login("password",{...body,name});
      if(result.status===200) result.data=entryOf();
      return result;
    }
    if (op==="logout") {
      const old=current;
      generation++;
      tab.removeItem(pending);
      save(null);
      tab.setItem?.(selectAccount,"1");
      // (the address let go of the organization left)
      history?.replaceState?.(null,"","/");
      if(old && !old.support) await send("/v1/auth/logout","POST",{all:false},old.refresh_token).catch(()=>{});
      return {status:200,data:{auth:await loadMethods(page)}};
    }
    if (op==="route") {
      if (body.org) { selected=body.org; noneTab=false; subscribe(); }
      else {
        stopEvents();
        if (body.tab==="none") { noneTab=true; subscribe(); }
      }
      if (body.org) {
        const r = routeOf(body), state = {orgConsole:1,...r}, url = routeUrl(r), key = routeKey(r);
        if (body.mode === "push" && lastKey !== "" && key !== lastKey && typeof history.pushState === "function") history.pushState(state,"",url);
        else if (key !== lastKey || body.mode !== "push") history.replaceState?.(state,"",url);
        lastKey = key;
      } else lastKey = "";
      prefs.setItem("org.lang",body.lang);
      prefs.setItem("org.dark",String(body.dark));
      page.document?.documentElement?.classList?.toggle("dark",Boolean(body.dark));
      return;
    }
    if (op==="copy") {
      await page.navigator.clipboard.writeText(body);
      return {status:200,data:{}};
    }
    if (op!=="api" || !/^\/v1\/(me$|orgs(\/|$))/.test(path) || !safePath(path)) throw Error("invalid_path");
    const url=path+(query?"?"+new URLSearchParams(Object.entries(query).filter(([,v])=>v!=="")):"");
    const old=current, epoch=generation;
    // A session that ended brings the ways to sign in again with it, as a start does.
    const ended = async result => result?.status===401 && !current ? {...result,data:{...result.data,auth:await loadMethods(page)}} : result;
    if (!old) return ended({status:401,data:{}});
    let sent=old.access_token;
    let r=await send(url,method,body,sent);
    if(r.status===401 && !old.support && epoch===generation) {
      if(current===old) {
        refreshing ??= refresh(old).finally(()=>{refreshing=undefined});
        const failure = await refreshing;
        if (failure) return epoch===generation ? ended(failure) : undefined;
      }
      if(current && epoch===generation) {
        sent=current.access_token;
        r=await send(url,method,body,sent);
      }
    }
    if(epoch!==generation) return;
    if (r.status===401 && current?.access_token===sent) save(null);
    if(r.ok && format) {
      const blob=await r.blob();
      if(epoch!==generation) return;
      const a=page.document.createElement("a");
      a.href=URL.createObjectURL(blob);
      a.download="audit."+format;
      a.click();
      setTimeout(()=>URL.revokeObjectURL(a.href),1000);
      // (an export cut to a batch says so, and where the next batch begins: the console offers to export it)
      return {status:r.status,data:r.headers?.get?.("x-truncated")==="true" ? {truncated:"true",next_cursor:r.headers?.get?.("x-next-cursor") ?? ""} : {}};
    }
    const raw=await r.text();
    let data = {};
    if (raw) {
      try { data = JSON.parse(raw); }
      catch { data = {error:"invalid_response"}; if (r.ok) return {status:502,data}; }
    }
    return ended({status:r.status,data});
  };
}
