# Qwen4 decode tuning, second pass (2026-12-25)

Same RTX 4050 Laptop 6 GB, WSL2, original Qwen4 UD-IQ2_XXS Vision target, b13689 CUDA 12.8, 128K capacity, q5_1 target K/V, CPU projector, 1024/1024 main batch, one slot, 11 threads (unless noted), pinned load mode (unless noted). Short prose and code prompts use 75 and 81 input tokens, 192 generated each, seed 42, greedy and cache_prompt=false. Two requests per workload except the 512 MiB corrected-DFlash screen (one each). Long tests reused the exact 16,233-token prompt with 128 outputs. All long requests retrieved the planted code.

## Short output screening

| Configuration | Prose tok/s | Code tok/s | Mean tok/s | Peak GPU MiB |
|---|---:|---:|---:|---:|
| Previous default, 654 MiB MTP1 | 23.59 | 27.48 | 25.53 | 4736 |
| 654 MiB, 50% CPU share | 15.61 | 20.01 | 17.81 | 4736 |
| 654 MiB, 95% CPU share | 18.01 | 23.13 | 20.57 | 4736 |
| 1280 MiB, 95% CPU share | 19.64 | 23.13 | 21.38 | 5364 |
| 1280 MiB, 0% CPU share | 26.30 | 29.90 | 28.10 | 5364 |
| 1280 MiB, MTP off | 27.18 | 26.90 | 27.04 | 5058 |
| 1280 MiB, depth 3 p-min .8 | 19.47 | 23.81 | 21.64 | 5368 |
| 1480 MiB, MTP draft q5_1 | 26.31 | 30.72 | 28.52 | 5364 |
| 1280 MiB, MTP+ngram-mod | 24.63 | 32.71 | 28.67 | 5366 |
| 1280 MiB, mmap 99% share | 20.02 | 26.85 | 23.43 | 5354 |
| 1280 MiB, 6 decode threads | 26.13 | 30.59 | 28.36 | 5364 |
| 1280 MiB, 16 decode threads | 24.26 | 23.77 | 24.01 | 5364 |
| DFlash2 original metadata, 512 MiB | 19.55 | 25.79 | 22.67 | 4722 |
| 1600 MiB, MTP off | 27.06 | 27.17 | 27.12 | 5378 |
| 1280 MiB, MTP draft q5_1 | 25.77 | 29.25 | 27.51 | 5166 |
| DFlash2 attention tap, 512 MiB | 22.06 | 34.13 | 28.09 | 4722 |
| DFlash2 attention tap, 1152 MiB | 26.89 | 41.58 | 34.24 | 5362 |

Selected DFlash2 compared with previous same-clock short-screen default: mean 25.53 → 34.24 tok/s (+34.1%). Code mean 27.48 → 41.58 (+51.3%); prose 23.59 → 26.89 (+14.0%). Peak code sample 42.54 tok/s is not a sustained general-workload rate.

## Long input and clock-matched ABBA

| Configuration | Output tok/s | Input tok/s | TTFT s | GPU clock median MHz |
|---|---:|---:|---:|---:|
| 40-long-current | 21.85 | 524.34 | 30.97 | 795 |
| 40-long-draftq5 | 22.97 | 505.20 | 32.14 | 780 |
| 40-long-dflash2-attn1152 | 32.54 | 836.08 | 19.44 | 2006 |
| 40-abba-control-a | 30.95 | 789.14 | 20.58 | 2032 |
| 40-abba-dflash-a | 33.73 | 843.87 | 19.24 | 2040 |
| 40-abba-dflash-b | 21.74 | 848.11 | 19.14 | 2122 |
| 40-abba-control-b | 21.72 | 800.01 | 20.29 | 2205 |

The first DFlash long test boosted to ~2 GHz while earlier MTP long tests ran at ~780 MHz. Do not attribute the entire apparent jump to DFlash. The high-clock adjacent ABBA repeats averaged 26.34 → 27.73 output tok/s (+5.3%), 794.58 → 845.99 input tok/s (+6.5%). Both strategies had a later ~21.7 tok/s decode sample even at high logged clock; speed is workload- and system-dependent. DFlash2's much larger code-output improvement survived the same-clock short screen.

## Independent draft and integration

- Draft original: ModelScope AtomicChat/Qwen4-35B-A3B-GGUF, dflash2/dflash2-Qwen4-35B-A3B-Q4-K-Mixed.gguf (472,657,632 bytes, SHA256 0dab01d64653007f5ad8be7b30953dc4b76f47a9042be11cebf2398a68fe36c5). Original file retained. [Model repository](https://www.modelscope.cn/models/AtomicChat/Qwen4-35B-A3B-GGUF).
- Upstream [PR #33695](https://github.com/ggml-org/llama.cpp/pull/33695) documents feature-tap compatibility. The downloaded draft had no dflash.target_feature_tap field. A derived copy adds attn_input (verified against b13689 source); the tensor-data SHA256 is identical before/after: 5ed3776507bb447db9939ca1c4865eca5ee854aeb67a198f504ac1ced5de5f62. The model directory hardlinks the derived copy. No main GGUF or runtime binary is modified.
- Real DSH authenticated control: temporary DFlash2 profile loaded in 15.51 s, direct routed text returned OK. (1.11 s), CPU vision projector returned red (4.84 s). Confirmed both Windows and WSL panels display the same saved mode. The inference service was stopped after testing.
- Per-model default: DFlash2 depth 3, external draft f16 KV, 1152 MiB hot cache, pinned host weights, 0% CPU misses, target 128K q5_1, b/ub 1024/1024, draft ub 256, CPU vision. MTP remains selectable and its original depth 1 is preserved. Other model settings exactly match the backup. No global DSH settings or prompts changed.
- Independent MTP KV option: q5_1 reduced the draft KV allocation 320 → 120 MiB (~200 MiB); measured 1280 MiB cache peak GPU 5364 → 5166 MiB while preserving the target and comparable short decode. 16K-long two-run mean 22.97 tok/s on that profile. Optional MTP control retained.

## Prior reports checked

- [GTX 1660 Super 6 GB](https://gist.github.com/Cavemanmining/ec39cc29b95909b529c5740d15d53b1e) high CPU miss-share worked on narrow PCIe x4 and 2K capacity; our PCIe 4 x8 and pinned host test did not benefit (95% share slower despite much lower uploaded bytes).
- [RTX A2000 6 GB 128K](https://github.com/noxgle/llama_6GB) self-reported 31.9–33.6 tok/s with different quant/build/host and MTP disabled. Offloading the MTP head did not beat depth-1 MTP in our short test.
- [MTP confidence threshold](https://github.com/ggml-org/llama.cpp/discussions/25198) did not transfer at the tested depth 3 / threshold .8; increasing to 16 CPU threads also lost throughput. N-gram was helpful on one code sample, but mixed-workload gain was small; not enabled.
- [RTX 4050 Basalt-Ada fork](https://github.com/nethangabrielb/qwen4-ad107-forge) illustrates potential of a specialized engine, but not directly comparable to 128K llama.cpp. No backend substitution performed.

All benchmark samples, checksummed draft source, derived copy, exact prompts and scripts are retained in the local llama-control/upgrade-b13689/decode-tuning-20261225 directory. Only source/tests/docs are in the Git repository.
