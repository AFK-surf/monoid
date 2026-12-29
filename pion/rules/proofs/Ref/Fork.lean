import Reps.Fork
set_option maxHeartbeats 4000000
set_option maxRecDepth 4000
set_option linter.all false
open PionLean.Sem Aeneas.Std
namespace Ref
variable {Γ : Ctx}
theorem _root_.Px.fork.ahead.ref {H : Heap} {x0 : Aeneas.Std.I32} {x1 : Bool} {x2 : Aeneas.Std.I32} {x3 : Aeneas.Std.I32} {x4 : Aeneas.Std.I32} {x5 : Bool} {x6 : Aeneas.Std.I32} {x7 : Aeneas.Std.I32}   :
    Refines Γ H (_root_.fork.ahead x0 x1 x2 x3 x4 x5 x6 x7) (Px.fork.ahead x0 x1 x2 x3 x4 x5 x6 x7) (Ok .none .none H) := by
  unfold _root_.fork.ahead Px.fork.ahead; prefine
theorem _root_.Px.fork.step.ref {H : Heap} {x0 : Aeneas.Std.I32} {x1 : Bool} {x2 : Aeneas.Std.I32} {x3 : Aeneas.Std.I32} {x4 : Aeneas.Std.I32} {x5 : Bool} {x6 : Aeneas.Std.I32} {x7 : Aeneas.Std.I32}   :
    Refines Γ H (_root_.fork.step x0 x1 x2 x3 x4 x5 x6 x7) (Px.fork.step x0 x1 x2 x3 x4 x5 x6 x7) (Ok .none .none H) := by
  unfold _root_.fork.step Px.fork.step; prefine
theorem _root_.Px.fork.best.ref {H : Heap} {F0 : Locs} {x0 : (Pion.Array Aeneas.Std.I32)} {y0 : _} {F1 : Locs} {x1 : (Pion.Array Bool)} {y1 : _} {F2 : Locs} {x2 : (Pion.Array Aeneas.Std.I32)} {y2 : _} {F3 : Locs} {x3 : (Pion.Array Aeneas.Std.I32)} {y3 : _} (h0 : H.rep F0 x0 y0) (h1 : H.rep F1 x1 y1) (h2 : H.rep F2 x2 y2) (h3 : H.rep F3 x3 y3)  :
    Refines Γ H (_root_.fork.best x0 x1 x2 x3) (Px.fork.best y0 y1 y2 y3) (Ok .none .none H) := by
  unfold _root_.fork.best Px.fork.best; prefine
end Ref
