/- Models of functions of the package `fork`, kept by hand. -/
import Aeneas
import PionLean
import Pt.Fork
open Aeneas Aeneas.Std Result ControlFlow Error Pion
set_option linter.dupNamespace false
set_option linter.unusedVariables false
set_option maxHeartbeats 1000000
set_option maxRecDepth 2048

namespace fork

/-- Pion `fork::Step`. -/
abbrev Step := _root_.Pt.fork.Step
@[match_pattern] abbrev Step.Weight := @_root_.Pt.fork.Step.Weight
@[match_pattern] abbrev Step.Removal := @_root_.Pt.fork.Step.Removal
@[match_pattern] abbrev Step.Tie := @_root_.Pt.fork.Step.Tie
@[match_pattern] abbrev Step.Hash := @_root_.Pt.fork.Step.Hash
deriving instance _root_.BEq for _root_.Pt.fork.Step
instance : _root_.Pion.Eq Step := { toBEq := _root_.inferInstance }

/-- `fn:fork::ahead` -/
def ahead (wa : _root_.Aeneas.Std.I32) (ra : _root_.Bool) (ta : _root_.Aeneas.Std.I32) (ha : _root_.Aeneas.Std.I32) (wb : _root_.Aeneas.Std.I32) (rb : _root_.Bool) (tb : _root_.Aeneas.Std.I32) (hb : _root_.Aeneas.Std.I32) :
    _root_.Aeneas.Std.Result _root_.Bool := do
  _root_.Aeneas.Std.Result.ok (if wa > wb then _root_.Bool.true else (if wa < wb then _root_.Bool.false else (if (ra && (!rb)) then _root_.Bool.true else (if (rb && (!ra)) then _root_.Bool.false else (if ta < tb then _root_.Bool.true else (if ta > tb then _root_.Bool.false else (_root_.Decidable.decide (ha < hb))))))))

/-- `fn:fork::step` -/
def step (wa : _root_.Aeneas.Std.I32) (ra : _root_.Bool) (ta : _root_.Aeneas.Std.I32) (ha : _root_.Aeneas.Std.I32) (wb : _root_.Aeneas.Std.I32) (rb : _root_.Bool) (tb : _root_.Aeneas.Std.I32) (hb : _root_.Aeneas.Std.I32) :
    _root_.Aeneas.Std.Result (_root_.Option _root_.fork.Step) := do
  let __t ← _root_.fork.ahead wa ra ta ha wb rb tb hb
  _root_.Aeneas.Std.Result.ok (if (!__t) then (_root_.Option.none : (_root_.Option _root_.fork.Step)) else (if wa ≠ wb then (_root_.Option.some _root_.fork.Step.Weight : (_root_.Option _root_.fork.Step)) else (if ra ≠ rb then (_root_.Option.some _root_.fork.Step.Removal : (_root_.Option _root_.fork.Step)) else (if ta ≠ tb then (_root_.Option.some _root_.fork.Step.Tie : (_root_.Option _root_.fork.Step)) else (_root_.Option.some _root_.fork.Step.Hash : (_root_.Option _root_.fork.Step))))))

def best_loop0.body (n : _root_.Aeneas.Std.I32) (ws : (_root_.Pion.Array _root_.Aeneas.Std.I32)) (rs : (_root_.Pion.Array _root_.Bool)) (ts : (_root_.Pion.Array _root_.Aeneas.Std.I32)) (hs : (_root_.Pion.Array _root_.Aeneas.Std.I32)) (i : _root_.Aeneas.Std.I32) (b : _root_.Aeneas.Std.I32) :
    _root_.Aeneas.Std.Result (_root_.Aeneas.Std.ControlFlow (_root_.Aeneas.Std.I32 × _root_.Aeneas.Std.I32) (_root_.Aeneas.Std.I32 × _root_.Aeneas.Std.I32)) := do
  if i < n then
    let __t_1 ← _root_.Pion.Array.get ws i
    let __t_2 ← _root_.Pion.Array.get rs i
    let __t_3 ← _root_.Pion.Array.get ts i
    let __t_4 ← _root_.Pion.Array.get hs i
    let __t_5 ← _root_.Pion.Array.get ws b
    let __t_6 ← _root_.Pion.Array.get rs b
    let __t_7 ← _root_.Pion.Array.get ts b
    let __t_8 ← _root_.Pion.Array.get hs b
    let __t_9 ← _root_.fork.ahead __t_1 __t_2 __t_3 __t_4 __t_5 __t_6 __t_7 __t_8
    let b1 ← do
      if __t_9 then
        let b2 := i
        _root_.Aeneas.Std.Result.ok b2
      else
        _root_.Aeneas.Std.Result.ok b
    let i1 := (_root_.Pion.I32.add i 1#i32)
    _root_.Aeneas.Std.Result.ok (_root_.Aeneas.Std.ControlFlow.cont (i1, b1))
  else
    _root_.Aeneas.Std.Result.ok (_root_.Aeneas.Std.ControlFlow.done (i, b))

def best_loop0 (n : _root_.Aeneas.Std.I32) (ws : (_root_.Pion.Array _root_.Aeneas.Std.I32)) (rs : (_root_.Pion.Array _root_.Bool)) (ts : (_root_.Pion.Array _root_.Aeneas.Std.I32)) (hs : (_root_.Pion.Array _root_.Aeneas.Std.I32)) (i : _root_.Aeneas.Std.I32) (b : _root_.Aeneas.Std.I32) :
    _root_.Aeneas.Std.Result (_root_.Aeneas.Std.I32 × _root_.Aeneas.Std.I32) :=
  _root_.Aeneas.Std.loop (fun (i, b) => _root_.fork.best_loop0.body n ws rs ts hs i b) (i, b)

/-- `fn:fork::best` -/
def best (ws : (_root_.Pion.Array _root_.Aeneas.Std.I32)) (rs : (_root_.Pion.Array _root_.Bool)) (ts : (_root_.Pion.Array _root_.Aeneas.Std.I32)) (hs : (_root_.Pion.Array _root_.Aeneas.Std.I32)) :
    _root_.Aeneas.Std.Result _root_.Aeneas.Std.I32 := do
  let b := 0#i32
  let n ← _root_.Pion.Array.length ws
  let i := 1#i32
  let (i1, b1) ← _root_.fork.best_loop0 n ws rs ts hs i b
  _root_.Aeneas.Std.Result.ok b1

end fork
