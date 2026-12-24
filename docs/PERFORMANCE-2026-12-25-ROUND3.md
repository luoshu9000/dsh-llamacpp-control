# DFlash2 parameter sweep (2026-12-25)

Follow-up to [round 2](PERFORMANCE-2026-12-25-ROUND2.md). 68 measured requests (excluding warmups), same RTX 4050 Laptop 6 GB, WSL2, llama.cpp b13689 CUDA 12.8, original Qwen4 UD-IQ2_XXS Vision target, corrected Q4-K-Mixed DFlash2 draft with attn_input feature tap, 128K target capacity, q5_1 target K/V, CPU projector, 1152 MiB MoE hot cache, zero CPU misses share, pinned host weights, 11 threads, batch/ubatch 1024/1024, one slot. The direct /completion endpoint used greedy decoding, seed 42, no prompt caching. Identical 75-token English prose and 81-token Python prompts generated 192 tokens each; the final phase added a 51-token Chinese narrative prompt (192 outputs) and a 16,233-token input with 128 outputs. All seven long tests recalled the planted code.

## Draft depth (p-min 0, f16 draft KV, draft ubatch 256)

GPU clocks around 2 GHz and logged median GPU power around 35 W during this portion. Depth 3 control repeated before and after the sweep (four requests per workload); other depths two per workload.

| Depth | English prose tok/s | Python code tok/s | Code accepted fraction | Peak VRAM MiB |
|---:|---:|---:|---:|---:|
| 2 | 37.99 | 55.29 | 83.22% | 5362 |
| 3 | 39.69 | 58.49 | 76.44% | 5362 |
| 4 | 36.92 | 63.37 | 78.26% | 5364 |
| 5 | 26.16 | 57.98 | 67.59% | 5366 |
| 7 | 23.34 | 59.16 | 61.35% | 5372 |

Depth 4 was 8.3% faster for code and 7.0% slower for prose than depth 3; peak code sample 64.83 tok/s. Code accepted 144 of 184 draft tokens at depth 4 vs. 133 of 174 at depth 3; estimated accepted tokens per verification cycle were 3.0 vs. 2.25 (using accepted / (generated - accepted), an approximation). Depth 2 achieves higher acceptance fraction but lower throughput. Do not compare the peak against the earlier lower-clock run as a parameter-only gain.

## Confidence cutoff

At depth 4, p-min 0.2 showed no code improvement (63.36 tok/s) and slower prose (32.62). Values 0.4 and 0.6, plus depth 7 at 0.4, showed no consistent throughput improvement. GPU power and throughput fluctuated in the later tests; higher acceptance fraction did not imply more accepted tokens per verification cycle. Keep the default cutoff 0.

## Final phase (mixed workload and independent draft KV / microbatch)

| Depth | Draft KV | Draft ubatch | English tok/s | Code tok/s | Chinese tok/s | 16K decode tok/s | 16K input tok/s | 16K TTFT s |
|---:|---|---:|---:|---:|---:|---:|---:|---:|
| 3 | f16 | 256 | 23.92 | 41.13 | 19.42 | 22.51 | 848.99 | 19.13 |
| 3 | q8_0 | 256 | 23.82 | 38.31 | 19.69 | 21.82 | 837.61 | 19.39 |
| 3 | q5_1 | 256 | 34.40 | 37.97 | 34.05 | 30.33 | 857.25 | 18.94 |
| 3 | f16 | 128 | 37.54 | 43.01 | 32.63 | 30.89 | 853.74 | 19.02 |
| 3 | f16 | 512 | 34.76 | 41.62 | 32.23 | 29.72 | 879.76 | 18.48 |
| 4 | f16 | 256 | 23.13 | 44.52 | 19.48 | 27.20 | 859.93 | 18.88 |

Baseline is the mean of two bracketing runs; remaining cells one sample per workload. Decode and GPU power fluctuated markedly even at similar clock, so these single-run differences are not established tuning gains. Main KV allocations remained 960 + 240 MiB, while the draft's own sliding-window KV was only 11.25 MiB f16, 5.98 MiB q8_0, and 4.22 MiB q5_1. Quantizing the draft KV saves about 5–7 MiB, unlike the substantially larger MTP draft cache. All tested microbatches worked; no stable improvement established. Depth 4 remains an optional code-oriented profile.

**Recommendation:** keep the general default at depth 3, p-min 0, f16 draft KV, draft ubatch 256, 1152 MiB hot cache, 128K q5_1 target. No runtime or model changes, and the inference service was stopped.

[Aggregated data (CSV)](PERFORMANCE-2026-12-25-ROUND3.csv) includes first-token latency, actual input/output timing, acceptance, device memory and sampled median power/clocks; raw per-request results and logs are retained locally. The CSV's accepted-per-cycle column is an approximation, not a directly instrumented cycle count.
