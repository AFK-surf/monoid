# the host's build with a runtime that says the length and the stack's code addresses as it panics, its symbols kept
import re
p='pion/station-host/scripts/build.sh'; s=open(p).read()
a='"${cc[@]}" -std=c11 -O2 -g0 "${cc_extra[@]}" ${rt_extra[@]+"${rt_extra[@]}"} -I"$PION_RT_DIR" -c "$PION_RT_DIR/pion_rt.c" -o "$work/pion_rt.o"'
assert a in s
s=s.replace(a,'cp -r "$PION_RT_DIR" "$work/rt"; chmod -R u+w "$work/rt"; python3 "$ROOT/zz/rt.py" "$work/rt/pion_rt.c"\n'+a.replace('$PION_RT_DIR','$work/rt'))
b='-Wl,--stack,16777216 -s)'; assert b in s; s=s.replace(b,'-Wl,--stack,16777216 -g)')
c='"$HOST_DIR/host_main"\n'; assert c in s
open(p,'w').write(s)
