import Reps.Role
set_option maxHeartbeats 4000000
set_option maxRecDepth 4000
set_option linter.all false
open PionLean.Sem Aeneas.Std
namespace Ref
variable {Γ : Ctx}
theorem _root_.Px.role.rank.ref {H : Heap} {x0 : _root_.role.Role}   :
    Refines Γ H (_root_.role.rank x0) (Px.role.rank x0) (Ok .none .none H) := by
  unfold _root_.role.rank Px.role.rank; prefine
theorem _root_.Px.role.lower.ref {H : Heap} {x0 : _root_.role.Role} {x1 : _root_.role.Role}   :
    Refines Γ H (_root_.role.lower x0 x1) (Px.role.lower x0 x1) (Ok .none .none H) := by
  unfold _root_.role.lower Px.role.lower; prefine
theorem _root_.Px.role.may.ref {H : Heap} {x0 : _root_.role.Role} {x1 : _root_.role.Change}   :
    Refines Γ H (_root_.role.may x0 x1) (Px.role.may x0 x1) (Ok .none .none H) := by
  unfold _root_.role.may Px.role.may; prefine
theorem _root_.Px.role.own_device.ref {H : Heap} {x0 : Bool} {x1 : Bool} {x2 : _root_.role.Role} {x3 : Bool}   :
    Refines Γ H (_root_.role.own_device x0 x1 x2 x3) (Px.role.own_device x0 x1 x2 x3) (Ok .none .none H) := by
  unfold _root_.role.own_device Px.role.own_device; prefine
theorem _root_.Px.role.one_if.ref {H : Heap} {x0 : Bool}   :
    Refines Γ H (_root_.role.one_if x0) (Px.role.one_if x0) (Ok .none .none H) := by
  unfold _root_.role.one_if Px.role.one_if; prefine
theorem _root_.Px.role.keeps_owner.ref {H : Heap} {x0 : Aeneas.Std.I32} {x1 : Bool} {x2 : Bool}   :
    Refines Γ H (_root_.role.keeps_owner x0 x1 x2) (Px.role.keeps_owner x0 x1 x2) (Ok .none .none H) := by
  unfold _root_.role.keeps_owner Px.role.keeps_owner; prefine
theorem _root_.Px.role.takes_effect.ref {H : Heap} {x0 : Bool}   :
    Refines Γ H (_root_.role.takes_effect x0) (Px.role.takes_effect x0) (Ok .none .none H) := by
  unfold _root_.role.takes_effect Px.role.takes_effect; prefine
theorem _root_.Px.role.replaces.ref {H : Heap} {x0 : Bool} {x1 : Bool} {x2 : Bool} {x3 : Bool}   :
    Refines Γ H (_root_.role.replaces x0 x1 x2 x3) (Px.role.replaces x0 x1 x2 x3) (Ok .none .none H) := by
  unfold _root_.role.replaces Px.role.replaces; prefine
theorem _root_.Px.role.admission.ref {H : Heap} {x0 : Bool} {x1 : Bool} {x2 : Bool} {x3 : Bool}   :
    Refines Γ H (_root_.role.admission x0 x1 x2 x3) (Px.role.admission x0 x1 x2 x3) (Ok .none .none H) := by
  unfold _root_.role.admission Px.role.admission; prefine
theorem _root_.Px.role.device_signs.ref {H : Heap} {x0 : Bool} {x1 : Bool} {x2 : Bool} {x3 : Bool}   :
    Refines Γ H (_root_.role.device_signs x0 x1 x2 x3) (Px.role.device_signs x0 x1 x2 x3) (Ok .none .none H) := by
  unfold _root_.role.device_signs Px.role.device_signs; prefine
theorem _root_.Px.role.signed_by.ref {H : Heap} {x0 : Bool} {x1 : Bool}   :
    Refines Γ H (_root_.role.signed_by x0 x1) (Px.role.signed_by x0 x1) (Ok .none .none H) := by
  unfold _root_.role.signed_by Px.role.signed_by; prefine
theorem _root_.Px.role.cert_device_ok.ref {H : Heap} {x0 : Bool} {x1 : Bool}   :
    Refines Γ H (_root_.role.cert_device_ok x0 x1) (Px.role.cert_device_ok x0 x1) (Ok .none .none H) := by
  unfold _root_.role.cert_device_ok Px.role.cert_device_ok; prefine
theorem _root_.Px.role.cert_key_ok.ref {H : Heap} {x0 : Bool} {x1 : Bool} {x2 : Bool}   :
    Refines Γ H (_root_.role.cert_key_ok x0 x1 x2) (Px.role.cert_key_ok x0 x1 x2) (Ok .none .none H) := by
  unfold _root_.role.cert_key_ok Px.role.cert_key_ok; prefine
theorem _root_.Px.role.key_ok.ref {H : Heap} {x0 : Bool} {x1 : Bool}   :
    Refines Γ H (_root_.role.key_ok x0 x1) (Px.role.key_ok x0 x1) (Ok .none .none H) := by
  unfold _root_.role.key_ok Px.role.key_ok; prefine
theorem _root_.Px.role.binds.ref {H : Heap} {x0 : Bool} {x1 : Bool}   :
    Refines Γ H (_root_.role.binds x0 x1) (Px.role.binds x0 x1) (Ok .none .none H) := by
  unfold _root_.role.binds Px.role.binds; prefine
theorem _root_.Px.role.person_changes.ref {H : Heap} {x0 : Bool} {x1 : Bool}   :
    Refines Γ H (_root_.role.person_changes x0 x1) (Px.role.person_changes x0 x1) (Ok .none .none H) := by
  unfold _root_.role.person_changes Px.role.person_changes; prefine
theorem _root_.Px.role.person_admits.ref {H : Heap} {x0 : Bool} {x1 : Bool} {x2 : Bool}   :
    Refines Γ H (_root_.role.person_admits x0 x1 x2) (Px.role.person_admits x0 x1 x2) (Ok .none .none H) := by
  unfold _root_.role.person_admits Px.role.person_admits; prefine
end Ref
