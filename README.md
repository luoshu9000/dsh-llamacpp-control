# DSH llama.cpp Control

A DSH Web header control for one managed **llama.cpp** router. It does not
need an Ollama daemon or CLI. Package ID: `dsh-llamacpp-control`.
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
  weight quantization. A tag retains its configured size until edited,
  even if that size is not a slider stop. A selected size is a request,
  not a guarantee it fits on the device.
- For a compatible GGUF, enable MTP and set its draft depth. Vision tags
  can place the projector on CPU or GPU. MoE tags can leave experts on
  CPU, pin the routed experts of a model's last few blocks in VRAM, or
  cache hot experts dynamically. Both can be enabled, but consume VRAM
  independently. Whole-layer placement is a separate mode.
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
   [b12977 (CUDA 12.8)](https://github.com/ggml-org/llama.cpp/releases/tag/b12977).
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

## Development

```sh
npm test
```

The tests cover the DSH client bundle and control payloads, authenticated
host routes, local file and model allowlists, and basic import behavior.
