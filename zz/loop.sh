# loop.sh <station> <runner> <rounds a lane> <lanes>
set -u; mkdir -p log
for i in $(seq $4); do PORT0=$((47000+i*100)) node zz/kill.mjs "$1" "$2" "$3" > log/$i.txt 2>&1 & done; wait
cat log/*.txt | grep '^zzround' | sort | uniq -c | sed 's/^/TURNS /'
for c in opening again during; do echo "TURNS longest end of the turn after the agent may go on, $c: $(cat log/*.txt | grep "^zztook $c" | cut -d' ' -f3 | sort -n | tail -1) ms"; done
echo "TOTAL disk $(cat log/*.txt | grep -c 'disk I/O error') panic $(cat log/*.txt | grep -c 'pion panic') again $(cat log/*.txt | grep -c 'notes \["')"
for f in log/*.txt; do echo "=== $f"; grep -v '^zzround .* once$\|^zztook' $f | cut -c1-900 | head -60; done
