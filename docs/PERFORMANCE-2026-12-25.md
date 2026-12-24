# Qwen4 benchmark: 2026-12-25

ThinkPad T14p: RTX 4050 Laptop 6 GB, 32 GB system RAM, WSL2, unchanged llama.cpp b13689 (CUDA 12.8), Qwen4-35B-A3B UD-IQ2_XXS Vision. Fixed 128K context, q5_1 K/V, CPU vision projector, 11 CPU threads for decode and prefill, one slot, CUDA attention, expert offload, MTP=1 unless specified; draft ubatch=512 unless specified. Two sequential raw /completion runs per configuration, 16,233 evaluated input tokens, 128 predicted tokens, temperature=0, seed=42, brief 6-token / 12-output warmup, cache_prompt=false. The same prompt was used throughout. All 18 runs recovered the planted code.

| Configuration | Input tok/s, avg | Output tok/s, run 1 / 2 | Output avg | TTFT avg, s | Peak GPU used, MiB |
|---|---:|---:|---:|---:|---:|
| 512/512, 654 MiB, pinned | 379.47 | 11.82 / 22.04 | 16.93 | 42.79 | 4640 |
| 256/256, 654 MiB, pinned, draft ub 256 | 240.22 | 12.79 / 22.89 | 17.84 | 67.73 | 4576 |
| 1024/1024, 654 MiB, pinned | 514.73 | 14.77 / 21.50 | 18.13 | 31.57 | 4766 |
| 512/512, 768 MiB, mmap, CPU miss share 90% | 324.01 | 13.27 / 19.35 | 16.31 | 50.23 | 4750 |
| 1024/1024, 1024 MiB, pinned | 497.38 | 12.64 / 22.89 | 17.76 | 32.68 | 5138 |
| 1024/1024, 1280 MiB, pinned | 490.67 | 14.56 / 24.16 | 19.36 | 33.09 | 5394 |
| 1024/1024, 1280 MiB, mmap | 381.92 | 9.91 / 19.48 | 14.70 | 42.95 | 5388 |
| Current auto fit (actual 2048/1024, ~651 MiB), pinned | 497.15 | 11.71 / 20.56 | 16.13 | 32.67 | 4798 |
| 1024/1024, 1280 MiB, pinned, MTP 2 | 487.52 | 12.38 / 22.54 | 17.46 | 33.32 | 5396 |

The fixed 654 MiB / 1024/1024 setting has the strongest cold input throughput and low VRAM pressure. The 1280 MiB / 1024/1024 / MTP1 pinned profile has the strongest two-sample output average; this costs ~600 MiB extra device RAM compared with auto fitting. Auto fitting is the control. MTP2 lowered the draft acceptance rate (64/124 ≈ 52% vs 53–54/73–74 ≈ 72–74%) and did not beat MTP1. First/second-run differences are substantial; avoid calling the best sample a sustained speed.

## Prefix reuse (separate experiment)

Two long prompts sharing a corpus but asking slightly different questions both returned the correct planted code. The cold prompt: 16,219 evaluated tokens, TTFT 33.18 s. The warm prompt: 15,195 cached tokens and 1,022 evaluated tokens, TTFT 2.55 s, ≈13× lower latency with prefix reuse rather than 13× faster new-token prefill. A previous non-equivalent suffix experiment produced a wrong answer and is excluded from the claimed speedup. This uses the runtime’s already-enabled prompt cache, with RAM cache unchanged; it is not a new cold-inference acceleration.

## Reproduction

Local raw JSONL, benchmark scripts, exact prompt, and runtime logs are retained in the machine’s llama-control/upgrade-b13689/challenge-20261225 directory. No model weights, private DSH prompt, credential, or runtime source are included in the repository. Two repeated runs are a screening comparison, not a statistically precise general workload benchmark.

Handwritten runtime/plugin source: 1258 → 1247 lines (excluding the generated browser artifact, documentation, tests and package metadata). The core host went from 668 to 549 lines while adding parameter validation and moving the schema and preset mapping into shared modules. Reducing total code by half was not achieved; preserving process safety, compatibility, and feature parity takes priority over a line-count target.
## Final acceptance and selected model default

The 1280 MiB trial loaded through the authentic WSL DSH route, appeared as
a temporary active model with the exact same settings in Windows, and
completed a real Windows DSH test conversation with OK (21.8K usage,
58 s total; the short reply is not a sustained generation benchmark).
Peak observed GPU use was 5416 MiB, leaving about 505 MiB free. To improve
both input and output without compromising headroom, the selected default
is the 654 MiB balanced profile, not the fastest single warmed sample.

- Qwen4 IQ2 Vision only: 128K, q5_1, MTP=1, CPU vision, manual expert
  placement, zero fixed expert blocks, pinned host loading, 654 MiB cache,
  CPU miss share 0%, b=1024, ub=1024, draft ub=512, 11 threads.
- Compared with the actual auto-fit control, average new-token prefill
  increased 3.5%, output throughput increased 12.4%, average TTFT decreased
  3.4%, and peak GPU use decreased 32 MiB.
- Reloaded through DSH after saving: 37.28 s until model ready; the
  OpenAI-compatible local inference route returned OK. Verified the
  saved parameters in WSL Web after restart.
- Both directions of parameter sync tested using MiniCPM; restored its
  original values. Inference stopped after the tests. WSL Web and Windows
  DSH remain available. No global DSH defaults or prompts changed.
