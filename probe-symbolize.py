# Map each "<module>+0x<off>" / "<module>!sym+0x<off>" frame of cdb's text to the nearest symbol of an lld-link /MAP.
import re, sys, bisect
mp, txt, exp_rva = sys.argv[1], sys.argv[2], int(sys.argv[3], 16)
syms = []
for line in open(mp, errors='replace'):
    m = re.match(r'^\s*([0-9a-fA-F]{8,16})\s+([0-9a-fA-F]+)\s+\d+\s+(.*)$', line)
    if not m: continue
    name = m.group(3).split()[-1] if m.group(3).split() else ''
    if not name or name.endswith(('.obj', '.o', '.lib', '.a', ')')) or name.startswith('.'): continue
    syms.append((int(m.group(1), 16) - 0x140000000, name))
syms.sort()
addrs = [a for a, _ in syms]
def name(rva):
    i = bisect.bisect_right(addrs, rva) - 1
    return '%s+%#x' % (syms[i][1], rva - syms[i][0]) if i >= 0 else '?'
def sub(m):
    mod, sym, off = m.group(1), m.group(2), int(m.group(3), 16)
    rva = off + (exp_rva if sym else 0)
    return '%s!%s' % (mod, name(rva))
for line in open(txt, errors='replace'):
    print(re.sub(r'\b(stillfail)(?:!(mb_host_app_calls))?\+0x([0-9a-f]+)', sub, line.rstrip()))
