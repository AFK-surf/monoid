/- Models of functions of the package `history`, kept by hand. -/
import Aeneas
import PionLean
import Pt.History
open Aeneas Aeneas.Std Result ControlFlow Error Pion
set_option linter.dupNamespace false
set_option linter.unusedVariables false
set_option maxHeartbeats 1000000
set_option maxRecDepth 2048

namespace history

/-- `fn:history::follows` -/
def follows (copy : _root_.Bool) (held : _root_.Aeneas.Std.I64) (next : _root_.Aeneas.Std.I64) :
    _root_.Aeneas.Std.Result _root_.Bool := do
  _root_.Aeneas.Std.Result.ok (if copy then (_root_.Decidable.decide (next > held)) else (next == (_root_.Pion.I64.add held (_root_.Pion.I32.to_int64 1#i32))))

/-- `fn:history::epoch_ok` -/
def epoch_ok (gone : _root_.Bool) (prev : _root_.Aeneas.Std.I64) (next : _root_.Aeneas.Std.I64) :
    _root_.Aeneas.Std.Result _root_.Bool := do
  _root_.Aeneas.Std.Result.ok (if next < prev then _root_.Bool.false else (if (gone && (next == prev)) then _root_.Bool.false else _root_.Bool.true))

/-- `fn:history::deletion_ok` -/
def deletion_ok (was : _root_.Bool) (now : _root_.Bool) :
    _root_.Aeneas.Std.Result _root_.Bool := do
  _root_.Aeneas.Std.Result.ok ((!was) || now)

/-- `fn:history::item_epoch_ok` -/
def item_epoch_ok (deleted : _root_.Bool) (copy : _root_.Bool) (epoch : _root_.Aeneas.Std.I64) (vault : _root_.Aeneas.Std.I64) :
    _root_.Aeneas.Std.Result _root_.Bool := do
  _root_.Aeneas.Std.Result.ok (if epoch > vault then _root_.Bool.false else (if (((!deleted) && (!copy)) && (epoch != vault)) then _root_.Bool.false else _root_.Bool.true))

/-- `fn:history::unexpired` -/
def unexpired (lasts : _root_.Bool) (exp : _root_.Aeneas.Std.I64) (now : _root_.Aeneas.Std.I64) :
    _root_.Aeneas.Std.Result _root_.Bool := do
  _root_.Aeneas.Std.Result.ok ((!lasts) || (_root_.Decidable.decide (exp > now)))

/-- `fn:history::supersedes` -/
def supersedes (seq_a : _root_.Aeneas.Std.I64) (deleted_a : _root_.Bool) (epoch_a : _root_.Aeneas.Std.I64) (seq_b : _root_.Aeneas.Std.I64) (deleted_b : _root_.Bool) (epoch_b : _root_.Aeneas.Std.I64) (text : _root_.Aeneas.Std.I32) :
    _root_.Aeneas.Std.Result _root_.Bool := do
  _root_.Aeneas.Std.Result.ok (if seq_a > seq_b then _root_.Bool.true else (if seq_a < seq_b then _root_.Bool.false else (if (deleted_a && (!deleted_b)) then _root_.Bool.true else (if (deleted_b && (!deleted_a)) then _root_.Bool.false else (if epoch_a > epoch_b then _root_.Bool.true else (if epoch_a < epoch_b then _root_.Bool.false else (_root_.Decidable.decide (text > 0#i32))))))))

/-- `fn:history::item_open` -/
def item_open (was : _root_.Bool) :
    _root_.Aeneas.Std.Result _root_.Bool := do
  _root_.Aeneas.Std.Result.ok (!was)

end history
