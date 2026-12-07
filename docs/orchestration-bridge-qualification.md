# Orchestration bridge qualification

Qualification session: **2026-12-06, America/Chicago**. Final source-preservation check: **2026-12-06 23:49:03 CST** (2026-12-07 05:49:03 UTC).

**Migration and execution qualification: HOLD. Pilot controller: ROLLED_BACK.** The bridge, authenticated MCP interfaces, preservation export, existing-worktree registration, and rollback have been exercised. The isolated two-worker pilot reached real Codex sessions with the requested model and reasoning effort, but exhausted destination ChatGPT quota before completing its tasks. Both pilot workers and their coordinator were subsequently stopped, ownership was released, prior metadata was restored, and pilot worktrees and native history were retained. Existing-session migration and production fleet cutover remain unqualified. No production cutover was performed.

This public report contains aggregate observations and implementation references. Machine-specific configuration, private exports, provider transcripts, session identifiers, account details, credentials, and credential fingerprints remain outside the repository.

## Installed applications and capability boundary

| Component | Observed build or identity | Qualification consequence |
| --- | --- | --- |
| Primary Orchestrator.inc installation | Source checkout at commit prefix `9c994970` | Explicitly selected and inspected; its running daemon was preserved. |
| Secondary Orchestrator.inc installation | `0.15.10-nightly.202612052122` | Independently located and identified; its running daemon was preserved. |
| Correct Orca application | `stablyai/orca`, release `1.4.294` | Windows desktop runtime and version-matched native CLI were exercised. |

Orca's packaged Windows desktop uses its standard application profile. The CLI's `ORCA_USER_DATA_PATH` override selects a profile to contact; it does not relocate the packaged desktop's data. The adapter checks both the CLI version and the responding runtime's version and reachability before mutation. A successful status command reporting `not_running` does not enable mutation capabilities. These behaviors were checked against the tagged [desktop startup source](https://github.com/stablyai/orca/blob/v1.4.294/src/main/startup/configure-process.ts) and [runtime status contract](https://github.com/stablyai/orca/blob/v1.4.294/src/shared/remote-runtime/session-graph/runtime-session-contracts.ts).

Windows requires the desktop runtime for this integration. The headless `orca serve` route is not qualified on Windows. Updating the source daemon or Orca requires requalification.

### Does either application have MCP?

The implemented bridge exposes both providers through its own authenticated MCP tools. A built-in, externally callable Orchestrator.inc orchestration MCP was **not verified** in this qualification.

Orca has commands for configuring MCP servers used by its agents. That capability does not establish an externally callable orchestration-control MCP endpoint. The bridge therefore uses Orca's official CLI and its authenticated local runtime transport. It reports `externalControlMcp: false` for the unverified native capability. See the tagged [Orca MCP command specification](https://github.com/stablyai/orca/blob/v1.4.294/src/cli/specs/mcp.ts) and [orchestration command specifications](https://github.com/stablyai/orca/blob/v1.4.294/src/cli/specs/orchestration-worker-specs.ts).

The bridge provides loopback HTTP MCP with separate read and operate credentials, plus local stdio MCP controlled by the operating-system process owner. Read credentials cannot enumerate or execute mutation tools. No provider credential is supplied to MCP clients. A public remote OAuth connector is outside the implemented deployment.

Relevant implementation: [MCP server](../packages/orchestration-bridge/src/mcp-server.mjs), [Orca adapter](../packages/orchestration-bridge/src/adapters/orca.mjs), and [package documentation](../packages/orchestration-bridge/README.md).

## Preservation export

The live MJobs export captured:

| Evidence | Observed result |
| --- | --- |
| Source session records | 104 |
| Distinct worktree captures | 104 |
| Worktree captures complete and stable during their checks | 104 |
| Preservation artifacts | 211 |
| Native goals found | 93 |
| Sessions without a verified native goal | 11 |
| Native session/history unavailable in the selected source profile | 1 |

The 104 stable worktree captures establish preservation evidence for their capture intervals. They do not make the entire export a complete migration checkpoint: missing goals and unavailable native history remain explicit gaps.

The source stayed live. Individual SQLite snapshots are consistent, while the project-wide export is a **live, non-atomic capture**. Source records changed after the export. Export totals and later adoption totals describe different observations and must not be combined as if they were a single fixed inventory.

The preservation archive retains available native session and goal data, staged and unstaged changes, untracked-file content, project and campaign context, and provenance. Authentication remains in its original source locations and is excluded from the archive. Ignored files remain in the original worktrees. Private archive contents are not part of this public repository.

The subsequent private integrity verification passed: the manifest digest matched, and all 329 referenced files passed their checks, covering 208 patches, 107 native artifacts, and 14 untracked-file blobs. The verified archive totaled 1,030,156,081 bytes, with zero integrity failures. This integrity result does not erase incompleteness: the archive still records `complete:false` and 13 metadata errors (11 missing native goals, one missing native session, and one missing native history).

The archive contains patches and native database/history material. The original Git common directory stays in place; this implementation did **not** produce a portable Git bundle.

## Existing-worktree registration

The live registration operation verified **103 requested worktree paths** in Orca and confirmed preservation of all adopted paths. It skipped two source entries: one became unavailable during concurrent source activity, and another had no worktree available.

Registration used existing paths. It did not move, reset, delete, or recreate worktrees; rerun setup; launch source or target sessions; or transfer worker ownership. The operation recorded **zero source session starts, zero target session starts, and ownership transfer false**.

The adapter records prior external-worktree visibility before changing it. Its rollback restores that metadata and retains repository registration, files, worktrees, and provider sessions. Exact path recognition is required before a registration is reported complete. Tagged upstream evidence: [repository CLI handlers](https://github.com/stablyai/orca/blob/v1.4.294/src/cli/projects/repo.ts) and [existing-worktree worker semantics](https://github.com/stablyai/orca/blob/v1.4.294/src/cli/specs/orchestration-worker-specs.ts).

## Migration dry run and ownership fencing

The migration dry run remains **HOLD** for two independent reasons:

1. **Durable source exclusion is unqualified.** A bridge reservation does not prove that the independent source dispatcher or its recovery loop will refrain from restarting the same worker. The live source adapter therefore reports its durable source-fence capability as false.
2. **Provider-native resume under destination supervision is unqualified.** Orca's verified supervised launch commands do not accept an existing Codex native session identifier. Worktree registration and a new task prompt do not establish native conversation continuity.

The bridge keeps worktree and session reservations in durable state, applies a shared two-worker allowance, fences conflicting ownership, and records intents before external mutations. Unknown launch outcomes remain on HOLD rather than triggering fresh launches. These controls protect bridge operations; they are not presented as a source-native dispatch fence.

There is no full-fleet-cutover tool. Production migration requires verified source exclusion, native session and goal continuity, preserved authentication, destination quiescence and rollback evidence, and **explicit approval for the full cutover**.

## Isolated two-worker Luna Medium pilot

The pilot used a separate clone and two linked worktrees whose common Git directory differed from production. It created exactly two supervised workers, without helper workers or production edits. Both reached distinct real Codex sessions.

| Qualification requirement | Live observation | Result |
| --- | --- | --- |
| Exactly two admitted workers in isolated worktrees | Two workers and two unique native sessions observed | Observed |
| Requested model | Native records showed `gpt-6-luna` for both | Observed |
| Requested reasoning effort | Native records showed `medium` for both | Observed |
| Effective Fast disabled | Scoped configuration requested the default service tier, but native turn context omitted effective service-tier evidence | Unproven |
| Native saved goals | No native goals were observed for either session | Unproven |
| Task execution and completion | Both provider terminals reported exhausted ChatGPT weekly quota; no task tool calls or completion were observed | Blocked |
| Quiescence after rollback | Both worker PTYs and the bridge-owned coordinator PTY were confirmed terminated; ownership was released | Proven for pilot rollback |
| Expected authentication mode | Pilot configuration expected API-key mode; observed Orca-managed mode was ChatGPT | Mismatch |
| Source authentication preservation | Both source authentication files remained byte-for-byte identical to baseline in the final post-rollback check | Proven for both recorded files |

The expected API-key mode came from the intended source-profile selection. It was not evidence that Orca had selected that profile. The observed destination authentication mode is reported explicitly.

Orca reported `worker.state=ready`, `stage=input_accepted`, and `dispatch.status=dispatched`. Those fields establish launch and input acceptance. They do not establish successful task execution. The projection's activity was `done`, while its outcome remained `in_progress`; the provider had ended a turn on a quota error. The bridge correctly retained HOLD rather than treating readiness or a native session ID as qualification.

No additional worker was started to work around the quota failure. The two-worker lifetime allowance remains consumed even after rollback. Implementation: [pilot controller](../packages/orchestration-bridge/src/pilot.mjs).

### Authentication and resume limitation

The pinned Orca CLI supports `account list --agent codex` and host-level `account select --agent codex --account <selection>`. It does not expose a per-dispatch account, API-key, environment, native-home, or native-session-resume flag on `worker-start`.

Selecting `system` refers to the provider's system sign-in, with Orca's documented runtime routing; it does not select an arbitrary Orchestrator-managed profile. The Codex account-add CLI uses device authorization. The internal managed-account import requires an OAuth-derived account identity and is not a verified route for an API-key-only source profile.

Changing the environment of a later CLI call would not change an already-running worker process. Reusing a terminal with `worker-start --terminal` or using `--retry-of` creates a new dispatch. No supported, verified operation was found that could switch these two active dispatches to the source API profile and resume their exact native sessions while preserving current dispatch ownership and leaving shared authentication unchanged. No account switch or credential-copy workaround was performed.

Primary tagged sources: [account commands](https://github.com/stablyai/orca/blob/v1.4.294/src/cli/specs/account.ts), [Codex login handler](https://github.com/stablyai/orca/blob/v1.4.294/src/cli/accounts/account.ts), [managed-account registration](https://github.com/stablyai/orca/blob/v1.4.294/src/main/codex-accounts/account-management/codex-account-registration.ts), [home routing](https://github.com/stablyai/orca/blob/v1.4.294/src/main/codex-accounts/runtime-home/routing/runtime-home-service-home-routing.ts), and [launch flags](https://github.com/stablyai/orca/blob/v1.4.294/src/cli/specs/agent-launch.ts).

## Completed pilot rollback

**Final controller state: `ROLLED_BACK`, `pending:null`, `error:null`; qualification remains `HOLD`.** Both workers returned `state=stopped` with `close.ptyKilled=true`, both resources returned `state=released`, and both bridge ownership reservations were released. The bridge-owned coordinator also closed with proven PTY termination.

The first metadata rollback returned HOLD because the upstream CLI projected an inherited visibility override as its effective `hide` default. The valid upstream command is `inherit`; substituting an explicit `hide` override would change the original preference. A version-pinned, read-only inspection of the authoritative repository metadata subsequently proved the exact pilot repository had no explicit visibility override, which is the intended inherited state. No additional upstream metadata write was issued for that inspection.

The adapter preserves raw override provenance for future adoption and exposes an observation-only reconciliation method. It validates the active profile, SQLite schema, document version, revision, content hash, exact repository identity, and bounded document size. The controller cleared only the matching pending adoption-rollback action after all owned processes had stopped and the adapter explicitly confirmed the prior inherited value. This completed reconciliation without repeating the upstream metadata write. Tagged upstream explanation: [repository visibility projection](https://github.com/stablyai/orca/blob/v1.4.294/src/main/runtime/rpc/workspace-client-views/repo-visibility-projection.ts).

The post-rollback preservation check found both pilot worktrees complete and unchanged. Both native session records and both transcripts were retained, with neither session archived (`archived:0` for both). Rollback closed pilot processes and restored pilot registration metadata; it preserved provider history and worktree contents.

For these supervised terminal workers, a stop must prove the exact agent process has exited. Issuing a terminal close is insufficient: Orca may return `stop_unknown` even when `processAction` says `closed_agent_terminal`. A release result of `retained` or `release_pending` likewise does not prove cleanup. The controller accepts confirmed stopped workers followed by `released` or `already_released` resources, and retains ownership when proof is incomplete.

Rollback must preserve resulting files and provider history, restore only recorded adoption metadata, and keep the two-worker allowance consumed. It must not reset branches, delete worktrees, restart production, or silently retry an ambiguous mutation. Upstream behavior was checked against [single-worker stop](https://github.com/stablyai/orca/blob/v1.4.294/src/main/runtime/rpc/methods/orchestration/worker/stop/single-worker-stop.ts) and [release completion](https://github.com/stablyai/orca/blob/v1.4.294/src/main/runtime/rpc/methods/orchestration/worker/release/worker-release-completion.ts).

## Fleet Control and process preservation

Fleet Control integration uses the bridge's read credential and an observational companion status page. Starting the MCP service or companion page does not start workers, dispatch tasks, migrate sessions, or transfer ownership.

The local MCP listener is on loopback port **4330**, and the companion UI is on loopback port **4331**. The existing Fleet page at port **4320**, path `/fleet`, returned HTTP 200 and exposed the companion link. UI verification passed.

**The live Hub was not restarted and must not be restarted as part of this integration.** Its embedded controller startup behavior has not been qualified as harmless to existing work. Any staged Hub route requiring a restart belongs to a separately reviewed maintenance action.

The final preservation check at 23:49:03 CST confirmed both source authentication files still matched their original bytes. Both source daemon processes and the original Hub process remained present with the same executable identities. MJobs remained **RUNNING**, at observed campaign revision **665**. Source inventory fluctuated between 104 and 105 during ongoing work; that activity does not change the earlier export's capture counts.

## Validation

Final automated test results:

| Suite and platform | Tests | Passed | Failed | Skipped |
| --- | ---: | ---: | ---: | ---: |
| Orchestration bridge — Linux | 98 | 98 | 0 | 0 |
| Orchestration bridge — Windows | 98 | 97 | 0 | 1 |
| Fleet Control root suite | 223 | 223 | 0 | 0 |

The Fleet root result includes 19 integration tests. The Windows skip was the symlink-creation case under a token without the necessary privilege; it is recorded as a skip. A Windows CRLF-sensitive preservation fixture was corrected to disable automatic line-ending conversion and compare original file bytes.

The implementation tests cover authenticated HTTP and stdio MCP, read/operate separation, admission and ownership conflicts, durable recovery, non-destructive Git preservation, native session/goal provenance, lost mutation receipts, read-only status behavior, and rollback reconciliation. These tests establish bridge behavior; they do not establish successful live native-session migration.

Live MCP checks also passed:

| Check | Observed result |
| --- | --- |
| Read credential tool enumeration | 5 tools |
| Operate credential tool enumeration | 14 tools |
| Missing or incorrect credentials | HTTP 401 |
| Disallowed Host or Origin | HTTP 403 |
| Start and verify operations with read credential | Denied |
| Read-only inspection and status | All journal tables unchanged |
| Status response | 1,018 ms in the recorded request |

The status response time is a single observation, not a latency benchmark. The deployed MCP is a local authenticated service, not a public remote OAuth connector.

UI verification passed. Package-integrity checks covered 49 BabyTracker files, 220 MJobs files, and 16 session-lifecycle files.

## Source backup and remaining qualification gates

The source backup destination is [MulattoTech/Fleet-Control-Hub](https://github.com/MulattoTech/Fleet-Control-Hub), branch `ai/chatgpt/orchestration-bridge-20261206`. This report accompanies the implementation in the same backup commit. Private configuration, credentials, native transcripts, and preservation archives remain outside the public source tree. The repository's commit history records the resulting revision.

Passing bridge tests and completed rollback establish the implemented controls and preservation evidence. They do not qualify the blocked execution pilot. Execution qualification still requires the intended authentication mode, effective service tier, native saved goals, and successful task execution. Production migration additionally requires native-session continuity and durable source exclusion. The shared two-worker allowance has been consumed; this implementation does not silently launch replacements.

Full fleet cutover remains disabled and requires **explicit approval after qualification**. MJobs continues under its original running source orchestration.

Release reference: [stablyai/orca v1.4.294](https://github.com/stablyai/orca/releases/tag/v1.4.294).
