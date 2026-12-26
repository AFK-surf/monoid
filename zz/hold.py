# both sides alike: with ZZ_HOLD=<ms> the station waits that long between writing a message to the runner and noting it
p='pion/station-host/host_sessions/src/runner.pion'; s=open(p).read()
for a,b in (('    write(prompt)?\n    if !input.report(Request::Written(','    write(prompt)?\n    zz_hold()\n    if !input.report(Request::Written('),('BatchReceipt::Wrote)',None)):
    assert s.count(a)==1,(a,s.count(a))
    if b: s=s.replace(a,b)
a='          write(line)?\n'; assert s.count(a)==1; s=s.replace(a,a+'          zz_hold()\n')
s+='''
fn zz_hold() -> Unit {
  match station_sys::env_get("ZZ_HOLD") {
    Some(v) => { let q : Channel[Bool] = Channel::new(1); let _ = q.recv_timeout(parse_pos_int(v).unwrap_or(0).to_int64()); () }
    None => ()
  }
}
'''
open(p,'w').write(s)
