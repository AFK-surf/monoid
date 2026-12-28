import PionLean.Refine
import Models.Role
import Px.Role.M0
open PionLean.Sem Aeneas.Std
set_option maxHeartbeats 1000000

instance Pt.role.Role.instPlain : Plain Pt.role.Role := {}
namespace Pt.role.Role
deriving instance ReflBEq, LawfulBEq for Pt.role.Role
end Pt.role.Role
instance Pt.role.Change.instPlain : Plain Pt.role.Change := {}
instance Pt.role.Admission.instPlain : Plain Pt.role.Admission := {}
namespace Pt.role.Admission
deriving instance ReflBEq, LawfulBEq for Pt.role.Admission
end Pt.role.Admission
