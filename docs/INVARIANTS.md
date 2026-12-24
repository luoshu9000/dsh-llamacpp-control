# Control-plane invariants and regression evidence

Scope: plugin, shared control daemon, and parameter translation. The llama.cpp
scheduler and model execution are external; no inference-engine code is
changed. The model directory and private WSL control root are owned by the
local user. The platform kernel and loopback server are trusted.

## Invariant catalogue

| Invariant | Proof / test / boundary |
|---|---|
| Browser operations require an authenticated, non-aborted DSH peer and correct method. The key RPC is never a browser route. | Both hosts use the single ROUTES/register implementation. The guard returns before calling the handler. Enumerate all seven routes, five methods and three peer states. The IPC key is reachable only through its owner-only Unix socket. |
| Only allowlisted model IDs and GGUF paths may be loaded/imported; missing shards, non-GGUF files and outside symlinks are not loadable. | Existing host integration tests plus generated non-string IDs and invalid input. String coercion counterexample: numeric IDs were accepted by RegExp.test and subsequently failed in hashing. Explicit string check fixes it. Local file replacement after a check remains a TOCTOU boundary, not protection from a hostile same-UID user. |
| Inputs are bounded and fragmented UTF-8 is decoded without corruption. | Every byte split of a multibyte JSON fixture is tested; invalid/oversized payloads rejected. Counterexample: concatenating independently decoded Buffer chunks corrupts split characters and counts characters instead of wire bytes. Shared parser now accumulates bytes. |
| Every effective setting has a known key and valid type/capability; invalid persisted values fall back. | One schema determines defaults, validation, settings merge and browser payload validity. Seeded 8,192 generated dictionaries cover dense and MoE models; idempotence checked. |
| Explicit microbatch size does not exceed the explicit logical batch, and explicit MTP microbatch does not exceed either. Zero delegates to the runtime. | Exhaustively check every 8×8×8 combination. Removing zero constraints yields a non-increasing list, which is exactly the conjunction of the pairwise constraints. All preset flag mappings checked for valid combinations. Runtime-selected automatic sizes cannot be proven by the plugin. |
| Context, target KV and draft KV precision remain independent from GGUF weight quantization. MTP/visual/expert flags are capability-gated. | Preset field mapping and generated options; unchanged file path and context/KV mapping. Only an enabled speculative decoder emits the selected non-default draft KV K/V flags; the target KV K/V values stay unchanged in every enumerated combination. Auto expert fitting never also emits conflicting fixed expert placement/cache size. Manual placement, dense, vision and compatibility fallback covered. |
| An expert split of N blocks pins exactly the final N main-model expert blocks to GPU. Non-expert tensors remain untouched. | Regex excludes precisely indices total−N through total−1 with a dot boundary. Enumerate all splits for 1–40, 64, 128, 256 blocks and extra tail blocks. MTP extra routed blocks stay CPU-side in this strategy. |
| Merely choosing or saving a model does not load its weights; requested temporary settings do not change persisted defaults. | Router emits load-on-startup=false. UI interaction and host/bridge route integration tests. A temporary override is tied to the recorded process instance. Actual managed-router integration still required for a new runtime version. |
| At most one shared controller may mutate settings; stale revisions cannot overwrite newer ones. | Daemon OS flock serializes ownership, activePost rejects overlapping POSTs, local route busy protects its own dispatch. Sixteen races between independent clients carry the same revision and distinct changes: exactly one succeeds, loser gets 409; winner's value persists without starting the service. Revisions without an expectedRevision retain legacy unconditional API semantics; the 96-bit truncated hash has theoretical collisions. |
| Windows and WSL observe the same authoritative saved settings and service status; unavailable is not stopped. | Shared socket, independent clients, state/revision assertions. UI polls lightweight status when closed, fetches a fresh catalog when opened, including the race where status is still outstanding. External/unobserved or in-progress active parameters are not presented as confirmed. |
| Network/bridge failure disables model operations; recovery clears only the connection warning and preserves actual operation messages. | Render integration checks transport failure and recovery, disabled controls, preserved message. |
| The control action is available in new-session and session contexts, respects DSH theme and accessibility, and accepts edits before model loading. | Existing generated artifact and client render/slot tests; batch controls and invalid combinations tested via actual UI event handlers. |
| Shutdown signals only an owned process, does not discard a record until a confirmed exit, and does not claim stopped while the port is held by another service. | Bounded exhaustive traces of five ownership observations (owned/gone/unknown) × port states. Inspection guards every signal; an unknown returns error, a gone observation is terminal. A generated inconsistent trace (gone then owned) originally allowed reaching KILL without TERM; treating gone as terminal fixes it. The kernel pidfd path binds signals to a process instance. |
| A process signal cannot accidentally affect a reused numeric PID. | Under Linux pidfd support, the descriptor and start time/executable/argv checks bind the exact instance. **Counterexample on old platforms without pidfd:** the legacy graceful TERM fallback checks identity, then calls kill(pid); the old instance could exit and the PID be reused between those steps. No KILL fallback exists. Current WSL supports pidfd; preserving legacy TERM is an explicit compatibility boundary, not a proof of safety for that fallback. |
| Test runs and plugin controls do not alter DSH system prompts, global chat defaults, actual model files, or the runtime source. | The config/worker boundaries are separate; per-model saved state is under the control root, fixture tests use disposable directories, benchmark listens on a separate loopback port. |

| External DFlash2 is optional, capability-gated and separate from MTP. | The draft path must be a declared relative GGUF inside the model directory. Missing draft or unsupported runtime prevents that spec mode from loading, not the main model in MTP mode. The preset does not register a missing-draft mode or silently change it. Enumerate DFlash2 depths and preserved target K/V fields. |

## Verification methods and limits

- Run npm test. Existing example regressions remain; check-properties.mjs
  adds deterministic randomized and exhaustive properties with a fixed seed.
- Finite enumeration proves the batch relation over the exposed option
  domain and searches bounded process traces. It does not establish full
  correctness for arbitrary OS scheduling, malformed external runtime
  responses or adversarial changes by the local account.
- Concurrency tests are actual independent IPC clients, not a mathematical
  proof of all interleavings. Process-level singleton relies on the OS
  lock; revisions protect clients using the expected revision.
- Performance is separate from correctness. Compare identical prompts,
  model weights, context, KV precision, MTP, warmup and runtime build;
  record input tokens/s, output tokens/s, first-token delay, acceptance,
  VRAM/RAM pressure, and recall. Multiple samples are mandatory: a cold
  prefill and warm-prefix reuse are not the same measurement.
