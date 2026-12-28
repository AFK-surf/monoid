import PionLean.Refine
import Models.Fork
import Px.Fork.M0
open PionLean.Sem Aeneas.Std
set_option maxHeartbeats 1000000

instance Pt.fork.Step.instPlain : Plain Pt.fork.Step := {}
namespace Pt.fork.Step
deriving instance ReflBEq, LawfulBEq for Pt.fork.Step
end Pt.fork.Step
