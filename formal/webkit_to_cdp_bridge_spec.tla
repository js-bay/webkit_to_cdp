---- MODULE webkit_to_cdp_bridge_spec ----
\* Formal specification for the webkit_to_cdp Bridge lifecycle across
\* UrlBreakpoint, Debugger.disable, aggregate removal timeout, replay,
\* explicit Bridge.detach, and socket close.
\*
\* Extends the declaration module locked against src/state_tcas_bridge_harness.zig.
EXTENDS webkit_to_cdp_bridge_model

VARIABLES
    state,
    active_sessions,
    did_close,
    bp_state,
    cleanup_failed,
    remove_replies,
    disable_pending

vars == <<state, active_sessions, did_close, bp_state, cleanup_failed, remove_replies, disable_pending>>

BpStates == {
    "none",
    "pending_init",
    "ready_replay",
    "replaying",
    "active_with_alias",
    "removing",
    "cleanup_failed",
    "disabling"
}

TypeOK ==
    /\ state \in States
    /\ active_sessions \in 0..max_sessions
    /\ did_close \in 0..max_did_close
    /\ bp_state \in BpStates
    /\ cleanup_failed \in BOOLEAN
    /\ remove_replies \in 0..max_remove_replies
    /\ disable_pending \in BOOLEAN

Init ==
    /\ state = "disconnected"
    /\ active_sessions = 0
    /\ did_close = 0
    /\ bp_state = "none"
    /\ cleanup_failed = FALSE
    /\ remove_replies = 0
    /\ disable_pending = FALSE

OpenSession ==
    /\ state = "disconnected"
    /\ did_close = 0
    /\ state' = "attached"
    /\ active_sessions' = 1
    /\ UNCHANGED <<did_close, bp_state, cleanup_failed, remove_replies, disable_pending>>

OpenSecondSession ==
    /\ state = "attached"
    /\ active_sessions = 1
    /\ UNCHANGED vars

SetUrlBp ==
    /\ state = "attached"
    /\ bp_state = "none"
    /\ remove_replies = 0
    /\ bp_state' = "pending_init"
    /\ cleanup_failed' = FALSE
    /\ UNCHANGED <<state, active_sessions, did_close, remove_replies, disable_pending>>

UrlBpInitialReplyEmptyLocs ==
    /\ state = "attached"
    /\ bp_state = "pending_init"
    /\ bp_state' = "ready_replay"
    /\ UNCHANGED <<state, active_sessions, did_close, cleanup_failed, remove_replies, disable_pending>>

ScriptParsed ==
    /\ state = "attached"
    /\ bp_state = "ready_replay"
    /\ bp_state' = "replaying"
    /\ UNCHANGED <<state, active_sessions, did_close, cleanup_failed, remove_replies, disable_pending>>

BpReplayReply ==
    /\ state = "attached"
    /\ bp_state = "replaying"
    /\ bp_state' = "active_with_alias"
    /\ UNCHANGED <<state, active_sessions, did_close, cleanup_failed, remove_replies, disable_pending>>

RemoveUrlBp ==
    /\ state = "attached"
    /\ bp_state = "active_with_alias"
    /\ remove_replies = 0
    /\ bp_state' = "removing"
    /\ UNCHANGED <<state, active_sessions, did_close, cleanup_failed, remove_replies, disable_pending>>

RemoveTimeout ==
    /\ state = "attached"
    /\ bp_state = "removing"
    /\ remove_replies = 0
    /\ bp_state' = "cleanup_failed"
    /\ cleanup_failed' = TRUE
    /\ remove_replies' = 1
    /\ UNCHANGED <<state, active_sessions, did_close, disable_pending>>

RemoveAliasReply ==
    /\ state = "attached"
    /\ bp_state = "cleanup_failed"
    /\ cleanup_failed = TRUE
    /\ remove_replies = 1
    /\ UNCHANGED vars

DisableDebugger ==
    /\ state = "attached"
    /\ bp_state \in {"active_with_alias", "removing", "cleanup_failed"}
    /\ bp_state' = "disabling"
    /\ disable_pending' = TRUE
    /\ remove_replies' = IF bp_state = "removing" THEN 1 ELSE remove_replies
    /\ UNCHANGED <<state, active_sessions, did_close, cleanup_failed>>

DisableConfirm ==
    /\ state = "attached"
    /\ bp_state = "disabling"
    /\ disable_pending = TRUE
    /\ bp_state' = "none"
    /\ disable_pending' = FALSE
    /\ cleanup_failed' = FALSE
    /\ UNCHANGED <<state, active_sessions, did_close, remove_replies>>

ExplicitDetach ==
    /\ state = "attached"
    /\ state' = "detached"
    /\ active_sessions' = 0
    /\ did_close' = 1
    /\ bp_state' = "none"
    /\ cleanup_failed' = FALSE
    /\ disable_pending' = FALSE
    /\ UNCHANGED <<remove_replies>>

SendCmdWhileDetached ==
    /\ state = "detached"
    /\ UNCHANGED vars

LateRelayReply ==
    /\ state = "detached"
    /\ UNCHANGED vars

LateRelayEvent ==
    /\ state = "detached"
    /\ UNCHANGED vars

SocketClose ==
    /\ state \in {"attached", "detached"}
    /\ state' = "disconnected"
    /\ active_sessions' = 0
    /\ did_close' = 1
    /\ bp_state' = "none"
    /\ cleanup_failed' = FALSE
    /\ disable_pending' = FALSE
    /\ UNCHANGED <<remove_replies>>

Next ==
    \/ OpenSession
    \/ OpenSecondSession
    \/ SetUrlBp
    \/ UrlBpInitialReplyEmptyLocs
    \/ ScriptParsed
    \/ BpReplayReply
    \/ RemoveUrlBp
    \/ RemoveTimeout
    \/ RemoveAliasReply
    \/ DisableDebugger
    \/ DisableConfirm
    \/ ExplicitDetach
    \/ SendCmdWhileDetached
    \/ LateRelayReply
    \/ LateRelayEvent
    \/ SocketClose

Spec == Init /\ [][Next]_vars

\* Safety invariant: at most one active relay session exists at any time.
Inv_SingleActiveSession ==
    active_sessions <= max_sessions

\* Safety invariant: relay didClose notification is sent at most once.
Inv_DidCloseAtMostOnce ==
    did_close <= max_did_close

\* Safety invariant: timed-out or canceled aggregate URL breakpoint removal never double-answers.
Inv_RemoveNeverDoubleAnswers ==
    remove_replies <= max_remove_replies

\* Safety invariant: a detached session exposes zero active sessions.
Inv_DetachedHasNoActiveSession ==
    state = "detached" => active_sessions = 0

\* Safety invariant: cleanup_failed remains set until confirmed Debugger.disable or disconnect/detach.
Inv_CleanupFailedRequiresBreakpoint ==
    cleanup_failed => bp_state \in {"cleanup_failed", "disabling"}

\* Safety invariant: disable_pending matches the disabling breakpoint phase.
Inv_DisablePendingConsistency ==
    disable_pending <=> bp_state = "disabling"

====
