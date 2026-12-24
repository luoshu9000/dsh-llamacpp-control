# DSH llama.cpp Control

A synchronized DSH Web and Windows Desktop header control for one managed
**llama.cpp** router in Linux / WSL. It does not need Ollama. Package ID: `dsh-llamacpp-control`.
The authenticated control endpoints live under `/llamacpp-control/*`.
Existing chat provider/model IDs are independent of the package rename.

## Upgrading from the old plugin

Use `dsh-llamacpp-control` as the local dependency and bundle name, and
rename the Web profile's plugin entry ID to `llamacpp-control` (see the
example below). Install the llama.cpp runtime and point the local provider
to its new endpoint. The old Ollama paths no longer drive this plugin.
Existing chat provider/model IDs can stay unchanged if they still point to
the correct local endpoint and matching model aliases.

## Model loading and advanced options

- Select a model in the header control, then expand **高级选项**. The
  panel works before starting the router. **仅启动 llama.cpp** still
  starts the router without loading weights.
- Set context (32K–512K) and KV cache storage type independently of GGUF
  weight quantization. **批处理** exposes logical batch (b), physical
  microbatch (ub), and MTP microbatch. Zero / auto omits the corresponding
  flag, preserving runtime defaults. Explicit sizes must be non-increasing;
  a larger setting can improve prompt processing but also consume VRAM.
  A tag retains its configured size until edited,
  even if that size is not a slider stop. A selected size is a request,
  not a guarantee it fits on the device.
- For a compatible GGUF, enable MTP and set its draft depth. Vision tags
  can place the projector on CPU or GPU. The MTP draft has independent KV
  precision (default f16); q5_1 reduces the draft's VRAM allocation without
  changing the target model's KV precision or weights. The target still
  verifies every speculative token. A model entry may optionally declare
  a local compatible external draft GGUF as `dflashDraft` (relative to
  the model root). On a supporting runtime with that file present, the
  prediction selector offers DFlash2 independently of MTP. Set its
  draft depth and microbatch separately. See the [DFlash2 parameter sweep](docs/PERFORMANCE-2026-12-25-ROUND3.md) for measured tradeoffs.
  The main model remains usable
  with MTP even if the optional drafter is absent. MoE tags can leave experts on
  CPU, pin the routed experts of a model's last few blocks in VRAM, or
  cache hot experts dynamically. Both can be enabled, but consume VRAM
  independently. Whole-layer placement is a separate mode.
- Newer llama.cpp builds that advertise `--moe-cache-fit` offer automatic
  expert cache sizing and microbatch placement with a 512 MiB device margin.
  For expert placement, choose a weight loading mode (mmap, auto, pinned
  host memory / none, or Direct I/O) and CPU miss share separately. Auto
  fitting does not set fixed expert layers or a fixed cache size. The panel
  indicates that the live allocation is chosen by the backend; the exact
  allocation is logged by llama.cpp. Pinned host memory can substantially
  increase RAM pressure; use auto or mmap if the model does not fit.
  On an older runtime, the auto-fit switch is unavailable and manual
  settings remain supported.
- **应用并加载** applies the edited settings. The checkbox **保存为此模型的默认设置**
  makes them the model's default; leave it unchecked for a temporary
  load. Explicitly loading the model with no edits uses its saved
  defaults. Saving only does not restart a loaded model; selecting
  **应用并重新加载** can interrupt that model's current generation.
- The chat model picker is unchanged. The router manages one model at a
  time and idle models sleep after five minutes.

## Set up a managed root (Linux / WSL)

1. Obtain a trusted llama.cpp build with router mode and support for your
   models; the current setup was tested on
   [b13689 (CUDA 12.8)](https://github.com/ggml-org/llama.cpp/releases/tag/b13689).
   Place `llama-server` and its shared libraries under
   `~/devtools/llama-control/runtime/`.
2. Add GGUF files under `~/devtools/llama-control/models/`. Split GGUF
   files must share their original numbered suffix. Put the projector
   beside the matching model and declare its path in the config.
3. Add these entries to the DSH Web profile patch and restart DSH Web.
   Replace the model ID, filenames, and context with your model. You can
   keep older model IDs as aliases. If your profile already has the
   `llm-pi-ai` entry, merge the local provider under its `providers`.

```yaml
- id: llamacpp-control
  name: dsh-llamacpp-control
  config:
    port: 11435
    localModels:
      - model: qwen4:local
        displayName: Qwen4 IQ2 Vision
        modelFile: qwen4/model-00001-of-00002.gguf
        extraShards:
          - qwen4/model-00002-of-00002.gguf
        mmproj: qwen4/mmproj.gguf
        # Optional compatible, locally prepared external GGUF:
        # dflashDraft: qwen4/dflash2.gguf
        numCtx: 131072
        expertOffload: true
        expertLayers: 40
        supportsMtp: true
        mtp: 1
        hotCacheMiB: 768
        hotCpuPercent: 90
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      llama-local:
        displayName: 本地 llama.cpp
        api: openai-completions
        baseURL: http://127.0.0.1:11435/v1
        apiKeyEnv: LLAMA_LOCAL_API_KEY
        models:
          - id: qwen4:local
            name: Qwen4 IQ2 Vision
            contextWindow: 131072
            maxTokens: 1024
            input: [text, image]
            reasoningEfforts: false
```

`root` defaults to `~/devtools/llama-control`; `importRoot` defaults to
`root/import`. Optionally set `threads` for both prompt and generation.
The DSH provider's context metadata is independent of the saved runtime
context. The plugin never rewrites DSH defaults or system prompts.

The plugin generates a local bearer key through DSH's credentials store at
first start. If you change `apiKeyEnv`, use the same reference in both
entries above. The API listens on loopback only. Do not expose the router or
its workers externally. The UI can only operate on approved local models and
fixed parameter options. The router runs offline, and the plugin only stops
a process it started. Routine logs live in `root/run/llama-server.log`.

For MoE tags, set `expertOffload: true` to enable expert placement; do not
set it on a dense model. Set `expertLayers` to the size of the main
model's block range (exclude trailing MTP blocks) to enable pinning the
last few blocks' routed experts. The Qwen4 n-gram table can be read on
demand from mapped files. The model settings and router preset live under
`root/run`.
The optional `models` import list accepts entries with `model`,
`displayName`, and an approved `fileName` (a GGUF basename in `importRoot`).
Import does not download anything. DSH still needs a matching provider entry
for a new chat model.

## Connect Windows Desktop to the same WSL backend

Install the same plugin package in the Windows Desktop profile. First
initialize its matching Linux/WSL installation using the setup above.
On Windows, configure only the bridge coordinates; the catalog, defaults,
runtime options, and process ownership are authoritative in WSL. For example:

```yaml
- id: llamacpp-control
  name: dsh-llamacpp-control
  config:
    root: /home/your-user/devtools/llama-control
    distribution: Ubuntu-24.04
    nodePath: /home/your-user/.nvm/versions/node/v24.22.3/bin/node
    bridgeScript: /home/your-user/devtools/dsh-plugins/dsh-llamacpp-control/bridge-client.js
    apiKeyEnv: WSL_LLAMA_LOCAL_API_KEY
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      wsl-llama-local:
        displayName: WSL llama.cpp
        api: openai-completions
        baseURL: http://127.0.0.1:11435/v1
        apiKeyEnv: WSL_LLAMA_LOCAL_API_KEY
        models:
          - id: qwen4:local
            name: Qwen4 IQ2 Vision
            contextWindow: 131072
            maxTokens: 1024
            input: [text, image]
            reasoningEfforts: false
```

Use the actual WSL distribution and absolute Linux paths. Match the
Windows provider's model IDs and context metadata to the WSL catalog.
The Windows provider relies on WSL localhost forwarding; inference stays
on loopback. The plugin synchronizes the existing local inference key with
the Windows DSH credentials service, without exposing it to the browser.
No second GGUF copy, llama.cpp runtime, or HTTP administration port is needed.

Both clients call the same independent WSL control daemon over a private
Unix socket (Windows uses `wsl.exe --exec`). The daemon serializes mutations,
runs even when either DSH instance closes, and ties active runtime settings
to the managed router instance. Default edits carry a revision so an older
panel cannot silently overwrite newer settings. The panel polls the shared
state, distinguishes the live loaded configuration from saved defaults, and
marks unavailable state rather than pretending the model is stopped. When
the panel is closed only the service status is polled; opening refreshes the
full model catalog, including settings revisions.
Only one llama.cpp router manages the model weights.

## Lifecycle safety and DSH compatibility

Tested with DSH 0.4.0-alpha.1 on Linux / WSL and DSH Desktop 0.4.0 on Windows. The Web route still requires
an authenticated peer; the plugin no longer requires the unused connection
service. Existing model IDs, saved options, chat provider configuration and
system prompts are unchanged.

A managed process is identified by PID, Linux process start time, executable
and router arguments. Startup failure keeps the record until the exact process
has exited. Shutdown first sends TERM, waits, then escalates only to a verified
process. Linux Python 3 with pidfd support is used to bind signals to a process
instance; without pidfd, only graceful TERM with a fresh identity check is
allowed (no unsafe forced kill). A failed shutdown leaves the record intact;
a port occupied after exit is reported separately. The router and model workers
should shut down together; check the runtime log if a stop fails.

## Development

```sh
npm test
```

The tests cover the DSH client bundle and control payloads, authenticated
host routes, local file and model allowlists, basic import behavior, and
simulated graceful termination, forced termination, PID reuse, uncertain
process identity, timeout, and port ownership. Shared-backend tests also
cover independent clients, default synchronization, stale revision rejection,
restoration, concurrent revision conflicts, and the operation allowlist.
Deterministic property checks cover generated option dictionaries, all
explicit batch combinations, preset translation, expert splits, lifecycle
state traces, authenticated routes and fragmented UTF-8. See
[control-plane invariants](docs/INVARIANTS.md) for proofs and boundaries.
