# says where a message is noted, taken up and read; for reading, never merged
d='pion/station-host/host_sessions/src/'
def edit(f,ps):
    s=open(d+f).read()
    for a,b in ps:
        assert s.count(a)==1,(f,s.count(a),a); s=s.replace(a,b)
    open(d+f,'w').write(s)
edit('written_marks.pion',[
 ('  let run = match owner.active.get(key) { Some(r) if r.turn == turn => r; _ => return false }\n  run.queue.asking = false\n',
  '  let run = match owner.active.get(key) { Some(r) if r.turn == turn => r; _ => { zz("told: turn not active"); return false } }\n  run.queue.asking = false\n  zz("told: written " + run.queue.written.length().to_string() + " seq " + run.queue.seq.to_string() + " marks " + marks)\n'),
 ('  should_deliver_after_turn_ack(db, owner, key, run)\n','  let more = should_deliver_after_turn_ack(db, owner, key, run)\n  zz("told end: written " + run.queue.written.length().to_string() + " seq " + run.queue.seq.to_string() + " more " + more.to_string())\n  more\n'),
 ('  link.attach_told(w, MARKS_TOLD_MS)?\n','  link.attach_told(w, MARKS_TOLD_MS)?\n  zz("asked: told " + link.told.to_string() + " queued " + (!link.queue.is_empty()).to_string() + " marks " + link.marks)\n'),
])
edit('runner.pion',[
 ('          if line == "" { awaiting_upto = seq;','          zz("inbox: seq " + seq.to_string() + " empty " + (line == "").to_string())\n          if line == "" { awaiting_upto = seq;'),
 ('          let upto = awaiting_upto\n','          let upto = awaiting_upto\n          zz("through " + upto.to_string() + " by " + head_chars(raw, 90))\n'),
 ('            if awaiting_upto < 0 || carried_ms >= 0L ||','            zz("result: awaiting " + awaiting_upto.to_string() + " carried " + carried_ms.to_string())\n            if awaiting_upto < 0 || carried_ms >= 0L ||'),
])
edit('batch_steer.pion',[
 ('  let q = r.queue\n  if !q.numbered || seq <= 0','  let q = r.queue\n  zz("receipt " + (match receipt { Wrote => "wrote"; Through => "through"; Echo => "echo"; Rejected => "rejected" }) + " seq " + seq.to_string() + " of " + q.seq.to_string() + " written " + q.written.length().to_string() + " pending " + r.pending.is_some().to_string())\n  if !q.numbered || seq <= 0'),
 ('  q.seq = seq\n  q.text = text\n','  q.seq = seq\n  q.text = text\n  zz("batch sent: seq " + seq.to_string() + " " + mark)\n'),
])
edit('written_steers.pion',[
 ('  let whose = [base_codec::json_str(key), base_codec::json_str(turn)]\n','  let whose = [base_codec::json_str(key), base_codec::json_str(turn)]\n  zz("back: turn " + turn + " undeliver " + undeliver.to_string() + " held " + held.to_string())\n'),
])
open(d+'runner.pion','a').write('\nfn zz(s : String) -> Unit { host_runtime::log_out("ZZ " + (clock_monotonic_us() / 1000L).to_string() + " " + s + "\\n") }\n')
