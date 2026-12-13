# Agent Note: A boot document whose revisions are gone recovers by reloading once

Status: implemented

English | [中文](2026-12-12-stale-boot-document-recovery.zh.md)

## Problem

The Host serves client plugin code only at the revisioned URLs the current graph advertises: [`bundleResource`](../../../../packages/client/modules/src/index.ts) answers every other revision with 404 instead of aliasing newer bytes. A document composed before a rebuild therefore names revisions nothing serves, and every bundle it requests fails. That failure is indistinguishable from a broken plugin at the boot audit — the audit rejects the boot with `web boot: N required entries did not activate` — and the page stays dead, because only a re-fetched document names the current revisions.

The observed instance: `@deepseek-ai/dsh-client-ui-react`'s one-resource combo answered 404, so the row never registered the `react` and `react/jsx-runtime` modules it provides; [`ui-primitives`](../../../../packages/client/ui-primitives/README.md) and [`ui-dockkit`](../../../../packages/client/ui-dockkit/README.md) then failed with `require("react/jsx-runtime") missed the module table`, [`ui-renderer`](../../../../packages/client/ui-renderer/README.md) failed importing that dependency, and the six required rows downstream of the renderer failed with it. Every other reported entry was that cascade, not an independent fault. The tab had been open across a rebuild, and nothing inside a dead boot can fetch the graph it lacks — the HMR stream that would deliver a fresh baseline is itself a boot row.

A narrower race reaches the same 404 without an old tab. A document's row URLs are composed into the page and fetched afterwards, so a rebuild that recomposes the graph between those two moments replaces the very URLs the page is about to request. The Host already retained one prior generation, but only its startup batches: a one-resource row or a chunk URL of the replaced generation answered 404.

## Decision

A bundle script that cannot be fetched is the recovery signal, so the module system reports it and the shell decides what to do. [`ClientBundleUnavailableListener`](../../../../packages/client/modules/src/client/manifest.ts) observes every URL whose transport rejects, ahead of the retry and the one-resource fallback, and contains its own failure: an observer that throws leaves the transport failure as the import's failure. A failure to *fetch* is reported; a script that loads without registering, a duplicate registration, and a throwing factory are not, because none of them is a revision problem.

[`AppWebEntry`](../../../../packages/client/web/src/boot.ts) reloads the document once per boot-graph revision while the boot audit is unsettled. The attempt is guarded in the tab's `sessionStorage` under the revision the document itself carries, so a bundle that is genuinely missing reports its boot failure on the second attempt instead of reloading again, and a carrier that denies storage reports the failure without attempting a reload. A successful audit clears the guard, so a later document in the same tab can attempt its own recovery. After the audit settles, a bundle failure belongs to one feature — a lazy chunk or an HMR replacement — and costs that feature, not the page.

[`compose`](../../../../packages/client/modules/src/index.ts) retains the advertised responses of the generation it replaces: its batches and its one-resource rows, whose bodies were snapshotted when it composed them. A request that races the recomposition into which it was composed still resolves the URL its own graph carries, whichever advertised resource it names, and the recomposition after that drops the generation. Chunk responses are excluded. Each of them reads its file when its body materializes, so retaining one would serve another revision's bytes under the revision its own URL names — the aliasing the 404 rule exists to prevent.

## Alternatives considered

**Serve the current bytes at an older revision.** A stale URL could simply answer with whatever the file holds now. Rejected: a page would then mix generations — two `react` copies, or a factory built against bytes its own graph does not describe — and the immutable-delivery guarantee that makes revisions comparable is what the whole arrival protocol rests on.

**Reload on any bundle failure, unbounded.** Rejected: a bundle that is missing for a real reason reloads the tab forever, which also erases the diagnostic the boot page exists to show.

**Reload on any boot failure.** Rejected: an activation error, a manifest violation, or a missing bootstrap facade is not a revision problem, so a reload cannot fix it and only delays the report.

**Guard the recovery in `localStorage`.** Rejected: the guard describes one tab's last attempt, and a marker shared by every tab would suppress the recovery where it is needed.

**Retain chunk responses with the advertised ones.** Rejected as above: a retained chunk response would later serve the file's current bytes at the revision its URL names.

**Retain more than one generation.** Rejected: retained bodies are the memory cost of this tolerance, and one generation covers a request that races one recomposition. A page older than that is the stale-document case the reload recovers.

**Recover by re-fetching only the graph.** Rejected: the client already receives a fresh baseline when the plugin-events stream reconnects, but that stream is a boot row, and a document whose own row URLs are gone never gets far enough to run it.

## Consequences

A tab left open across a rebuild recovers by itself, and the cascade of misleading per-plugin reports disappears with it. A bundle that is missing for a real reason now costs one extra document load per boot-graph revision before the boot page reports it, and a tab that denies storage loses the recovery rather than looping.

The race tolerance now covers everything the Host advertises, so a request composed into a page survives one recomposition of the graph. The cost is memory: one prior generation of advertised response plans, and any of their bodies a client had already requested, stay referenced until the next recomposition — as the startup batches alone did before.

A package-asset reference is a plain stylesheet or image URL rather than a script transport, so a stale asset 404 does not reach this recovery; it surfaces as the missing image or stylesheet. The reload also re-runs whatever the page had done before boot failed, which the boot page never lets a user interact with.
