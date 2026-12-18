--------------------------- MODULE Permissions ---------------------------
EXTENDS Naturals, Sequences

\* Graph Engineering projection starting after contract validation. Sources
\* are authenticated principals; hashes stand for distinct opaque digests.
CONSTANT MaxRetries
Sources == {"human", "ai", "tool", "system"}
Hashes == {"h1", "h2"}
Terminal == {"succeeded", "failed", "blocked", "cancelled"}
VARIABLES phase, reviewed, approval, starter, retries, stoppedBy
vars == <<phase, reviewed, approval, starter, retries, stoppedBy>>

Init ==
    /\ phase = "awaitingApproval" /\ reviewed \in Hashes
    /\ approval = [source |-> "", hash |-> ""]
    /\ starter = "" /\ retries = <<>> /\ stoppedBy = ""

Approve(s, h) ==
    /\ phase = "awaitingApproval" /\ s = "human" /\ h = reviewed
    /\ phase' = "ready" /\ approval' = [source |-> s, hash |-> h]
    /\ UNCHANGED <<reviewed, starter, retries, stoppedBy>>

Start(s) ==
    /\ phase = "ready" /\ s = "system"
    /\ phase' = "implementing" /\ starter' = s
    /\ UNCHANGED <<reviewed, approval, retries, stoppedBy>>

Ready(s) ==
    /\ phase = "implementing" /\ s = "ai"
    /\ phase' = "verifying"
    /\ UNCHANGED <<reviewed, approval, starter, retries, stoppedBy>>

\* AI failure is a report, not retry authority. A failed system evaluation
\* reaches the same internal decision. No human or AI retry event exists.
Report(s, passed) ==
    /\ \/ (phase = "implementing" /\ s = "ai" /\ ~passed)
       \/ (phase = "verifying" /\ s = "system")
    /\ phase' = IF passed THEN "succeeded" ELSE "retrying"
    /\ UNCHANGED <<reviewed, approval, starter, retries, stoppedBy>>

Decide(s) ==
    /\ phase = "retrying" /\ s = "system"
    /\ IF Len(retries) < MaxRetries
          THEN /\ phase' = "implementing"
               /\ retries' = Append(retries, s)
          ELSE /\ phase' = "failed" /\ UNCHANGED retries
    /\ UNCHANGED <<reviewed, approval, starter, stoppedBy>>

Stop(s, target) ==
    /\ phase \notin Terminal /\ phase # "retrying"
    /\ IF target = "cancelled" THEN s = "human" ELSE s = "tool"
    /\ phase' = target /\ stoppedBy' = s
    /\ UNCHANGED <<reviewed, approval, starter, retries>>

\* Wrong-source and stale-hash inputs have no effect on this projection.
Next ==
    \/ \E s \in Sources :
        \/ \E h \in Hashes \cup {""} : Approve(s, h)
        \/ Start(s) \/ Ready(s) \/ Decide(s)
        \/ \E pass \in BOOLEAN : Report(s, pass)
        \/ \E target \in {"cancelled", "blocked"} : Stop(s, target)
    \/ (phase \in Terminal /\ UNCHANGED vars)
\* Only the internal decision is fair; no human response is assumed.
Spec == Init /\ [][Next]_vars /\ WF_vars(Decide("system"))

Authorized ==
    /\ phase \in {"ready", "implementing", "verifying", "retrying", "succeeded", "failed"}
       => approval = [source |-> "human", hash |-> reviewed]
    /\ phase \in {"implementing", "verifying", "retrying", "succeeded", "failed"}
       => starter = "system"
SystemBudget ==
    /\ Len(retries) <= MaxRetries
    /\ \A i \in DOMAIN retries : retries[i] = "system"
    /\ phase = "failed" => Len(retries) = MaxRetries
StopAuthority ==
    /\ phase = "cancelled" => stoppedBy = "human"
    /\ phase = "blocked" => stoppedBy = "tool"
StayFinal == (phase \in Terminal) => UNCHANGED vars
TerminalIsFinal == [][StayFinal]_vars
AutoRetry == (phase = "retrying") ~> (phase # "retrying")
=============================================================================
