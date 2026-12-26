# loop.sh <station> <runner> <seconds> <lanes>: the case again and again, <lanes> beside each other
set -u; S=$1; R=$2; T=$3; L=$4; d=pion/station-host/tests; mkdir -p log
python - <<'P'
s=open('pion/station-host/tests/windows_turns.mjs',encoding='utf-8').read()
a='let port = 47723;'; assert a in s; s=s.replace(a,'let port = Number(process.env.PORT0);')
a='for (const [name, run] of Object.entries(cases)) {\n  if (only && name !== only) continue;'; assert a in s
s=s.replace(a,'const until = Date.now() + Number(process.env.FOR) * 1000; let round = 0;\nwhile (Date.now() < until && !failed.length) for (const [name, run] of Object.entries(cases)) {\n  if (only && name !== only) continue;\n  round++; port = Number(process.env.PORT0);')
a='const dir = name.replaceAll(" ", "-");'; assert a in s; s=s.replace(a,'const dir = name.replaceAll(" ", "-") + "-" + round;')
a="    failed.push(name);\n"; assert a in s
s=s.replace(a,a+"""    // the same data again: does the next station stay up?
    for (let k = 1; k <= 1; k++) try {
      const again_ = await at.start(); const upAt = Date.now();
      const code = await Promise.race([again_.ended, new Promise((r) => setTimeout(() => r("up after 12 s"), 12000))]);
      console.log(`zzagain ${k}: ${JSON.stringify(code)} (${Date.now() - upAt} ms) turns ${JSON.stringify(at.turns())}`);
      if (typeof code === "string") { again_.child.kill("SIGKILL"); await again_.ended; }
    } catch (x) { console.log(`zzagain ${k}: ${x.message}`); }
""")
a="    await at.close();\n"; assert a in s
s=s.replace(a,"""    const rd = join(at.data, "run", "runners"); const files = async () => (await readdir(rd).catch(() => [])).join(" ");
    const was = await files(), asked = JSON.stringify(at.fixture.prompts), agents_ = JSON.stringify(at.fixture.all().map((p) => [p.kind, p.pid]));
    const zt = at.turns().find((t) => t.kind === "message"); console.log(`zzturn ${zt?.outcome ?? "open"} ${zt?.detail ?? ""}`);
    await at.close();
    const cp = join(at.data, "runner-copies");
    const still = [...processes(runner).values()].filter((p) => p.command.includes(root.slice(-6)) && p.command.includes("runner-copies"));
    if (still.length) { failed.push("left"); console.log(`zzleft ${JSON.stringify(still)}\\n  files before ${was}\\n  after ${await files()}\\n  prompts ${asked}\\n  agents ${agents_}\\n  turns ${JSON.stringify(at.turns())}`); for (const p of still) try { process.kill(p.pid, "SIGKILL"); } catch {} }
""")
s=s.replace("import { end, launcher, program, within }","import { end, launcher, processes, program, within }")
open('pion/station-host/tests/zz_turns.mjs','w',encoding='utf-8').write(s)
P
for i in $(seq $L); do
  ( end=$((SECONDS+T)); k=0; while [ $SECONDS -lt $end ]; do k=$((k+1)); FOR=$((end-SECONDS)) PORT0=$((47000+i*100)) node $d/zz_turns.mjs "$S" "$R" "$ONLY" > log/$i-$k.txt 2>&1; echo "lane $i run $k ended with $?" >> log/$i-$k.txt; done ) &
done; wait
echo "TOTAL ok $(cat log/*.txt | grep -c 'windows_turns: ok') failed $(cat log/*.txt | grep -c 'windows_turns: FAILED') panics $(cat log/*.txt | grep -c 'pion panic') left $(cat log/*.txt | grep -c '^zzleft')"
cat log/*.txt | grep '^zzturn' | sort | uniq -c | sed 's/^/TURNS /'
cat log/*.txt | grep 'windows_turns: FAILED' | cut -c1-220 | sed 's/host-turns-[A-Za-z0-9]*//g; s/[0-9][0-9]*/N/g' | sort | uniq -c | sed 's/^/TOTAL failures /'
for f in $(grep -l 'FAILED\|pion panic\|^zzleft' log/*.txt); do echo "=== $f"; grep -n 'FAILED\|panic\|zzlen' $f | head -5; grep -B45 -A8 -m1 'pion panic\|FAILED' $f | cut -c1-420; grep '^zzagain' $f | cut -c1-600; grep -A7 '^zzleft' $f | cut -c1-1500; grep '^zzstack' $f | cut -d' ' -f2 | python zz/sym.py syms.txt; done
