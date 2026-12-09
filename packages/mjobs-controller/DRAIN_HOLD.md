# MJobs graceful wind-down hold

The MJobs controller keeps a successful graceful wind-down held until an explicit release of the observed generation. A quiet observation is historical evidence for the configured project. It does not establish that the shared Agent Orchestrator daemon, every provider process, or every independent ingress is stopped.

## State and observations

Chat activity becomes exited only when the controller is positively verified stopped. Missing, unavailable, unverified, starting, and unsupported Chat states remain unknown. Unsupported session modes and duplicate IDs cannot establish quiet completion or become automatic exit targets. Targets must carry the exact configured project ID; display names do not establish project ownership.

A drain disables automatic dispatch, establishes its durable intent and state, and then begins asynchronous inspection. It exits eligible idle sessions in bounded batches. Completion retains enabled=true and stops further drain polling. Restart retains that completed hold without repeating exits.

Each accepted hold has an opaque, nonsecret generation. Legacy completed records without a generation remain held and receive a stable token derived from their exact original bytes. A new hold begins with new processed acknowledgements and retains the previous generation in history.

## Durable records and interruption

The state file is drain-state.json. Its companion drain-state.json.initialized records that a state has existed and, while a new hold or release is incomplete, the matching hold intent.

- A missing state after initialization, malformed state, unreadable file, directory in place of a file, or unresolved intent is held.
- The intent is persisted before replacing an older released state. If that replacement fails, the old state is preserved and the surviving intent prevents restart admission.
- Release first persists the released state and then clears only the matching intent. A failure between these steps remains held. A valid partial release can be retried using its observed generation.
- If even the intent cannot be persisted, the drain request fails before native submission. It is not an accepted durable drain. Local dispatch is disabled; a storage failure cannot create a durability guarantee.
- State is bounded to 1 MiB and the initialization record to 4 KiB. History is retained. Exceeding the supported bound blocks further mutation rather than discarding prior records.

State commits compare the exact previously observed bytes immediately before replacement. A changed or unreadable durable generation observed after an await stops the old continuation. This is a local controller protocol, not a cross-process filesystem transaction or a replacement for exclusive controller ownership.

Every exit request is persisted as in flight before submission, with its generation, request ID, target identity, and observation time. Successful acknowledgements are recorded; a new drain does not reuse an earlier hold's acknowledgement. A definite rejection before native submission may be retried. A timeout or unknown submitted outcome remains pending and is neither replayed nor treated as proof of exit.

Explicit release is refused while a drain observation, notification, or exit is in flight, or while a durable native outcome is unresolved. Such an outcome needs separate verification and reviewed reconciliation. This change supplies no force-release or automatic deletion of uncertainty.

## Local admission boundaries

While held, the POST router allows the exact pause, drain, cancel-drain, emergency, restore-pause, Startup-cancel, and Startup-reconcile controls, subject to their existing emergency and concurrency checks. Other POST routes are denied before mutation. Request bodies and asynchronous manual paths recheck the hold.

Start, Startup, restore, dispatch enable/rollback, provider-backed plan saves, and native send/spawn/resume/restore boundaries recheck admission. Manual exit-agent and kill are also fenced. The drain's own stop notice and exit use a narrowly scoped current-generation exemption. A stale generation cannot use that exemption.

The queued standard-user launcher checks the same durable hold before native identity inspection and again before its synthetic/native start adapter. It distinguishes a missing file from denied or unreadable state. Its parser validates strict JSON, exact required keys and field types, and UTF-8. A UTF-8 BOM is accepted for the state and rejected for the initialization marker, matching the Node reader. UTF-16/32 records, comments, trailing commas, root arrays, and coercible schema values do not permit admission.

Startup reconciliation remains a metadata/readback operation. It cannot release the hold or report a held generation as ready/resumable. Reviewed restore completion rechecks the durable hold before committing its result.

## Explicit release

The dashboard sends only the generation currently observed by the user. Missing, stale, unverified, and pending generations cannot release the hold. Release leaves both automatic dispatch modes disabled and does not start a session, restore a fleet, or clear the independent emergency latch. Resume/start remains a separate supported action with its existing checks.

The UI describes completed wind-down as a held historical observation. A legacy completion response without a current generation is shown as stale, not as a current zero-runtime assertion.

## Qualification and scope

The candidate was prepared from the exact deployed MJobs controller source at Fleet-Control-Hub commit ecda2a6a665adfb4b2f64acec69d6103fb1e53af. It changes only this controller package and its package hashes. No installed controller, scheduled task, daemon, provider session, original source tree, live database, security setting, or ACL was changed by qualification.

The focused suites are:

- node packages/mjobs-controller/test-drain-hold.js
- node packages/mjobs-controller/test-drain-ui.js
- pwsh -NoProfile -File packages/mjobs-controller/test-drain-launcher.ps1

The Node fixtures use temporary synthetic roots or in-memory native adapters. The PowerShell suite loads only the decision functions and supplies explicit stub token, daemon, UI, and start adapters. Its unreadable-file cases use exclusive fixture handles, without ACL changes. Existing affected Start, Startup, restore, dispatch, plan, and concurrency suites also passed. The broad live browser/control suites were not executed.

Direct AO API/CLI access, independent launchers, standalone scheduled tasks, and other project ingress remain outside this local fence. Before using this candidate as part of retirement, the integration owner must separately establish the actual installed source binding, exclusive controller ownership, complete project-specific ingress control, current native quiet evidence, preservation, and restore admission. This candidate alone does not satisfy Agent Orchestrator retirement or native archival completion.
