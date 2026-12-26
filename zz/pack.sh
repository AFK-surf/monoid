# pack.sh <x64|arm64> <dir with the new programs> <out>: the releases and their signed feeds
set -euo pipefail; A=$1; N=$2; O=$3; mkdir -p "$O"
curl -fsSL --retry 3 -o "$O/old.zip" https://app.monoid.build/releases/stillfail-station-win32-$A.zip
curl -fsSL --retry 3 -o base.zip https://app.youdid.wtf/releases/beta/stillfail-station-win32-$A.zip
mkdir -p ins; node scripts/installers.ts ins win32-$A
python3 - "$N" "$O" <<'P'
import zipfile,sys
n,o=sys.argv[1:]
def pack(out,build,ver,mine):
    z=zipfile.ZipFile('base.zip'); w=zipfile.ZipFile(f'{o}/{out}','w',zipfile.ZIP_DEFLATED,compresslevel=1)
    put={'BUILD':f'{build}\n'.encode(),'VERSION':(ver*20+'\n').encode()}
    if mine: put.update({'bin/install.zh.ps1':open('ins/install.zh.ps1','rb').read(),'bin/install.en.ps1':open('ins/install.en.ps1','rb').read(),'bin/stillfail.ps1':open('bin/stillfail.ps1','rb').read(),'station/stillfail-station-pion.exe':open(f'{n}/stillfail-station-pion.exe','rb').read(),'station/stillfail-runner.exe':open(f'{n}/stillfail-runner.exe','rb').read(),'mesh/target/release/stillfail-station.exe':open(f'{n}/stillfail-station.exe','rb').read(),'mesh/target/release/stillfail-station-w.exe':open(f'{n}/stillfail-station-w.exe','rb').read()})
    seen=set()
    for i in z.infolist():
        k=i.filename.split('/',1)[1]
        if i.filename.endswith('/'): w.writestr(i,b''); continue
        if k in put: seen.add(k)
        w.writestr(i.filename,put.get(k,None) if k in put else z.read(i))
    assert seen==set(put),set(put)-seen
    w.close(); print(out,build,ver)
pack('r1.zip',99001,'a1',True); pack('r1m.zip',99001,'a1',False); pack('r2.zip',99002,'b2',True)
P
node scripts/release-sign.ts keygen k.pem | tee k.txt; grep -oE '[A-Za-z0-9+/]{43}=' k.txt | head -1 > "$O/key.txt"
for r in r1:99001 r1m:99001 r2:99002; do env -u CI RELEASE_SIGNING_KEY="$(cat k.pem)" node scripts/release-sign.ts station "$O/${r%:*}.json" --build ${r#*:} --commit $(printf 'c%.0s' $(seq 40)) win32-$A="$O/${r%:*}.zip"; done
head -c 300 "$O/r1.json"; echo; ls -la "$O"; cat "$O/key.txt"
