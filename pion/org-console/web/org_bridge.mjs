// Keep account credentials in this tab. Only API results enter the view tree.
const account = "org.account", pending = "org.pending";
const random = () => crypto.getRandomValues(new Uint8Array(32));
const b64 = bytes => btoa(String.fromCharCode(...bytes)).replaceAll("+","-").replaceAll("/","_").replaceAll("=","");
const requestId = () => "0"+Array.from(random().slice(0,25), x=>"0123456789ABCDEFGHJKMNPQRSTVWXYZ"[x&31]).join("");
const name = "Organization console";
export function bridge(page = globalThis) {
  const {sessionStorage: tab, localStorage: prefs, location, history} = page;
  const brand = /(^|\.)monoid\.(build|zone)$/i.test(location.hostname) ? "monoid" : "still.fail";
  function read(key) {
    try { return JSON.parse(tab.getItem(key) || "null"); }
    catch { tab.removeItem(key); return null; }
  }
  let current = read(account), refreshing, generation = 0;
  let socket, retry, delay=1000, selected="";
  function stopEvents() {
    const old=socket;
    socket=undefined;
    selected="";
    page.clearTimeout?.(retry);
    retry=undefined;
    delay=1000;
    old?.close();
  }
  function postChange(org,lists) {
    page.__mbhost?.post?.("org",JSON.stringify({op:"orgEvent",org,lists}));
  }
  function subscribe(reconnecting=false) {
    if (!page.WebSocket || !current || !selected || socket || retry!==undefined) return;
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
      if (reconnecting) postChange(selected,["overview","members","workspaces","stations","audit"]);
    };
    ws.onclose=()=>{
      if (socket!==ws) return;
      socket=undefined;
      const epoch=generation;
      // A browser hides the HTTP status of a failed upgrade. Reuse the API
      // refresh path before retrying an expired access token.
      retry=page.setTimeout(async()=>{
        try { await dispatch({op:"api",path:"/v1/me"}); } catch {}
        if (epoch!==generation) return;
        retry=undefined;
        subscribe(true);
      },delay);
      delay=Math.min(delay*2,30000);
    };
  }
  function save(tokens) {
    if (tokens && (!tokens.access_token || !tokens.refresh_token)) throw Error("invalid_session");
    current = tokens;
    if (tokens) tab.setItem(account,JSON.stringify(tokens));
    else { stopEvents(); tab.removeItem(account); }
  }
  const send = (path,method,body,token) => page.fetch(path,{
    method, credentials:"include", redirect:"error", cache:"no-store",
    headers: {"content-type":"application/json", ...(token ? {authorization:"Bearer "+token} : {})},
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
  async function start() {
    if (location.pathname === "/auth/callback") {
      const params = new URLSearchParams(location.search);
      const p = read(pending);
      tab.removeItem(pending);
      history.replaceState(null,"","/"+(p?.search||""));
      if (!p || p.state !== params.get("state") || !params.get("code")) return {status:401,data:{error:"invalid_callback"}};
      const result = await login("token",{code:params.get("code"),code_verifier:p.verifier,redirect_uri:location.origin+"/auth/callback"});
      if (result.status !== 200) return result;
    }
    const q = new URLSearchParams(location.search);
    return {status:200,data:{brand,org:q.get("org"),tab:q.get("tab"),lang:prefs.getItem("org.lang")||page.navigator.language,
      dark:prefs.getItem("org.dark")==="true",reduce:page.matchMedia?.("(prefers-reduced-motion: reduce)").matches||false,signed:!!current}};
  }
  let navigating=false;
  page.addEventListener?.("pageshow",()=>{ navigating=false; });
  return dispatch;
  async function dispatch({op,path,method="GET",body,format,query}) {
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
      try {
        const verifier=b64(random()), state=b64(random());
        const code_challenge=b64(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(verifier))));
        tab.setItem(pending,JSON.stringify({verifier,state,search:location.search}));
        location.assign("/v1/auth/google/start?"+new URLSearchParams({name,state,code_challenge,code_challenge_method:"S256",redirect_uri:location.origin+"/auth/callback"}));
      } catch(error) {
        navigating=false;
        tab.removeItem(pending);
        throw error;
      }
      return;
    }
    if (op==="password") {
      navigating=false;
      tab.removeItem(pending);
      const result=await login("password",{...body,name});
      const q=new URLSearchParams(location.search);
      if(result.status===200) result.data={org:q.get("org"),tab:q.get("tab")};
      return result;
    }
    if (op==="logout") {
      const old=current;
      generation++;
      tab.removeItem(pending);
      save(null);
      if(old) await send("/v1/auth/logout","POST",{all:false},old.refresh_token).catch(()=>{});
      return {status:200,data:{}};
    }
    if (op==="route") {
      if (body.org) { selected=body.org; subscribe(); }
      else stopEvents();
      if (body.org) history.replaceState(null,"","/?"+new URLSearchParams({org:body.org,tab:body.tab}));
      prefs.setItem("org.lang",body.lang);
      prefs.setItem("org.dark",String(body.dark));
      return;
    }
    if (op==="copy") {
      await page.navigator.clipboard.writeText(body);
      return {status:200,data:{}};
    }
    if (op!=="api" || !/^\/v1\/(me$|orgs(\/|$))/.test(path) || /[\\?#]|\.\./.test(path)) throw Error("invalid_path");
    const url=path+(query?"?"+new URLSearchParams(Object.entries(query).filter(([,v])=>v!=="")):"");
    const old=current, epoch=generation;
    if (!old) return {status:401,data:{}};
    let sent=old.access_token;
    let r=await send(url,method,body,sent);
    if(r.status===401 && epoch===generation) {
      if(current===old) {
        refreshing ??= refresh(old).finally(()=>{refreshing=undefined});
        const failure = await refreshing;
        if (failure) return epoch===generation ? failure : undefined;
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
      return {status:r.status,data:{}};
    }
    const raw=await r.text();
    let data = {};
    if (raw) {
      try { data = JSON.parse(raw); }
      catch { data = {error:"invalid_response"}; if (r.ok) return {status:502,data}; }
    }
    return {status:r.status,data};
  };
}
