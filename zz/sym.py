import sys,bisect
a=[];n=[]
for l in open(sys.argv[1]):
    f=l.split()
    if len(f)>=3 and f[1] in 'tT': a.append(int(f[0],16)); n.append(f[2])
base=0
for want in (0x140000000,0x400000,0x180000000):
    if a and a[len(a)//2]>=want: base=want; break
for l in sys.stdin:
    v=int(l,16)+base; i=bisect.bisect_right(a,v)-1
    print('   ',l.strip(),n[i]+'+'+hex(v-a[i]) if i>=0 else '?')
