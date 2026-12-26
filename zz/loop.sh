# loop.sh <station> <runner> <rounds a lane> <lanes>
set -u; mkdir -p log
for i in $(seq $4); do PORT0=$((47000+i*100)) node zz/kill.mjs "$1" "$2" "$3" > log/$i.txt 2>&1 & done; wait
cat log/*.txt | grep '^zzround' | sort | uniq -c | sed 's/^/TURNS /'
for c in opening again during; do echo "TURNS longest end of the turn after the agent may go on, $c: $(cat log/*.txt | grep "^zztook $c" | cut -d' ' -f3 | sort -n | tail -1) ms"; done
echo "TOTAL disk $(cat log/*.txt | grep -c 'disk I/O error') panic $(cat log/*.txt | grep -c 'pion panic') again $(cat log/*.txt | grep -c 'notes \["')"
# every round that did not come out, with all its station said
for f in log/*.txt; do echo "=== $f"; awk -v F="$f" '/^zztook/{next} /^zzround /{ if ($0 !~ / once$/) { print "@@@@ " F " " $0; printf "%s", b; show=1 } else show=0; b=""; next } /WARN|index build|prefilter/{next} { if (show && /^  round/) { print substr($0,1,1500); show=0; next } b = b substr($0,1,420) "\n" }' $f; done | head -900
