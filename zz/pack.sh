# pack.sh <out>: r1 the current beta as it is, r2 the same with this change's installer and its two launcher programs; signed feeds
set -euo pipefail; O=$1; mkdir -p "$O"
curl -fsSL --retry 3 -o base.zip https://app.youdid.wtf/releases/beta/stillfail-station-win32-x64.zip
python3 - "$O" <<'P'
import zipfile,sys,hashlib
o=sys.argv[1]
def pack(out,build,ver,mine):
    z=zipfile.ZipFile('base.zip'); w=zipfile.ZipFile(f'{o}/{out}','w',zipfile.ZIP_DEFLATED,compresslevel=1)
    put={'BUILD':f'{build}\n'.encode(),'VERSION':(ver*20+'\n').encode()}; by={}
    if mine:
        for f in 'install.zh.ps1','install.en.ps1','stillfail.ps1': put['bin/'+f]=open('zz/ins/'+f,'rb').read()
        for f in 'stillfail-station.exe','stillfail-station-w.exe': by[f]=open('zz/'+f,'rb').read()
    seen=set()
    for i in z.infolist():
        k=i.filename.split('/',1)[1]; n=k.rsplit('/',1)[-1]
        if i.filename.endswith('/'): w.writestr(i,b''); continue
        d=z.read(i)
        if k=='BUILD': print('base build',d)
        if n in('stillfail-station.exe','stillfail-station-w.exe'): print(out,k,'was',hashlib.sha256(d).hexdigest()[:12],'is',hashlib.sha256(by.get(n,d)).hexdigest()[:12])
        if k in put: d=put[k]; seen.add(k)
        elif n in by: d=by[n]; seen.add(n)
        w.writestr(i.filename,d)
    assert seen==set(put)|set(by),(set(put)|set(by))-seen
    w.close(); print(out,build,ver)
pack('r1.zip',99001,'a1',False); pack('r2.zip',99002,'b2',True)
P
node scripts/release-sign.ts keygen k.pem | tee k.txt >/dev/null; grep -oE '[A-Za-z0-9+/]{43}=' k.txt | head -1 > "$O/key.txt"
for r in r1:99001 r2:99002; do env -u CI RELEASE_SIGNING_KEY="$(cat k.pem)" node scripts/release-sign.ts station "$O/${r%:*}.json" --build ${r#*:} --commit $(printf 'c%.0s' $(seq 40)) win32-x64="$O/${r%:*}.zip"; done
ls -la "$O"
