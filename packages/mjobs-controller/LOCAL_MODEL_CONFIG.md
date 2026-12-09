# Explicit LM Studio configuration preparation

The maintained MJobs controller package provides an optional command for inspecting
a local LM Studio model inventory and preparing a separate OpenCode provider
configuration. It performs no work when imported. A command and an endpoint are
required; provider discovery, model selection and configuration format are never
inferred from the environment or installed software.

This command is separate from Fleet startup, dispatch and monitor routes. It
does not start or stop a server, run OpenCode, perform inference, download models
or packages, change a default provider, or read and change credentials. Existing
Ollama, Codex, default-provider and read-only monitor behavior is preserved.

## Commands

Run the maintained source with Node:

~~~text
node local-model-config.js --help
node local-model-config.js models --endpoint http://127.0.0.1:1234/v1
node local-model-config.js prepare --endpoint http://127.0.0.1:1234/v1 --model lmstudio/qwen-coder --opencode-format v1 --output-directory H:\Owned-LMStudio-Config
~~~

The examples require a server and a model already made available separately. The
output directory must already exist and be owned by the caller. The command never
creates directory trees. Use a dedicated local directory for these nonsecret
configuration files.

The models command issues one GET request to the selected endpoint's /models
route. The prepare command validates its arguments and output scope first, then
obtains a fresh inventory. It creates a configuration only when the exact selected
model appears in the validated, exposed inventory. It never substitutes another
model or contacts a second provider.

Successful commands write JSON to standard output and exit zero. Preparation
reports the selected model, explicit format, configuration path, SHA-256 and
whether the file was created or already identical. It also reports that no
inference or process launch occurred. Errors use fixed categories and explanations;
upstream bodies, exception details and argument values are not echoed. Invalid
arguments exit 2; unavailable inventory and output conflicts exit 1.

## Explicit OpenCode formats

The format argument is required:

| Argument | Provider map | Package field | Endpoint field |
| --- | --- | --- | --- |
| v1 | provider.lmstudio | npm: @ai-sdk/openai-compatible | options.baseURL |
| v2 | providers.lmstudio | package: @opencode/ai/providers/openai-compatible | settings.baseURL |

The V1 shape preserves the historical LM Studio configuration contract. The V2
shape follows the current OpenAI-compatible provider documentation. Both include
only the named provider, its loopback endpoint, the selected model definition and
an editor schema hint. Neither changes a root default model or adds credentials,
environment-variable credentials, request headers, plugins, commands or hooks.

Select the dialect that matches the intended OpenCode installation. The command
does not inspect, install or validate an OpenCode version. The shared schema URL
is an editor hint, not a version lock or a network request made by this helper.

Configuration files have the fixed names opencode-lmstudio.v1.json and
opencode-lmstudio.v2.json. These are not OpenCode's automatically discovered
opencode.json or opencode.jsonc files. The helper never activates its output.
OpenCode can merge explicitly selected files with other settings; a separately
generated file therefore does not establish an isolated OpenCode runtime.

Primary format references, checked 2026-12-09 UTC:

- [OpenCode V1 LM Studio provider](https://opencode.ai/v1/docs/providers/#lm-studio)
- [Current OpenCode custom provider](https://opencode.ai/docs/providers/#custom)
- [OpenCode V1 custom configuration paths](https://opencode.ai/v1/docs/config/#custom-path)
- [OpenCode V1 configuration variables](https://opencode.ai/v1/docs/config/#variables)
- [Current OpenCode configuration variables](https://opencode.ai/docs/config/#variables)

## Inventory bounds

Accepted endpoints use plain HTTP, exact literal 127.0.0.1 or bracketed ::1, an
explicit decimal port between 1 and 65535, and exactly /v1 with one optional
trailing slash. DNS names, including localhost, are refused. Credentials, query
strings, fragments, encoded or extra paths, shorthand numeric addresses and
other network addresses are refused before a transport is created. Historical
localhost acceptance is deliberately narrowed to literal loopback addresses.

Each inventory request uses its own HTTP agent with an empty proxy environment
and no keepalive. It does not use the global agent, ambient proxies, DNS,
redirects, retries, authorization or provider credentials. Every completion path
destroys the owned agent and request.

One absolute monotonic deadline covers connection, headers and all body bytes.
Receiving data does not extend it. The default is 2,500 milliseconds; the exported
helper accepts only integer deadlines up to 5,000 milliseconds. The CLI does not
override this bound.

Headers are limited to 8,192 bytes and the body to 262,144 bytes. Only HTTP 200
with uncompressed UTF-8 JSON containing a data array is accepted. Entries need a
nonempty, trimmed literal model identifier of at most 180 UTF-16 code units without
braces or ASCII/C1 controls. Both brace delimiters are refused in explicit model
arguments and inventory entries, so downstream configuration substitution cannot
reinterpret a model ID. Invalid rows are ignored and duplicate identifiers are removed.
At most 100 models are exposed, alongside the total valid unique count and a
truncation flag. Preparation fails when the requested model is absent from those
100 entries, including when it exists only beyond the exposed bound.

## Create-only publication

Output paths must be absolute local paths. UNC paths, Windows device paths,
alternate data streams, traversal segments and redirected directory ancestors
are refused. Directory identities are retained across the inventory request and
checked again before and after publication.

The helper exclusively creates a random temporary file in the selected directory,
writes and synchronizes the complete nonsecret bytes, then publishes with a
create-only hardlink. An unsupported filesystem or publication error fails
without an overwrite fallback. It removes only its own identity-matched temporary
name. It never deletes or replaces a final destination.

An existing destination is reused only when it is a regular single-link file
with exactly the intended bytes and stable identity. Reuse preserves its
modification time. Different contents, links and directories cause a conflict.
A failed final verification can leave the newly created nonsecret file in place;
a retry reuses it only after the same exact checks.

These checks address ordinary accidental conflicts and observable path changes.
They do not claim protection against a concurrent privileged process replacing
filesystem ancestors between checks. File synchronization also does not establish
a native archive durability or ACL-preservation guarantee. Native archival
admission remains a separate recovery operation.

## Source qualification and provenance

The implementation uses Node built-ins and has no new package dependency.
Run the scoped suite with:

~~~text
node test-local-model-config.js
~~~

The test is also included in check-fleet.js and the existing Windows Node 24
controller workflow. Tests use synthetic HTTP responses on exclusively owned
loopback listeners and owned temporary directories. They cover endpoint and model
validation, both serializers, bounded inventory, total deadlines, cleanup,
served-model admission, CLI parsing and create-only output. No test invokes an
actual LM Studio service, OpenCode executable or model.

The recovered contracts come from MJobs revision
5be7653df0fb49a79d86493e7be22f171ce0e687, tools/agent_dashboard/local_runtime.py,
blob 7759f6df564728f384887e2c0cebe05bcb4dcc24. Its historical helper tests are in
tests/unit/test_agent_dashboard_v2.py, blob
2dbc4b6fb0685ef51f7e62fe717d27026a72baed. The former Supervisor consumer is replaced
by this explicit configuration-preparation command; its automatic lane dispatcher
is not restored.

The code and tests establish source behavior and a connected opt-in CLI.
They do not establish actual LM Studio model compatibility, OpenCode runtime
compatibility, inference quality, installed runtime state or deployment acceptance.
