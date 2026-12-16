import subprocess, json, hashlib, os, stat
from pathlib import Path

proc = subprocess.Popen(["./driver"], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
count = 0

def call(op, args=None, data=None, *, error=False, queued=False):
    global count
    count += 1
    if data is None:
        Path("input").unlink(missing_ok=True)
    else:
        Path("input").write_bytes(data)
    mode = "async" if queued else "direct"
    proc.stdin.write(f"{op}\n{json.dumps(args or {})}\n{mode}\n".encode())
    proc.stdin.flush()
    err = proc.stdout.readline().strip()
    meta = proc.stdout.readline()
    n = int(proc.stdout.readline())
    body = proc.stdout.read(n)
    assert bool(err) == error, (op, args, err, meta)
    return (err.decode() if error else json.loads(meta)), body

def blob(b):
    return hashlib.sha1(b"blob %d\0" % len(b) + b).hexdigest()

def private(name):
    assert stat.S_IMODE(Path(name).stat().st_mode) == 0o600

raw = bytes(range(256)) * 1024
_, compressed = call("zstd.compress", {"window": 20}, raw, queued=True)
# A rejected window after a level change must invalidate the worker's cached parameters.
call("zstd.compress", {"level": 1, "window": 99}, raw, queued=True, error=True)
assert call("zstd.compress", {"window": 20}, raw, queued=True)[1] == compressed
assert call("zstd.compress", {"window": 20}, raw, queued=True)[1] == compressed
assert call("zstd.unpack", {"most": len(raw)}, compressed)[1] == raw
call("zstd.unpack", {"most": len(raw)-1}, compressed, error=True)
call("zstd.unpack", {"most": len(raw)}, compressed[:-1], error=True)
assert call("zstd.unpack", {"most": 2*len(raw)}, compressed*2)[1] == raw*2
for limit in (65536, 131072, 131073, len(raw)):
    h, _ = call("zstd.open", queued=True)
    out = b""
    for piece in (compressed[:2], compressed[2:] + compressed):
        while True:
            d, b = call("zstd.push", dict(h, chunk=limit, most=limit), piece, queued=True)
            assert len(b) <= limit
            out += b
            if not d["more"]:
                break
            piece = b""
    assert out == raw*2 and d["whole"]
    assert call("zstd.push", h, b"")[0] == {"whole": True}
    call("zstd.close", h)
h, _ = call("zstd.open")
assert not call("zstd.push", h, compressed[:-1])[0]["whole"]
call("zstd.close", h)
h, _ = call("zstd.open")
call("zstd.push", dict(h, chunk=0), compressed, error=True)
call("zstd.push", dict(h, most=3), compressed, error=True)
call("zstd.close", h)
h, _ = call("zstd.stream", {"level": 1})
_, first = call("zstd.push", h, raw)
_, last = call("zstd.push", dict(h, finish=True), b"")
assert call("zstd.unpack", {"most": len(raw)}, first+last)[1] == raw
call("zstd.close", h)
print("stream OK", flush=True)

h, _ = call("pack.open", queued=True)
def pack(*rows):
    return call("zstd.pack", dict(h, out="packed", pieces=rows), queued=True)[0]

def row(off, length):
    return ["file", off, length, len(raw), blob(raw), False]

Path("file").write_bytes(raw)
a = row(0, 65536)
b = row(65536, len(raw)-65536)
assert pack(a)["raw"] == pack(a)["raw"] == 65536
private("packed")
before = Path("packed").read_bytes()
assert pack(row(65537, 1)) == {"changed": 0}
assert Path("packed").read_bytes() == before
assert pack(b)["raw"] == pack(b)["raw"] == len(raw)-65536
assert call("zstd.unpack", {"most":len(raw)}, before+Path("packed").read_bytes())[1] == raw
Path("file").write_bytes(raw+b"x")
assert pack(a) == {"changed":0}
Path("file").write_bytes(raw[::-1])
assert pack(row(0,len(raw))) == {"changed":0}
Path("empty").touch()
assert pack(["empty",0,0,0,blob(b""),False])["raw"] == 0
os.symlink("file","link")
assert pack(["link",0,4,4,blob(b"file"),True])["raw"] == 4
assert pack(["link",0,4,4,blob(b"other"),True]) == {"changed":0}
assert pack(["link",0,4,len(raw),blob(raw),False]) == {"changed":0}
os.symlink(b"x\xff",b"lossy")
assert pack(["lossy",0,4,4,blob("x�".encode()),True])["raw"] == 4
Path("packed").unlink()
assert pack(a,["missing",0,2,2,"",False]) == {"changed":1}
assert not list(Path().glob("packed*"))
call("pack.close", h, queued=True)
call("zstd.pack", dict(h,out="packed",pieces=[]),error=True)
print("pack OK", flush=True)

def segments(src, dest, size, decode=False):
    return call("zstd.segments", dict(path=src, out=dest, segment=size, unzstd=decode))[0]["frames"]

assert segments("empty","archive",8)[0][1] == 0
assert call("zstd.check", {"path":"archive"})[0]["size"] == 0
assert "no zstd frame" in call("zstd.check", {"path":"empty"}, error=True)[0]
text = b"a\nbb\n1234567890\nz"
Path("plain").write_bytes(text)
rows = segments("plain","archive",8)
assert [n for _,n in rows] == [5,8,4], rows
assert segments("archive","repacked",8,True) == rows
private("archive")
packed = Path("archive").read_bytes()
assert packed[4] & 4
at = 0
frames = []
for length, size in rows:
    frames.append([at,length,size])
    at += length
assert at == len(packed)
args = dict(path="archive",frames=frames)
expected = dict(size=len(text),sha256=hashlib.sha256(text).hexdigest())
assert call("zstd.check", dict(args, same="plain", into="back"), queued=True)[0] == expected
private("back")
assert Path("back").read_bytes() == text
assert call("zstd.check", {"path":"archive"})[0] == expected
for other, why in [(text[:-1],"shortened"),(text+b"x","changed"),(text[::-1],"changed")]:
    Path("compare").write_bytes(other)
    assert call("zstd.check",dict(args,same="compare"))[0] == {"differs":why}
for extra, delta in [(1,0),(-1,0),(0,1),(-rows[0][0],0)]:
    call("zstd.check",dict(args,frames=[[0, rows[0][0]+extra,5+delta]]),error=True)
for bad in (packed[:-1], packed[:-1]+bytes([packed[-1]^1])):
    Path("archive").write_bytes(bad)
    call("zstd.check",args,error=True)
    call("zstd.check",{"path":"archive"},error=True)
# Reuse contexts after a checksum error. Cross the 1 MiB input boundary
# with a partial line and many frames in each input block.
big = (b"z"*1000 + b"\n")*2200
Path("big").write_bytes(big)
table = segments("big","big.zst",65536)
assert sum(n for _,n in table) == len(big)
assert all(n == 65065 for _,n in table[:-1])
assert segments("big.zst","again.zst",65536,True) == table
assert call("zstd.check",{"path":"again.zst","same":"big"})[0]["sha256"] == hashlib.sha256(big).hexdigest()
assert call("zstd.unpack",{"path":"again.zst","most":len(big)})[1] == big
_, empty = call("zstd.compress",{},b"")
assert call("zstd.unpack",{"most":0},empty)[1] == b""
assert not empty[4] & 4
call("zstd.unpack",{"most":0},compressed,error=True)
call("zstd.check",{"path":"archive","frames":[[1]]},error=True)
call("zstd.segments",{"path":"archive","out":"bad","unzstd":True,"segment":64},error=True)
proc.stdin.close()
assert proc.wait() == 0
print("archive OK,", count, "calls")
