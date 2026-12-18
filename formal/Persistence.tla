--------------------------- MODULE Persistence ---------------------------
EXTENDS Naturals, FiniteSets

\* commitMutation: each writer adds one distinct item to its local snapshot.
\* The lease serializes revision validation through publication of state.json.
CONSTANT MaxAttempts
Writers == {"a", "b"}
Terminal == {"ok", "exhausted", "partial"}
VARIABLES phase, attempt, seen, snapshot, revision, disk, published, interrupted
vars == <<phase, attempt, seen, snapshot, revision, disk, published, interrupted>>

Init ==
    /\ phase = [w \in Writers |-> "load"]
    /\ attempt = [w \in Writers |-> 0]
    /\ seen = [w \in Writers |-> 0]
    /\ snapshot = [w \in Writers |-> {}]
    /\ revision = 0 /\ disk = {}
    /\ published = {} /\ interrupted = {}

Load(w) ==
    /\ phase[w] = "load"
    /\ phase' = [phase EXCEPT ![w] = "pending"]
    /\ attempt' = [attempt EXCEPT ![w] = @ + 1]
    /\ seen' = [seen EXCEPT ![w] = revision]
    /\ snapshot' = [snapshot EXCEPT ![w] = disk \cup {w}]
    /\ UNCHANGED <<revision, disk, published, interrupted>>

\* Stale revision or lock timeout, including when the revision is current.
\* Only a conflict before any write permits a fresh load and reapplication.
Conflict(w) ==
    /\ phase[w] = "pending"
    /\ phase' = [phase EXCEPT ![w] = IF attempt[w] < MaxAttempts
                                      THEN "load" ELSE "exhausted"]
    /\ UNCHANGED <<attempt, seen, snapshot, revision, disk, published, interrupted>>

\* The archive/audit write can survive a lost lease before state.json.
\* At most one writer holds the lease. Other clients can still load or time out.
BeginWrite(w) ==
    /\ phase[w] = "pending" /\ seen[w] = revision
    /\ \A v \in Writers : phase[v] # "writing"
    /\ phase' = [phase EXCEPT ![w] = "writing"]
    /\ UNCHANGED <<attempt, seen, snapshot, revision, disk, published, interrupted>>

\* Failure can also follow publication (e.g. writing decisions). Neither
\* partial outcome is replayable. published is an independent commit history.
Finish(w, outcome) ==
    /\ phase[w] = "writing"
    /\ phase' = [phase EXCEPT ![w] = IF outcome = "success" THEN "ok" ELSE "partial"]
    /\ interrupted' = IF outcome = "success" THEN interrupted ELSE interrupted \cup {w}
    /\ IF outcome = "earlyFailure"
          THEN UNCHANGED <<revision, disk, published>>
          ELSE /\ revision' = revision + 1
               /\ disk' = snapshot[w]
               /\ published' = published \cup {w}
    /\ UNCHANGED <<attempt, seen, snapshot>>

Done == \A w \in Writers : phase[w] \in Terminal
Step == \E w \in Writers :
    \/ Load(w) \/ Conflict(w) \/ BeginWrite(w)
    \/ \E outcome \in {"success", "earlyFailure", "lateFailure"} : Finish(w, outcome)
Next == Step \/ (Done /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Step)

RetryBound == \A w \in Writers :
    /\ attempt[w] \in 0..MaxAttempts
    /\ phase[w] = "exhausted" => attempt[w] = MaxAttempts
PartialIsFinal == \A w \in interrupted : phase[w] = "partial"
FreshWriter == \A w \in Writers : phase[w] = "writing" => seen[w] = revision
NoLostUpdate ==
    /\ disk = published
    /\ revision = Cardinality(published)
    /\ \A w \in Writers : phase[w] = "ok" => w \in disk
Termination == <>Done
=============================================================================
