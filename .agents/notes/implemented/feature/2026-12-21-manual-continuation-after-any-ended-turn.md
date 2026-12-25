# Agent Note: Manual continuation after any ended turn

Status: implemented

English | [中文](2026-12-21-manual-continuation-after-any-ended-turn.zh.md)

## Problem

Users need a new request after a turn ends for any reason: successful completion, interruption, cancellation, a provider error outside the former recovery allowlist, or a turn seeded by a non-user source such as the task manager. Browser history windows can omit the ended turn, and a copied transcript is unsuitable as a gate. A source-specific boundary also hides an otherwise valid idle composer for scheduled, webhook, or task-manager work.

## Decision

The Session API owns the fixed-size `conversationContinuation` projection. While a turn is active it records whether an appended message entered the turn: any non-empty `user/message` or an empty retry `user/message`; each `turn/start` resets that state. A `turn/end` for an admitted turn publishes its sequence through the wire view; unseeded messages, replacement messages, empty ordinary messages, and non-empty retry messages never qualify. This applies to every `TurnEndReason` and every provider failure code without a manual allowlist.

An empty `prompt.content` request is admitted only in queue mode for an idle ordinary Session whose projection publishes a qualifying ending and whose inbox has no pending `next-turn` input or `next-step` ordinary user message. Non-waking injected context remains admissible and accompanies the request. The existing prompt path records an empty retry `user/message`; the `conversationContinuation` schema version is 6 so older checkpoints refold from complete history.

The composer offers the play action when the projection is present and the composer is empty, idle, ordinary, unlocked, and free of pending uploads or blocked state. Clicking continues with the existing prompt path and the fixed identity checks; drafts, attachments, active work, pending input, and other existing guards keep their behavior. This supersedes the failure-only eligibility decision in [Manual generation continuation](../../archived/feature/2026-10-26-manual-generation-continuation.md) while retaining that note's prompt, projection, and admission mechanism.

## Alternatives considered

**Keep the fixed failure-code allowlist.** Successful and cancelled turns would remain dead ends despite an admitted user request.

**Restrict admission to the `user` source kind.** A turn started by the task manager or another non-user producer would still present a disabled composer with no Continue action after it ends.

**Derive eligibility from the loaded transcript.** Paging and partial windows would make Host admission depend on browser history; a complete-history projection already supplies the authoritative fact.

**Add a separate continuation operation.** Duplicates prompt admission, inbox wakeup, deduplication, and durable message recording.

## Consequences

Any ended turn that recorded a non-empty user message or an empty retry now offers the explicit action, regardless of the message source. Blank Sessions and turns with neither qualifying message remain ineligible. Ordinary empty-draft Enter stays inert, and all existing activity, draft, attachment, subagent, block, and pending-input guards remain in force.

## Verification

Projection tests cover every provider failure code and every `TurnEndReason`, including all cancellation causes, plus admitted task-manager messages, empty retry, replacement, empty ordinary, non-empty retry, restoration, and outdated checkpoints. Host scenarios continue after both failure turns and completed task-manager-seeded turns. Client tests cover the projected action and empty submission after a completed turn.
