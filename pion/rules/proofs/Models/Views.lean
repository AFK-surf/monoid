/- Models of functions of the package `views`, kept by hand. -/
import Aeneas
import PionLean
import Pt.Views
open Aeneas Aeneas.Std Result ControlFlow Error Pion
set_option linter.dupNamespace false
set_option linter.unusedVariables false
set_option maxHeartbeats 1000000
set_option maxRecDepth 2048

namespace views

abbrev _root_.Pt.views.ByteRange.start := @_root_.Pt.views.ByteRange.start_
/-- Pion `views::ByteRange`. -/
abbrev ByteRange := _root_.Pt.views.ByteRange
@[match_pattern] abbrev ByteRange.mk := @_root_.Pt.views.ByteRange.mk

/-- `fn:views::role_rank` -/
def role_rank (r : _root_.String) :
    _root_.Aeneas.Std.Result _root_.Aeneas.Std.I32 := do
  _root_.Aeneas.Std.Result.ok (if r = "viewer" then 0#i32 else (if r = "member" then 1#i32 else (if r = "admin" then 2#i32 else (if r = "owner" then 3#i32 else (-1)#i32))))

/-- `fn:views::lower_role_av` -/
def lower_role_av (a : _root_.String) (b : _root_.String) :
    _root_.Aeneas.Std.Result _root_.String := do
  let __t ← _root_.views.role_rank a
  let __t_1 ← _root_.views.role_rank b
  _root_.Aeneas.Std.Result.ok (if __t <= __t_1 then a else b)

/-- `fn:views::admit_member_role` -/
def admit_member_role (noted_role : (_root_.Option _root_.String)) (cloud_role : _root_.String) :
    _root_.Aeneas.Std.Result (_root_.Option _root_.String) := do
  let __t ← _root_.views.role_rank cloud_role
  if __t < 0#i32 then
    _root_.Aeneas.Std.Result.ok (_root_.Option.none : (_root_.Option _root_.String))
  else
    let __s : (_root_.Sum (_root_.Option _root_.String) _root_.String) ← do
      match noted_role with
      | .some r =>
        let __t_2 ← _root_.views.role_rank r
        if __t_2 >= 0#i32 then
          _root_.Aeneas.Std.Result.ok (.inr r)
        else
          _root_.Aeneas.Std.Result.ok (.inl (_root_.Option.none : (_root_.Option _root_.String)))
      | .none =>
        _root_.Aeneas.Std.Result.ok (.inr "member")
    match __s with
    | .inl __r => _root_.Aeneas.Std.Result.ok __r
    | .inr base =>
      let __t_4 ← _root_.views.lower_role_av base cloud_role
      _root_.Aeneas.Std.Result.ok (_root_.Option.some __t_4 : (_root_.Option _root_.String))

/-- `fn:views::admit_member_role_by_actor` -/
def admit_member_role_by_actor (actor_role : _root_.String) (noted_role : (_root_.Option _root_.String)) (existing_role : (_root_.Option _root_.String)) (cloud_role : _root_.String) :
    _root_.Aeneas.Std.Result (_root_.Option _root_.String) := do
  if ((actor_role != "owner") && (actor_role != "admin")) then
    _root_.Aeneas.Std.Result.ok (_root_.Option.none : (_root_.Option _root_.String))
  else
    let __t ← _root_.views.role_rank cloud_role
    if __t < 0#i32 then
      _root_.Aeneas.Std.Result.ok (_root_.Option.none : (_root_.Option _root_.String))
    else
      if ((actor_role == "admin") && (cloud_role == "owner")) then
        _root_.Aeneas.Std.Result.ok (_root_.Option.none : (_root_.Option _root_.String))
      else
        let __s : (_root_.Sum (_root_.Option _root_.String) _root_.Unit) ← do
          match existing_role with
          | .some er =>
            if ((actor_role == "admin") && (er == "owner")) then
              _root_.Aeneas.Std.Result.ok (.inl (_root_.Option.none : (_root_.Option _root_.String)))
            else
              _root_.Aeneas.Std.Result.ok (.inr ())
          | .none =>
            _root_.Aeneas.Std.Result.ok (.inr ())
        match __s with
        | .inl __r => _root_.Aeneas.Std.Result.ok __r
        | .inr () =>
          let __s1 : (_root_.Sum (_root_.Option _root_.String) _root_.Unit) ← do
            match noted_role with
            | .some nr =>
              let __t_1 ← _root_.views.role_rank nr
              if __t_1 < 0#i32 then
                _root_.Aeneas.Std.Result.ok (.inl (_root_.Option.none : (_root_.Option _root_.String)))
              else
                if ((actor_role == "admin") && (nr == "owner")) then
                  _root_.Aeneas.Std.Result.ok (.inl (_root_.Option.none : (_root_.Option _root_.String)))
                else
                  _root_.Aeneas.Std.Result.ok (.inr ())
            | .none =>
              _root_.Aeneas.Std.Result.ok (.inr ())
          match __s1 with
          | .inl __r1 => _root_.Aeneas.Std.Result.ok __r1
          | .inr () =>
            let chosen ← do
              match noted_role with
              | .some nr_1 =>
                _root_.Aeneas.Std.Result.ok nr_1
              | .none =>
                match existing_role with
                | .some er_1 =>
                  let __t_4 ← _root_.views.role_rank er_1
                  _root_.Aeneas.Std.Result.ok (if __t_4 >= 0#i32 then er_1 else "member")
                | .none =>
                  _root_.Aeneas.Std.Result.ok "member"
            let final_role ← _root_.views.lower_role_av chosen cloud_role
            if ((actor_role == "admin") && (final_role == "owner")) then
              _root_.Aeneas.Std.Result.ok (_root_.Option.none : (_root_.Option _root_.String))
            else
              _root_.Aeneas.Std.Result.ok (_root_.Option.some final_role : (_root_.Option _root_.String))

/-- `fn:views::ByteRange::new` -/
def ByteRange.new (start : _root_.Aeneas.Std.I64) («end» : _root_.Aeneas.Std.I64) :
    _root_.Aeneas.Std.Result _root_.views.ByteRange := do
  _root_.Aeneas.Std.Result.ok (_root_.views.ByteRange.mk start «end»)

/-- `fn:views::ByteRange::len` -/
def ByteRange.len (self : _root_.views.ByteRange) :
    _root_.Aeneas.Std.Result _root_.Aeneas.Std.I64 := do
  _root_.Aeneas.Std.Result.ok (if self.«end» > self.start then (_root_.Pion.I64.sub self.«end» self.start) else (_root_.Pion.I32.to_int64 0#i32))

/-- `fn:views::ByteRange::overlaps` -/
def ByteRange.overlaps (self : _root_.views.ByteRange) (other : _root_.views.ByteRange) :
    _root_.Aeneas.Std.Result _root_.Bool := do
  _root_.Aeneas.Std.Result.ok ((_root_.Decidable.decide (self.start < other.«end»)) && (_root_.Decidable.decide (other.start < self.«end»)))

def merge_ranges_loop0.body (__t_1 : _root_.Aeneas.Std.I32) (ranges : (_root_.Pion.Array _root_.views.ByteRange)) (i : _root_.Aeneas.Std.I32) (valid : (_root_.Pion.Array _root_.views.ByteRange)) :
    _root_.Aeneas.Std.Result (_root_.Aeneas.Std.ControlFlow (_root_.Aeneas.Std.I32 × (_root_.Pion.Array _root_.views.ByteRange)) (_root_.Aeneas.Std.I32 × (_root_.Pion.Array _root_.views.ByteRange))) := do
  if i < __t_1 then
    let r ← _root_.Pion.Array.get ranges i
    let valid1 ← do
      if r.«end» > r.start then
        let valid2 := (_root_.Pion.Array.push valid r)
        _root_.Aeneas.Std.Result.ok valid2
      else
        _root_.Aeneas.Std.Result.ok valid
    let i1 := (_root_.Pion.I32.add i 1#i32)
    _root_.Aeneas.Std.Result.ok (_root_.Aeneas.Std.ControlFlow.cont (i1, valid1))
  else
    _root_.Aeneas.Std.Result.ok (_root_.Aeneas.Std.ControlFlow.done (i, valid))

def merge_ranges_loop0 (__t_1 : _root_.Aeneas.Std.I32) (ranges : (_root_.Pion.Array _root_.views.ByteRange)) (i : _root_.Aeneas.Std.I32) (valid : (_root_.Pion.Array _root_.views.ByteRange)) :
    _root_.Aeneas.Std.Result (_root_.Aeneas.Std.I32 × (_root_.Pion.Array _root_.views.ByteRange)) :=
  _root_.Aeneas.Std.loop (fun (i, valid) => _root_.views.merge_ranges_loop0.body __t_1 ranges i valid) (i, valid)

def merge_ranges_loop2.body (cur : _root_.views.ByteRange) (j : _root_.Aeneas.Std.I32) (valid : (_root_.Pion.Array _root_.views.ByteRange)) :
    _root_.Aeneas.Std.Result (_root_.Aeneas.Std.ControlFlow (_root_.Aeneas.Std.I32 × (_root_.Pion.Array _root_.views.ByteRange)) (_root_.Aeneas.Std.I32 × (_root_.Pion.Array _root_.views.ByteRange))) := do
  let __t_12 ← do
    if j >= 0#i32 then
      let __t_7 ← _root_.Pion.Array.get valid j
      if __t_7.start > cur.start then
        _root_.Aeneas.Std.Result.ok _root_.Bool.true
      else
        let __t_8 ← _root_.Pion.Array.get valid j
        if __t_8.start = cur.start then
          let __t_9 ← _root_.Pion.Array.get valid j
          _root_.Aeneas.Std.Result.ok (_root_.Decidable.decide (__t_9.«end» > cur.«end»))
        else
          _root_.Aeneas.Std.Result.ok _root_.Bool.false
    else
      _root_.Aeneas.Std.Result.ok _root_.Bool.false
  if __t_12 then
    let __t_13 := (_root_.Pion.I32.add j 1#i32)
    let __t_14 ← _root_.Pion.Array.get valid j
    let valid1 ← _root_.Pion.Array.set valid __t_13 __t_14
    let j1 := (_root_.Pion.I32.sub j 1#i32)
    _root_.Aeneas.Std.Result.ok (_root_.Aeneas.Std.ControlFlow.cont (j1, valid1))
  else
    _root_.Aeneas.Std.Result.ok (_root_.Aeneas.Std.ControlFlow.done (j, valid))

def merge_ranges_loop2 (cur : _root_.views.ByteRange) (j : _root_.Aeneas.Std.I32) (valid : (_root_.Pion.Array _root_.views.ByteRange)) :
    _root_.Aeneas.Std.Result (_root_.Aeneas.Std.I32 × (_root_.Pion.Array _root_.views.ByteRange)) :=
  _root_.Aeneas.Std.loop (fun (j, valid) => _root_.views.merge_ranges_loop2.body cur j valid) (j, valid)

def merge_ranges_loop1.body (__t_5 : _root_.Aeneas.Std.I32) (i_1 : _root_.Aeneas.Std.I32) (valid : (_root_.Pion.Array _root_.views.ByteRange)) :
    _root_.Aeneas.Std.Result (_root_.Aeneas.Std.ControlFlow (_root_.Aeneas.Std.I32 × (_root_.Pion.Array _root_.views.ByteRange)) (_root_.Aeneas.Std.I32 × (_root_.Pion.Array _root_.views.ByteRange))) := do
  if i_1 < __t_5 then
    let cur ← _root_.Pion.Array.get valid i_1
    let j := (_root_.Pion.I32.sub i_1 1#i32)
    let (j1, valid1) ← _root_.views.merge_ranges_loop2 cur j valid
    let __t_16 := (_root_.Pion.I32.add j1 1#i32)
    let valid2 ← _root_.Pion.Array.set valid1 __t_16 cur
    let i_11 := (_root_.Pion.I32.add i_1 1#i32)
    _root_.Aeneas.Std.Result.ok (_root_.Aeneas.Std.ControlFlow.cont (i_11, valid2))
  else
    _root_.Aeneas.Std.Result.ok (_root_.Aeneas.Std.ControlFlow.done (i_1, valid))

def merge_ranges_loop1 (__t_5 : _root_.Aeneas.Std.I32) (i_1 : _root_.Aeneas.Std.I32) (valid : (_root_.Pion.Array _root_.views.ByteRange)) :
    _root_.Aeneas.Std.Result (_root_.Aeneas.Std.I32 × (_root_.Pion.Array _root_.views.ByteRange)) :=
  _root_.Aeneas.Std.loop (fun (i_1, valid) => _root_.views.merge_ranges_loop1.body __t_5 i_1 valid) (i_1, valid)

def merge_ranges_loop3.body (__t_20 : _root_.Aeneas.Std.I32) (valid : (_root_.Pion.Array _root_.views.ByteRange)) (i_2 : _root_.Aeneas.Std.I32) (out : (_root_.Pion.Array _root_.views.ByteRange)) :
    _root_.Aeneas.Std.Result (_root_.Aeneas.Std.ControlFlow (_root_.Aeneas.Std.I32 × (_root_.Pion.Array _root_.views.ByteRange)) (_root_.Aeneas.Std.I32 × (_root_.Pion.Array _root_.views.ByteRange))) := do
  if i_2 < __t_20 then
    let cur_1 ← _root_.Pion.Array.get valid i_2
    let __t_22 ← _root_.Pion.Array.length out
    let last_idx := (_root_.Pion.I32.sub __t_22 1#i32)
    let last ← _root_.Pion.Array.get out last_idx
    let out1 ← do
      if cur_1.start <= last.«end» then
        let next_end := (if cur_1.«end» > last.«end» then cur_1.«end» else last.«end»)
        let __t_24 := last_idx
        let out2 ← _root_.Pion.Array.set out __t_24 (_root_.views.ByteRange.mk last.start next_end)
        _root_.Aeneas.Std.Result.ok out2
      else
        let out3 := (_root_.Pion.Array.push out cur_1)
        _root_.Aeneas.Std.Result.ok out3
    let i_21 := (_root_.Pion.I32.add i_2 1#i32)
    _root_.Aeneas.Std.Result.ok (_root_.Aeneas.Std.ControlFlow.cont (i_21, out1))
  else
    _root_.Aeneas.Std.Result.ok (_root_.Aeneas.Std.ControlFlow.done (i_2, out))

def merge_ranges_loop3 (__t_20 : _root_.Aeneas.Std.I32) (valid : (_root_.Pion.Array _root_.views.ByteRange)) (i_2 : _root_.Aeneas.Std.I32) (out : (_root_.Pion.Array _root_.views.ByteRange)) :
    _root_.Aeneas.Std.Result (_root_.Aeneas.Std.I32 × (_root_.Pion.Array _root_.views.ByteRange)) :=
  _root_.Aeneas.Std.loop (fun (i_2, out) => _root_.views.merge_ranges_loop3.body __t_20 valid i_2 out) (i_2, out)

/-- `fn:views::merge_ranges` -/
def merge_ranges (ranges : (_root_.Pion.Array _root_.views.ByteRange)) :
    _root_.Aeneas.Std.Result (_root_.Pion.Array _root_.views.ByteRange) := do
  let valid := (_root_.Pion.Array.ofList [] : (_root_.Pion.Array _root_.views.ByteRange))
  let __t ← _root_.Pion.Array.length ranges
  let __t_1 := __t
  let i := 0#i32
  let (i1, valid1) ← _root_.views.merge_ranges_loop0 __t_1 ranges i valid
  let __t_3 ← _root_.Pion.Array.length valid1
  if __t_3 <= 1#i32 then
    _root_.Aeneas.Std.Result.ok valid1
  else
    let __t_4 ← _root_.Pion.Array.length valid1
    let __t_5 := __t_4
    let i_1 := 1#i32
    let (i_11, valid2) ← _root_.views.merge_ranges_loop1 __t_5 i_1 valid1
    let __t_18 ← _root_.Pion.Array.get valid2 0#i32
    let out := (_root_.Pion.Array.ofList [__t_18] : (_root_.Pion.Array _root_.views.ByteRange))
    let __t_19 ← _root_.Pion.Array.length valid2
    let __t_20 := __t_19
    let i_2 := 1#i32
    let (i_21, out1) ← _root_.views.merge_ranges_loop3 __t_20 valid2 i_2 out
    _root_.Aeneas.Std.Result.ok out1

def missing_ranges_loop0.body (__t_2 : _root_.Aeneas.Std.I32) (merged : (_root_.Pion.Array _root_.views.ByteRange)) (want : _root_.views.ByteRange) (i : _root_.Aeneas.Std.I32) (cursor : _root_.Aeneas.Std.I64) (out : (_root_.Pion.Array _root_.views.ByteRange)) :
    _root_.Aeneas.Std.Result (_root_.Aeneas.Std.ControlFlow (_root_.Aeneas.Std.I32 × _root_.Aeneas.Std.I64 × (_root_.Pion.Array _root_.views.ByteRange)) (_root_.Aeneas.Std.I32 × _root_.Aeneas.Std.I64 × (_root_.Pion.Array _root_.views.ByteRange))) := do
  if i < __t_2 then
    let c ← _root_.Pion.Array.get merged i
    if c.«end» <= cursor then
      let i1 := (_root_.Pion.I32.add i 1#i32)
      _root_.Aeneas.Std.Result.ok (_root_.Aeneas.Std.ControlFlow.cont (i1, cursor, out))
    else
      if c.start >= want.«end» then
        _root_.Aeneas.Std.Result.ok (_root_.Aeneas.Std.ControlFlow.done (i, cursor, out))
      else
        let out1 ← do
          if c.start > cursor then
            let out2 := (_root_.Pion.Array.push out (_root_.views.ByteRange.mk cursor c.start))
            _root_.Aeneas.Std.Result.ok out2
          else
            _root_.Aeneas.Std.Result.ok out
        let cursor1 ← do
          if c.«end» > cursor then
            let cursor2 := c.«end»
            _root_.Aeneas.Std.Result.ok cursor2
          else
            _root_.Aeneas.Std.Result.ok cursor
        if cursor1 >= want.«end» then
          _root_.Aeneas.Std.Result.ok (_root_.Aeneas.Std.ControlFlow.done (i, cursor1, out1))
        else
          let i2 := (_root_.Pion.I32.add i 1#i32)
          _root_.Aeneas.Std.Result.ok (_root_.Aeneas.Std.ControlFlow.cont (i2, cursor1, out1))
  else
    _root_.Aeneas.Std.Result.ok (_root_.Aeneas.Std.ControlFlow.done (i, cursor, out))

def missing_ranges_loop0 (__t_2 : _root_.Aeneas.Std.I32) (merged : (_root_.Pion.Array _root_.views.ByteRange)) (want : _root_.views.ByteRange) (i : _root_.Aeneas.Std.I32) (cursor : _root_.Aeneas.Std.I64) (out : (_root_.Pion.Array _root_.views.ByteRange)) :
    _root_.Aeneas.Std.Result (_root_.Aeneas.Std.I32 × _root_.Aeneas.Std.I64 × (_root_.Pion.Array _root_.views.ByteRange)) :=
  _root_.Aeneas.Std.loop (fun (i, cursor, out) => _root_.views.missing_ranges_loop0.body __t_2 merged want i cursor out) (i, cursor, out)

/-- `fn:views::missing_ranges` -/
def missing_ranges (want : _root_.views.ByteRange) (covered : (_root_.Pion.Array _root_.views.ByteRange)) :
    _root_.Aeneas.Std.Result (_root_.Pion.Array _root_.views.ByteRange) := do
  if want.«end» <= want.start then
    _root_.Aeneas.Std.Result.ok (_root_.Pion.Array.ofList [] : (_root_.Pion.Array _root_.views.ByteRange))
  else
    let merged ← _root_.views.merge_ranges covered
    let out := (_root_.Pion.Array.ofList [] : (_root_.Pion.Array _root_.views.ByteRange))
    let cursor := want.start
    let __t_1 ← _root_.Pion.Array.length merged
    let __t_2 := __t_1
    let i := 0#i32
    let (i1, cursor1, out1) ← _root_.views.missing_ranges_loop0 __t_2 merged want i cursor out
    if cursor1 < want.«end» then
      let out2 := (_root_.Pion.Array.push out1 (_root_.views.ByteRange.mk cursor1 want.«end»))
      _root_.Aeneas.Std.Result.ok out2
    else
      _root_.Aeneas.Std.Result.ok out1

/-- `fn:views::scope_rank_vc` -/
def scope_rank_vc (s : _root_.String) :
    _root_.Aeneas.Std.Result _root_.Aeneas.Std.I32 := do
  _root_.Aeneas.Std.Result.ok (if s = "once" then 0#i32 else (if s = "hour" then 1#i32 else (if s = "chat" then 2#i32 else (-1)#i32)))

/-- `fn:views::vault_allows_scope` -/
def vault_allows_scope (lasts : (_root_.Option _root_.String)) (grant_scope : _root_.String) :
    _root_.Aeneas.Std.Result _root_.Bool := do
  let sr ← _root_.views.scope_rank_vc grant_scope
  if sr < 0#i32 then
    _root_.Aeneas.Std.Result.ok _root_.Bool.false
  else
    match lasts with
    | .some l =>
      let __t_2 ← _root_.views.scope_rank_vc l
      let cap := __t_2
      _root_.Aeneas.Std.Result.ok ((_root_.Decidable.decide (cap >= 0#i32)) && (_root_.Decidable.decide (sr <= cap)))
    | .none =>
      let cap1 := 2#i32
      _root_.Aeneas.Std.Result.ok ((_root_.Decidable.decide (cap1 >= 0#i32)) && (_root_.Decidable.decide (sr <= cap1)))

end views
