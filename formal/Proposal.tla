---------------------------- MODULE Proposal ----------------------------
EXTENDS Naturals

\* The input domain separates live evidence from an untrusted event claim.
\* The latter can disagree with the evidence in either direction.
VARIABLES status, approved, controlled
vars == <<status, approved, controlled>>
Active == {"open", "deliberating", "approved", "controlled"}
Final == {"executed", "rejected"}

Init == status = "open" /\ approved = FALSE /\ controlled = FALSE

Move(from, to) ==
    /\ status \in from /\ status' = to
    /\ UNCHANGED <<approved, controlled>>

Guarded(evidence, claim) ==
    /\ claim \in BOOLEAN
    /\ evidence
    /\ \/ /\ status = "deliberating" /\ status' = "approved"
          /\ approved' = evidence /\ UNCHANGED controlled
       \/ /\ status = "approved" /\ status' = "controlled"
          /\ controlled' = evidence /\ UNCHANGED approved

Next ==
    \/ Move({"open"}, "deliberating")
    \/ Move({"deliberating"}, "open")
    \/ \E evidence, claim \in BOOLEAN : Guarded(evidence, claim)
    \/ Move(Active, "failed")
    \/ Move(Active \cup {"failed"}, "rejected")
    \/ Move({"controlled"}, "executed")
    \/ (status \in Final /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars
EvidenceRequired ==
    /\ status \in {"approved", "controlled", "executed"} => approved
    /\ status \in {"controlled", "executed"} => controlled
Lifecycle ==
    /\ status \in Final => UNCHANGED vars
    /\ status = "failed" => status' \in {"failed", "rejected"}
    /\ status # "executed" /\ status' = "executed" => status = "controlled"
TransitionSafety == [][Lifecycle]_vars
=============================================================================
