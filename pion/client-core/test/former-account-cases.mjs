import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

export function formerAccountCases(Core, Loopback, signedIn, untilFile) {
  const imported = (dir, sub, core) => untilFile(
    path.join(dir, encodeURIComponent("former-imported/account-" + sub)),
    text => JSON.parse(text).kind === "imported", core,
  );
  test("former account records and Rust history chunks survive an offline migration only once", { timeout: 40_000 }, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "former-accounts-"));
    const processes = [];
    t.after(async () => {
      await Promise.all(processes.map(p => p.stop()));
      fs.rmSync(dir, { recursive: true, force: true });
    });
    signedIn(dir, new Loopback());
    const accounts = JSON.parse(fs.readFileSync(path.join(dir, "accounts")));
    accounts.push({ ...accounts[0], sub: "second", email: "second@example.com" });
    const save = (key, val) => fs.writeFileSync(path.join(dir, encodeURIComponent(key)), JSON.stringify(val));
    save("accounts", accounts);
    const source = new DatabaseSync(path.join(dir, "core.db"));
    source.exec("CREATE TABLE records (tbl TEXT, key TEXT, value BLOB, PRIMARY KEY(tbl,key))");
    const insert = source.prepare("INSERT INTO records VALUES (?,?,?)");
    const put = (tbl, key, value) => insert.run(tbl, key, Buffer.from(JSON.stringify(value)));
    const key = (...parts) => parts.join("\x01");
    try {
      put("me", "u-live", { workspaces: [{id:"w1"}] });
      put("me", "second", { workspaces: [{id:"w1"},{id:"w2"}] });
      for (const [station, ids] of [["w1/a", ["b","a"]], ["w2/b", ["z"]]]) {
        const ws = station.split("/")[0];
        put("workspace", ws, { id: ws, stations: [] });
        put("list", key("row",station), ids);
        for (const id of ids) put("row", key(station,id), { id, title:id });
      }
      put("confirmed", key("list","row","w1/a"), 1234);
      put("draft", key("w1/a","new"), {text:"half written"});
      put("choice", "ws:w1:last", "a");
      put("prefs", "device", { appearance:"dark" });
      for (let n=1; n<=130; n++) put("entry", key("w1/a",7,String(n).padStart(12,"0")), {n});
      put("transcript", key("w1/a","s","000000000000"), {kind:"former"});
    } finally { source.close(); }
    const thread = "thread/w1/a/7", broken = "thread/w1/a/8", transcript = "transcript/w1/a/s";
    save("kept", Object.fromEntries([thread,broken,transcript].map(k => [k,{station:"w1/a"}])));
    save(thread + "/meta",{first:250,last:300});
    save(thread + "/0",Array.from({length:7},(_,i)=>({n:i+250})));
    save(thread + "/1",Array.from({length:44},(_,i)=>({n:i+257})));
    save(broken + "/meta",{first:1,last:2});
    save(broken + "/0",[{n:1},{n:5}]);
    save(transcript + "/meta",{first:0,last:2});
    save(transcript + "/0",[{kind:"user"},{kind:"assistant"},{kind:"result"}]);
    const boot = async () => {
      const p = new Core(dir,"");
      processes.push(p);
      const frame = await p.waitFor(m => m.auth || m.fatal);
      assert.ok(frame.auth, JSON.stringify(frame));
      return p;
    };
    const close = async p => { p.proc.stdin.end(); await p.exited; };
    const check = (sub, examine) => {
      const db = new DatabaseSync(path.join(dir,"databases","account-" + sub + ".db"), {readOnly:false});
      try { examine(db); } finally { db.close(); }
    };
    const p = await boot();
    await p.call(1,"account.switch",{account:"second"});
    await Promise.all(["u-live","second"].map(sub => imported(dir,sub,p)));
    await close(p);
    check("u-live", db => {
      assert.deepEqual(db.prepare("SELECT id FROM chat ORDER BY ord").all().map(r=>r.id),["b","a"]);
      assert.equal(db.prepare("SELECT confirmed FROM list WHERE list='chats'").get()?.confirmed,1234);
      assert.equal(db.prepare("SELECT json FROM draft").get()?.json,'{"text":"half written"}');
      assert.equal(db.prepare("SELECT json FROM workspace_pref WHERE key='choice:last'").get()?.json,'"a"');
      assert.equal(db.prepare("SELECT count(*) n FROM entry WHERE thread=7").get().n,181);
      assert.equal(db.prepare("SELECT count(*) n FROM entry WHERE thread=8").get().n,0);
      assert.deepEqual(db.prepare("SELECT json FROM transcript ORDER BY i").all().map(r=>JSON.parse(r.json).kind),["former","assistant","result"]);
      assert.equal(db.prepare("SELECT value FROM meta WHERE key='imported'").get()?.value,"former records");
      db.exec("DELETE FROM chat WHERE id='b'");
    });
    check("second", db => assert.deepEqual(db.prepare("SELECT id FROM chat").all().map(r=>r.id),["z"]));
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir,encodeURIComponent("device/prefs")))).device.appearance,"dark");
    await close(await boot());
    check("u-live", db => assert.equal(db.prepare("SELECT count(*) n FROM chat").get().n,1));
    assert.ok(fs.existsSync(path.join(dir,encodeURIComponent(thread + "/0"))));
  });
  test("sign-out, password sign-in and cold open keep a former account's records deleted", {timeout: 40_000}, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(),"former-signed-out-"));
    const cloud = await new Loopback().listen();
    const account = { email:"lin@example.com", name:"Lin", password:"example-password-012345" };
    cloud.passwordAccounts = [account];
    const procs = [];
    t.after(async () => {
      await Promise.all(procs.map(p => p.stop()));
      await cloud.close();
      fs.rmSync(dir,{recursive:true,force:true});
    });
    const boot = async origin => {
      const p = new Core(dir,origin);
      procs.push(p);
      assert.ok((await p.waitFor(m => m.auth || m.fatal)).auth);
      return p;
    };
    const close = async p => { p.proc.stdin.end(); await p.exited; };
    const login = p => p.call(1,"auth.password",{email:account.email,password:account.password});
    const first = await boot(cloud.origin);
    const sub = (await login(first)).ok.account.sub;
    await close(first);
    const source = new DatabaseSync(path.join(dir,"core.db"));
    const ws = "old-workspace";
    const st = ws + "/st";
    try {
      source.exec("CREATE TABLE records(tbl TEXT,key TEXT,value BLOB,PRIMARY KEY(tbl,key))");
      const put = source.prepare("INSERT INTO records VALUES(?,?,?)");
      for (const [tbl,key,v] of [
        ["me",sub,{sub,workspaces:[{id:ws}]}],["workspace",ws,{id:ws,stations:[]}],
        ["draft",st+"\x01c",{text:"former"}],["outbox",st+"\x017",{text:"former"}],
        ["pending",st+"\x01p",{text:"former"}],
      ]) put.run(tbl,key,Buffer.from(JSON.stringify(v)));
    } finally { source.close(); }
    const old = await boot("");
    const files = fs.readdirSync(path.join(dir,"databases")).filter(f => /^account-.*\.db$/.test(f));
    assert.equal(files.length,1);
    const file = path.join(dir,"databases",files[0]);
    const counts = () => {
      const db = new DatabaseSync(file,{readOnly:true});
      try {
        return ["workspace","draft","outbox","pending"].map(tbl => db.prepare("SELECT count(*) n FROM " + tbl + " WHERE " + (tbl==="workspace"?"id":"station")+"=?").get(tbl==="workspace"?ws:st).n);
      } finally { db.close(); }
    };
    await imported(dir,files[0].slice("account-".length,-3),old);
    await close(old);
    assert.deepEqual(counts(),[1,1,1,1]);
    // Keep live membership reconciliation from removing the fixture workspace during sign-out.
    cloud.cloudDown = true;
    const signingOut = await boot(cloud.origin);
    const guard = path.join(dir,encodeURIComponent("former-imported/" + files[0].slice(0,-3)));
    fs.unlinkSync(guard);
    fs.mkdirSync(guard);
    assert.ok(!(await signingOut.call(2,"auth.signOut",{account:sub})).error);
    await close(signingOut);
    const choice = () => JSON.parse(fs.readFileSync(path.join(dir,encodeURIComponent("device/choice"))));
    assert.ok(choice().pendingAccountPurges.includes(sub));
    assert.deepEqual(counts(),[1,1,1,1]);
    fs.rmdirSync(guard);
    cloud.cloudDown = false;
    const again = await boot(cloud.origin);
    assert.equal((await login(again)).ok?.account?.sub,sub);
    await close(again);
    await close(await boot(""));
    assert.equal(JSON.parse(fs.readFileSync(guard)).kind,"signed_out");
    assert.ok(!(choice().pendingAccountPurges ?? []).includes(sub));
    assert.ok(fs.existsSync(path.join(dir,"core.db")));
    assert.deepEqual(counts(),[0,0,0,0]);
    const db = new DatabaseSync(file,{readOnly:true});
    try { assert.ok(!db.prepare("SELECT json FROM account_doc WHERE name='me'").get()?.json.includes(ws)); }
    finally { db.close(); }
  });

}
