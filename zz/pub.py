import sys,struct,re
b=open(sys.argv[1],'rb').read(); pe=struct.unpack_from('<I',b,60)[0]
n=struct.unpack_from('<H',b,pe+6)[0]; o=struct.unpack_from('<H',b,pe+20)[0]
rva=[struct.unpack_from('<I',b,pe+24+o+40*i+12)[0] for i in range(n)]
out=set(); name=None
for l in sys.stdin:
    m=re.search(r'S_(?:PUB32|GPROC32|LPROC32|GPROC32_ID|LPROC32_ID|PROCREF|LPROCREF).*?`(.*)`',l)
    if m: name=m.group(1); continue
    m=re.search(r'addr = ([0-9a-fA-F]+):(\d+)',l)
    if m and name:
        i=int(m.group(1))-1
        if 0<=i<n: out.add((rva[i]+int(m.group(2)),name))
        name=None
for a,x in sorted(out): print('%016x T %s'%(a,x))
