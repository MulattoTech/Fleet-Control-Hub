# M-TechLabs Orchestration MCP and migration bridge

This package is a local, authenticated control boundary for Orchestrator.inc and
`stablyai/orca`. It preserves existing Git worktrees and provider-native session
material, records migration plans and ownership in SQLite, and exposes a small
typed MCP tool surface. It does not dispatch work when it starts.

The initial integration is pinned to Orca **1.4.294** and a specific local
Orchestrator daemon binary. Updating either application requires requalification.
The Windows Orca desktop runtime must be running; its headless service is not
available on Windows in this version. The packaged desktop uses its normal
`%APPDATA%/orca` profile. `ORCA_USER_DATA_PATH` selects that profile for CLI calls;
it does not relocate the packaged desktop's data.

## Qualification boundaries

Three results are deliberately separate:

1. **Bridge tests:** authentication, persistence, admission, export, recovery,
   duplicate prevention and non-destructive rollback.
2. **Isolated execution:** two new Luna Medium workers in a separate clone of
   MJobs, with distinct native sessions, saved native goals, observed settings,
   completion, and unchanged workspace content.
3. **Existing-session migration:** a persistent exclusion honored by the source
   dispatcher and recovery loop, plus the same provider-native conversation
   resumed under the destination's supervision.

The initial live source adapter is inspection-only. It does not claim that a
bridge lock can prevent the independent source application from restarting a
worker. Its persistent source-fence capability is false. Orca's supported
supervised launch commands do not take an existing provider-native session ID;
this adapter consequently reports native session resume as unqualified. Real
handoff requests remain **HOLD** until those capabilities are implemented and
verified. Opening a worktree does not transfer worker ownership.

There is no full-fleet-cutover tool. The durable allowance is two distinct workers
over the lifetime of the configured state directory, including retries and
rollback. Lease expiration never transfers ownership. A new operation ID cannot
reuse an already owned worktree or native session to evade admission.

## Runtime

Use Node **24 or later**. Install exactly the locked dependencies:

```powershell
npm ci --ignore-scripts
npm test
```

Put machine-specific configuration and operational state outside this repository.
Copy `config.example.json` to a private directory, set absolute paths, and pin the
source CLI and actual daemon hashes. Select the source explicitly; discovery
never falls back from API authentication to a subscription profile.

On Windows, restrict the state directory ACL to the current operator, SYSTEM and
Administrators before generating credentials. On POSIX, use mode 0700 for the
directory and 0600 for the files. The Windows deployment does not grant additional
privileges to the service.

```powershell
node src/main.mjs init-auth --config H:/private/orchestration/bridge.local.json
node src/main.mjs discover --config H:/private/orchestration/bridge.local.json
node src/main.mjs status --config H:/private/orchestration/bridge.local.json
node src/main.mjs serve --config H:/private/orchestration/bridge.local.json
```

`scripts/launch.mjs <absolute-config>` starts a detached local service with a log
and PID receipt. It refuses to start a second process on an occupied port. A logon
task can run that launcher; cold startup remains observational.

## MCP clients

The HTTP endpoint is `POST http://127.0.0.1:4330/mcp`. It requires a distinct,
bridge-issued bearer credential. The read and operate credentials are different
files; the read credential cannot enumerate or execute mutation tools. The SDK
supports its modern transport and legacy stateless client compatibility.

For a local stdio client, configure Node with these arguments:

```json
{
  "mcpServers": {
    "mtech-orchestration": {
      "command": "node",
      "args": [
        "H:/path/to/orchestration-bridge/src/main.mjs",
        "stdio",
        "--config",
        "H:/private/orchestration/bridge.local.json"
      ]
    }
  }
}
```

Stdio uses the local OS process owner's access to the protected configuration and
pipes, and defaults to read scope. Add `--operate` only for an authorized local
operator client. No provider credential is placed in client examples or passed
to the bridge HTTP client. This package does not create a remote OAuth connector
or publish a public endpoint. A ChatGPT Web remote connection requires a separate
authenticated gateway and enrollment; local bearer auth is not OAuth.

| Tool | Scope | Behavior |
| --- | --- | --- |
| `discover_orchestrators` | read | Inspect configured instances and capabilities |
| `list_projects` | read | List projects and report unavailable sources |
| `list_agents` | read | List current project sessions |
| `get_fleet_status` | read | Read source, target, ownership and qualification status |
| `pilot_status` | read | Read stored pilot results without ownership or journal writes |
| `export_project` | operate | Create a private preservation archive |
| `plan_migration` | operate | Persist a dry run for one or two explicit workers |
| `adopt_worktrees` | operate | Register existing paths, with no worker launch |
| `migrate_agent` | operate | Capability-gated handoff with an operation ID |
| `verify_migration` | operate | Verify exclusion and exact continuity |
| `rollback_migration` | operate | Restore ownership after proving target quiescence |
| `start_pilot` | operate | Start only the configured two isolated workers |
| `verify_pilot` | operate | Observe existing workers and record native-session ownership and qualification |
| `rollback_pilot` | operate | Stop owned pilot workers while retaining their work |

There are no arbitrary shell, upstream URL, executable path or global concurrency
arguments in the MCP surface. Host and Origin validation precede authentication;
the listener is restricted to IPv4 loopback. Fleet Control uses only the read
credential, on the server side.

## Export and worktree adoption

Exports are private operational data and must not be committed to Git. They
include source identity, exact native session IDs and cwd, native goals,
assignment text, source revisions, account references, project configuration,
campaign metadata, separate staged/unstaged binary patches, untracked-file blobs,
symlink text, referenced native transcripts and online SQLite snapshots of the
native conversation/goal/queue stores. Auth files are left in place and are not
included. Ignored files remain in their original worktrees and are not exported.

The source stays live. Each SQLite backup is consistent, but the project-wide
archive is explicitly a **live, non-atomic capture**. Changed files, absent goals,
missing native histories, conflicts, dirty submodules and size bounds produce
explicit incomplete evidence. `complete:false` must never be presented as a
verified handoff checkpoint. Export data includes its capture limits and hashes.

Adoption checks the primary Git root, canonical worker paths and common Git
directory, inspects Orca project hooks, then uses the official `repo add` and
external-worktree-visibility interfaces. It does not move files or run setup
scripts. Before/after checks distinguish confirmed preservation from concurrent
source changes. Adoption rollback restores visibility metadata and retains any
new repository registration, worktree and provider session.

If the final pilot adoption rollback loses its response, the controller retains
that pending intent. It can reconcile that one step from the adapter's raw
profile metadata only after worker stops, ownership releases and coordinator
closure are confirmed. It never repeats the uncertain metadata mutation, and
unproven outcomes remain on hold.

## Isolated pilot

Prepare a separate clone with its own Git common directory, a coordinator at the
primary clone, and exactly two linked worktrees. The controller validates those
relationships before reserving its two slots. It refuses production worktrees.
Each worker has this reviewed local `.codex/config.toml`:

```toml
model = "gpt-6-luna"
model_reasoning_effort = "medium"
service_tier = "default"
sandbox_mode = "read-only"
approval_policy = "never"
```

Read-only status calls return the last stored pilot evidence. They never claim
native sessions, change reservations, or record qualification. Refresh evidence
explicitly through the operate-scoped `verify_pilot` tool or the CLI:

```powershell
node src/main.mjs pilot-verify --config H:/private/orchestration/bridge.local.json
node src/main.mjs pilot-status --config H:/private/orchestration/bridge.local.json
```

The verification command observes the existing two workers; it does not launch
additional workers. Fleet Control receives the stored result and its observation
timestamps without performing verification on the viewer's behalf.

Requested settings are not sufficient evidence. Native Codex records and turn
context must prove the actual model, effort and Fast-off setting; native goals
must be saved separately from the orchestration task description. Unknown values
remain unknown. The task only reports Git state and does not edit, commit, push,
spawn helpers or contact production orchestrators.

Every external action is journaled before execution. If a launch reply is lost,
the runner holds the pending action. It never repeats a fresh launch merely
because the receipt was not written. Rollback reconciles only bridge-owned
dispatches, verifies they have stopped, restores adoption metadata and preserves
all resulting files. It cannot reset branches, delete worktrees or refund the
two-worker allowance.

## Fleet Control

The parent repository contains a read-only status adapter and companion page.
The companion listens on `127.0.0.1:4331` and calls `get_fleet_status` using the
private read credential. Existing Fleet navigation can link to it without
restarting the live Hub or invoking its embedded controller's startup logic.
The staged Hub route is available for a separately verified maintenance restart.

## Validation and limitations

The suites cover actual SDK clients over HTTP and stdio, scope isolation, denied
hosts/origins, SQLite WAL backup, native session/goal provenance, binary Git patch
restoration into a different clone, concurrent mutation detection, cross-process
admission races, lost receipts, stale plans and preservation during rollback.
Fixture-adapter passes establish bridge behavior, not live source-to-target
continuity. The qualification report records live observations separately.

Windows cannot run the symlink test when the current token lacks symlink-creation
privilege; that platform limitation is reported as a skip rather than a pass.

Primary references: [Orchestrator CLI](https://docs.orchestrator.inc/cli/),
[Orca v1.4.294](https://github.com/stablyai/orca/tree/v1.4.294),
[Orca orchestration](https://orca.dev/docs/cli/orchestration),
[Orca MCP management](https://orca.dev/docs/agents/mcp-servers), and the pinned
official MCP TypeScript SDK packages in `package-lock.json`.
