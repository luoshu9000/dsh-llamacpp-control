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

## What stays the same

- Open the header control and select an installed model without loading it.
- **仅启动 llama.cpp** starts only the router. Then edit context/MTP and
  choose **仅保存参数** or **保存并加载**. Existing generation can be
  interrupted if its own model is unloaded to apply changed settings.
- The context slider offers 32K, 64K, 128K, 256K, and 512K. These are
  requested limits, not a statement that all models fit at every setting.
  A new tag retains its configured size, even if the size is not one of
  these five choices, until you move the slider.
- MTP remains opt-in per model (`supportsMtp: true`). On maps to native
  `draft-mtp` at depth 1; off maps to `none`. Only enable it for a compatible
  GGUF with an MTP head.
- Choose your chat model in DSH as before. The local router can autoload
  the requested model and manages one model at a time. Idle models sleep
  after five minutes. Light/dark styling and the controls are unchanged.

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
        supportsMtp: true
        mtp: 0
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

For MoE tags, set `expertOffload: true` to keep routed experts on CPU and
place the other layers on GPU; don't set it on a dense model. The Qwen4
n-gram table can be read on demand from mapped files, and vision projectors
run on CPU. The model settings and router preset live under `root/run`.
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
