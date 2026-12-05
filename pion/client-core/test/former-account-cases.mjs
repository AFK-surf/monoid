import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

export function formerAccountCases(Core, Loopback, signedIn) {
  test("former account records and Rust history chunks survive an offline migration only once", async t => {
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
}
