/- Models of functions of the package `role`, kept by hand. -/
import Aeneas
import PionLean
import Pt.Role
open Aeneas Aeneas.Std Result ControlFlow Error Pion
set_option linter.dupNamespace false
set_option linter.unusedVariables false
set_option maxHeartbeats 1000000
set_option maxRecDepth 2048

namespace role

/-- Pion `role::Role`. -/
abbrev Role := _root_.Pt.role.Role
@[match_pattern] abbrev Role.Viewer := @_root_.Pt.role.Role.Viewer
@[match_pattern] abbrev Role.Member := @_root_.Pt.role.Role.Member
@[match_pattern] abbrev Role.Admin := @_root_.Pt.role.Role.Admin
@[match_pattern] abbrev Role.Owner := @_root_.Pt.role.Role.Owner
deriving instance _root_.BEq for _root_.Pt.role.Role
instance : _root_.Pion.Eq Role := { toBEq := _root_.inferInstance }

/-- Pion `role::Change`. -/
abbrev Change := _root_.Pt.role.Change
@[match_pattern] abbrev Change.MemberSet := @_root_.Pt.role.Change.MemberSet
@[match_pattern] abbrev Change.MemberRemove := @_root_.Pt.role.Change.MemberRemove
@[match_pattern] abbrev Change.Own := @_root_.Pt.role.Change.Own
@[match_pattern] abbrev Change.Roster := @_root_.Pt.role.Change.Roster
@[match_pattern] abbrev Change.CloudKeys := @_root_.Pt.role.Change.CloudKeys
@[match_pattern] abbrev Change.Disable := @_root_.Pt.role.Change.Disable

/-- Pion `role::Admission`. -/
abbrev Admission := _root_.Pt.role.Admission
@[match_pattern] abbrev Admission.Admitted := @_root_.Pt.role.Admission.Admitted
@[match_pattern] abbrev Admission.Unknown := @_root_.Pt.role.Admission.Unknown
@[match_pattern] abbrev Admission.Others := @_root_.Pt.role.Admission.Others
@[match_pattern] abbrev Admission.RanOut := @_root_.Pt.role.Admission.RanOut
@[match_pattern] abbrev Admission.NoMember := @_root_.Pt.role.Admission.NoMember
deriving instance _root_.BEq for _root_.Pt.role.Admission
instance : _root_.Pion.Eq Admission := { toBEq := _root_.inferInstance }

/-- `fn:role::rank` -/
def rank (r : _root_.role.Role) :
    _root_.Aeneas.Std.Result _root_.Aeneas.Std.I32 := do
  match r with
  | .Viewer =>
    _root_.Aeneas.Std.Result.ok 0#i32
  | .Member =>
    _root_.Aeneas.Std.Result.ok 1#i32
  | .Admin =>
    _root_.Aeneas.Std.Result.ok 2#i32
  | .Owner =>
    _root_.Aeneas.Std.Result.ok 3#i32

/-- `fn:role::lower` -/
def lower (a : _root_.role.Role) (b : _root_.role.Role) :
    _root_.Aeneas.Std.Result _root_.role.Role := do
  let __t ← _root_.role.rank a
  let __t_1 ← _root_.role.rank b
  _root_.Aeneas.Std.Result.ok (if __t <= __t_1 then a else b)

/-- `fn:role::may` -/
def may (who : _root_.role.Role) (c : _root_.role.Change) :
    _root_.Aeneas.Std.Result _root_.Bool := do
  let __t ← _root_.role.rank who
  let managing := (_root_.Decidable.decide (__t >= 2#i32))
  let __t_1 ← _root_.role.rank who
  let owning := (__t_1 == 3#i32)
  match c with
  | .MemberSet was becomes =>
    _root_.Aeneas.Std.Result.ok (managing && (owning || ((!was) && (!becomes))))
  | .MemberRemove was_1 =>
    _root_.Aeneas.Std.Result.ok (managing && (owning || (!was_1)))
  | .Own mine =>
    _root_.Aeneas.Std.Result.ok (managing || mine)
  | .Roster =>
    _root_.Aeneas.Std.Result.ok managing
  | .CloudKeys =>
    _root_.Aeneas.Std.Result.ok owning
  | .Disable =>
    _root_.Aeneas.Std.Result.ok owning

/-- `fn:role::own_device` -/
def own_device (by_them : _root_.Bool) (kept : _root_.Bool) (who : _root_.role.Role) (had_own : _root_.Bool) :
    _root_.Aeneas.Std.Result _root_.Bool := do
  if by_them then
    _root_.Aeneas.Std.Result.ok _root_.Bool.true
  else
    if kept then
      _root_.Aeneas.Std.Result.ok _root_.Bool.true
    else
      if had_own then
        _root_.Aeneas.Std.Result.ok _root_.Bool.false
      else
        let __t ← _root_.role.rank who
        _root_.Aeneas.Std.Result.ok (_root_.Decidable.decide (__t >= 2#i32))

/-- `fn:role::one_if` -/
def one_if (b : _root_.Bool) :
    _root_.Aeneas.Std.Result _root_.Aeneas.Std.I32 := do
  _root_.Aeneas.Std.Result.ok (if b then 1#i32 else 0#i32)

/-- `fn:role::keeps_owner` -/
def keeps_owner (owners : _root_.Aeneas.Std.I32) (was : _root_.Bool) (becomes : _root_.Bool) :
    _root_.Aeneas.Std.Result _root_.Bool := do
  _root_.Aeneas.Std.Result.ok (if becomes then _root_.Bool.true else (if was then (_root_.Decidable.decide (owners >= 2#i32)) else (_root_.Decidable.decide (owners >= 1#i32))))

/-- `fn:role::takes_effect` -/
def takes_effect (own : _root_.Bool) :
    _root_.Aeneas.Std.Result _root_.Bool := do
  _root_.Aeneas.Std.Result.ok own

/-- `fn:role::replaces` -/
def replaces (own_found : _root_.Bool) (holds : _root_.Bool) (live : _root_.Bool) (member : _root_.Bool) :
    _root_.Aeneas.Std.Result _root_.Bool := do
  _root_.Aeneas.Std.Result.ok (if own_found then _root_.Bool.false else (if (!holds) then _root_.Bool.false else (if (!live) then _root_.Bool.false else member)))

/-- `fn:role::admission` -/
def admission (found : _root_.Bool) (theirs : _root_.Bool) (live : _root_.Bool) (member : _root_.Bool) :
    _root_.Aeneas.Std.Result _root_.role.Admission := do
  _root_.Aeneas.Std.Result.ok (if (!found) then _root_.role.Admission.Unknown else (if (!theirs) then _root_.role.Admission.Others else (if (!live) then _root_.role.Admission.RanOut else (if (!member) then _root_.role.Admission.NoMember else _root_.role.Admission.Admitted))))

/-- `fn:role::device_signs` -/
def device_signs (app : _root_.Bool) (holds : _root_.Bool) (own : _root_.Bool) (member : _root_.Bool) :
    _root_.Aeneas.Std.Result _root_.Bool := do
  _root_.Aeneas.Std.Result.ok (if (!app) then _root_.Bool.false else (if (!holds) then _root_.Bool.false else (if (!own) then _root_.Bool.false else member)))

/-- `fn:role::signed_by` -/
def signed_by (found : _root_.Bool) (whose : _root_.Bool) :
    _root_.Aeneas.Std.Result _root_.Bool := do
  _root_.Aeneas.Std.Result.ok (if found then whose else _root_.Bool.false)

/-- `fn:role::cert_device_ok` -/
def cert_device_ok (own : _root_.Bool) (ever : _root_.Bool) :
    _root_.Aeneas.Std.Result _root_.Bool := do
  _root_.Aeneas.Std.Result.ok (if own then _root_.Bool.true else ever)

/-- `fn:role::cert_key_ok` -/
def cert_key_ok (current : _root_.Bool) (ever : _root_.Bool) (had : _root_.Bool) :
    _root_.Aeneas.Std.Result _root_.Bool := do
  _root_.Aeneas.Std.Result.ok (if current then _root_.Bool.true else (if ever then had else _root_.Bool.false))

/-- `fn:role::key_ok` -/
def key_ok (seen : _root_.Bool) (member : _root_.Bool) :
    _root_.Aeneas.Std.Result _root_.Bool := do
  _root_.Aeneas.Std.Result.ok (if seen then _root_.Bool.false else member)

/-- `fn:role::binds` -/
def binds (mine : _root_.Bool) (own : _root_.Bool) :
    _root_.Aeneas.Std.Result _root_.Bool := do
  _root_.Aeneas.Std.Result.ok (if (!mine) then _root_.Bool.false else own)

/-- `fn:role::person_changes` -/
def person_changes (held : _root_.Bool) (lone : _root_.Bool) :
    _root_.Aeneas.Std.Result _root_.Bool := do
  _root_.Aeneas.Std.Result.ok (if (!held) then _root_.Bool.false else (!lone))

/-- `fn:role::person_admits` -/
def person_admits (pinned : _root_.Bool) (proved : _root_.Bool) (held : _root_.Bool) :
    _root_.Aeneas.Std.Result _root_.Bool := do
  _root_.Aeneas.Std.Result.ok (if (!pinned) then _root_.Bool.false else (if (!proved) then _root_.Bool.false else held))

end role
