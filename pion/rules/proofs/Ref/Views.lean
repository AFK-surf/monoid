import Reps.Views
set_option maxHeartbeats 4000000
set_option maxRecDepth 4000
set_option linter.all false
open PionLean.Sem Aeneas.Std
namespace Ref
variable {Γ : Ctx}
theorem _root_.Px.views.role_rank.ref {H : Heap} {F0 : Locs} {x0 : String} {y0 : _} (h0 : H.rep F0 x0 y0)  :
    Refines Γ H (_root_.views.role_rank x0) (Px.views.role_rank y0) (Ok .none .none H) := by
  unfold _root_.views.role_rank Px.views.role_rank; prefine
theorem _root_.Px.views.lower_role_av.ref {H : Heap} {F0 : Locs} {x0 : String} {y0 : _} {F1 : Locs} {x1 : String} {y1 : _} (h0 : H.rep F0 x0 y0) (h1 : H.rep F1 x1 y1)  :
    Refines Γ H (_root_.views.lower_role_av x0 x1) (Px.views.lower_role_av y0 y1) (Ok .none .none H) := by
  unfold _root_.views.lower_role_av Px.views.lower_role_av; prefine
theorem _root_.Px.views.admit_member_role.ref {H : Heap} {F0 : Locs} {x0 : (Option String)} {y0 : _} {F1 : Locs} {x1 : String} {y1 : _} (h0 : H.rep F0 x0 y0) (h1 : H.rep F1 x1 y1)  :
    Refines Γ H (_root_.views.admit_member_role x0 x1) (Px.views.admit_member_role y0 y1) (Ok .none .none H) := by
  unfold _root_.views.admit_member_role Px.views.admit_member_role; prefine
theorem _root_.Px.views.admit_member_role_by_actor.ref {H : Heap} {F0 : Locs} {x0 : String} {y0 : _} {F1 : Locs} {x1 : (Option String)} {y1 : _} {F2 : Locs} {x2 : (Option String)} {y2 : _} {F3 : Locs} {x3 : String} {y3 : _} (h0 : H.rep F0 x0 y0) (h1 : H.rep F1 x1 y1) (h2 : H.rep F2 x2 y2) (h3 : H.rep F3 x3 y3)  :
    Refines Γ H (_root_.views.admit_member_role_by_actor x0 x1 x2 x3) (Px.views.admit_member_role_by_actor y0 y1 y2 y3) (Ok .none .none H) := by
  unfold _root_.views.admit_member_role_by_actor Px.views.admit_member_role_by_actor; prefine
theorem _root_.Px.views.ByteRange.new.ref {H : Heap} {x0 : Aeneas.Std.I64} {x1 : Aeneas.Std.I64}   :
    Refines Γ H (_root_.views.ByteRange.new x0 x1) (Px.views.ByteRange.new x0 x1) (Ok .none .none H) := by
  unfold _root_.views.ByteRange.new Px.views.ByteRange.new; prefine
theorem _root_.Px.views.ByteRange.len.ref {H : Heap} {x0 : _root_.views.ByteRange}   :
    Refines Γ H (_root_.views.ByteRange.len x0) (Px.views.ByteRange.len x0) (Ok .none .none H) := by
  unfold _root_.views.ByteRange.len Px.views.ByteRange.len; prefine
theorem _root_.Px.views.ByteRange.overlaps.ref {H : Heap} {x0 : _root_.views.ByteRange} {x1 : _root_.views.ByteRange}   :
    Refines Γ H (_root_.views.ByteRange.overlaps x0 x1) (Px.views.ByteRange.overlaps x0 x1) (Ok .none .none H) := by
  unfold _root_.views.ByteRange.overlaps Px.views.ByteRange.overlaps; prefine
theorem _root_.Px.views.merge_ranges.ref {H : Heap} {F0 : Locs} {x0 : (Pion.Array _root_.views.ByteRange)} {y0 : _} (h0 : H.rep F0 x0 y0)  :
    Refines Γ H (_root_.views.merge_ranges x0) (Px.views.merge_ranges y0) (Ok .none .none H) := by
  unfold _root_.views.merge_ranges Px.views.merge_ranges; prefine
theorem _root_.Px.views.missing_ranges.ref {H : Heap} {x0 : _root_.views.ByteRange} {F1 : Locs} {x1 : (Pion.Array _root_.views.ByteRange)} {y1 : _} (h1 : H.rep F1 x1 y1)  :
    Refines Γ H (_root_.views.missing_ranges x0 x1) (Px.views.missing_ranges x0 y1) (Ok .none .none H) := by
  unfold _root_.views.missing_ranges Px.views.missing_ranges; prefine
theorem _root_.Px.views.scope_rank_vc.ref {H : Heap} {F0 : Locs} {x0 : String} {y0 : _} (h0 : H.rep F0 x0 y0)  :
    Refines Γ H (_root_.views.scope_rank_vc x0) (Px.views.scope_rank_vc y0) (Ok .none .none H) := by
  unfold _root_.views.scope_rank_vc Px.views.scope_rank_vc; prefine
theorem _root_.Px.views.vault_allows_scope.ref {H : Heap} {F0 : Locs} {x0 : (Option String)} {y0 : _} {F1 : Locs} {x1 : String} {y1 : _} (h0 : H.rep F0 x0 y0) (h1 : H.rep F1 x1 y1)  :
    Refines Γ H (_root_.views.vault_allows_scope x0 x1) (Px.views.vault_allows_scope y0 y1) (Ok .none .none H) := by
  unfold _root_.views.vault_allows_scope Px.views.vault_allows_scope; prefine
end Ref
