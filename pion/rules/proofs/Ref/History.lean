import Reps.History
set_option maxHeartbeats 4000000
set_option maxRecDepth 4000
set_option linter.all false
open PionLean.Sem Aeneas.Std
namespace Ref
variable {Γ : Ctx}
theorem _root_.Px.history.follows.ref {H : Heap} {x0 : Bool} {x1 : Aeneas.Std.I64} {x2 : Aeneas.Std.I64}   :
    Refines Γ H (_root_.history.follows x0 x1 x2) (Px.history.follows x0 x1 x2) (Ok .none .none H) := by
  unfold _root_.history.follows Px.history.follows; prefine
theorem _root_.Px.history.epoch_ok.ref {H : Heap} {x0 : Bool} {x1 : Aeneas.Std.I64} {x2 : Aeneas.Std.I64}   :
    Refines Γ H (_root_.history.epoch_ok x0 x1 x2) (Px.history.epoch_ok x0 x1 x2) (Ok .none .none H) := by
  unfold _root_.history.epoch_ok Px.history.epoch_ok; prefine
theorem _root_.Px.history.deletion_ok.ref {H : Heap} {x0 : Bool} {x1 : Bool}   :
    Refines Γ H (_root_.history.deletion_ok x0 x1) (Px.history.deletion_ok x0 x1) (Ok .none .none H) := by
  unfold _root_.history.deletion_ok Px.history.deletion_ok; prefine
theorem _root_.Px.history.item_epoch_ok.ref {H : Heap} {x0 : Bool} {x1 : Bool} {x2 : Aeneas.Std.I64} {x3 : Aeneas.Std.I64}   :
    Refines Γ H (_root_.history.item_epoch_ok x0 x1 x2 x3) (Px.history.item_epoch_ok x0 x1 x2 x3) (Ok .none .none H) := by
  unfold _root_.history.item_epoch_ok Px.history.item_epoch_ok; prefine
theorem _root_.Px.history.unexpired.ref {H : Heap} {x0 : Bool} {x1 : Aeneas.Std.I64} {x2 : Aeneas.Std.I64}   :
    Refines Γ H (_root_.history.unexpired x0 x1 x2) (Px.history.unexpired x0 x1 x2) (Ok .none .none H) := by
  unfold _root_.history.unexpired Px.history.unexpired; prefine
theorem _root_.Px.history.supersedes.ref {H : Heap} {x0 : Aeneas.Std.I64} {x1 : Bool} {x2 : Aeneas.Std.I64} {x3 : Aeneas.Std.I64} {x4 : Bool} {x5 : Aeneas.Std.I64} {x6 : Aeneas.Std.I32}   :
    Refines Γ H (_root_.history.supersedes x0 x1 x2 x3 x4 x5 x6) (Px.history.supersedes x0 x1 x2 x3 x4 x5 x6) (Ok .none .none H) := by
  unfold _root_.history.supersedes Px.history.supersedes; prefine
theorem _root_.Px.history.item_open.ref {H : Heap} {x0 : Bool}   :
    Refines Γ H (_root_.history.item_open x0) (Px.history.item_open x0) (Ok .none .none H) := by
  unfold _root_.history.item_open Px.history.item_open; prefine
end Ref
