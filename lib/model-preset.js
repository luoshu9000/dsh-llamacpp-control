import { join } from 'node:path'

export function expertCpuPattern(total, onGpu) {
  // Offload routed experts only, leaving non-expert tensors and MTP placement unchanged.
  const first = total - onGpu
  // Protect extra blocks (e.g. MTP) if the configured count excludes them.
  // A negative lookahead is supported by llama.cpp's ECMAScript tensor regex.
  const gpu = Array.from({ length: onGpu }, (_, i) => first + i).join('|')
  return '^blk\\.(?!(?:' + gpu + ')\\.)[0-9]+\\.ffn_.*_exps.*=CPU'
}

export function modelPreset(item, opts, files, threads, cacheFitAvailable) {
  const dflash = opts.draftMode === 'dflash2'
  if (dflash && !item.dflashDraft) throw Error('DFlash2 requires a configured draft GGUF')
  const spec = dflash ? 'draft-dflash2' : opts.mtp ? 'draft-mtp' : 'none'
  const activeDraft = spec !== 'none'
  const fields = {
    model: join(files, item.modelFile), alias: item.model, c: opts.numCtx,
    parallel: 1, 'flash-attn': 'on', jinja: true, 'load-on-startup': false,
    'load-mode': 'mmap', 'lazy-mode': 'on', 'cache-ram': 0,
    'cache-type-k': opts.kvType, 'cache-type-v': opts.kvType,
    'sleep-idle-seconds': 300,
    'spec-type': spec,
  }
  if (activeDraft) fields['spec-draft-n-max'] = dflash ? opts.dflashDepth : opts.mtp
  if (dflash) Object.assign(fields,{'spec-draft-model':join(files,item.dflashDraft),'spec-draft-ngl':99})
  if (opts.batchSize) fields['batch-size'] = opts.batchSize
  if (opts.ubatchSize) fields['ubatch-size'] = opts.ubatchSize
  if (activeDraft && opts.draftUbatch) fields['spec-draft-n-ubatch'] = opts.draftUbatch
  if (activeDraft && opts.draftKvType && opts.draftKvType !== 'f16') {
    fields['spec-draft-type-k'] = fields['spec-draft-type-v'] = opts.draftKvType
  }
  if (opts.placement === 'layers') Object.assign(fields, { 'n-gpu-layers': opts.gpuLayers, fit: 'off' })
  if (opts.placement === 'experts') {
    if (opts.cacheFit && cacheFitAvailable) {
      // Let llama.cpp choose cache capacity and unpinned placement.
      Object.assign(fields, { 'moe-cache-fit': true, 'fit-target': 512,
        'moe-cache-cpu-share': (opts.hotCpuPercent / 100).toFixed(2) })
      if (opts.loadMode === 'auto') delete fields['load-mode']
      else fields['load-mode'] = opts.loadMode
    } else {
      Object.assign(fields, { 'n-gpu-layers': 99, fit: 'off',
        'load-mode': opts.cacheFit ? 'mmap' : opts.loadMode })
      if (opts.expertGpuLayers > 0) fields['override-tensor'] = expertCpuPattern(item.expertLayers, opts.expertGpuLayers)
      else fields['cpu-moe'] = true
      if (opts.hotCacheMiB > 0) Object.assign(fields, { 'moe-cache-mib': opts.hotCacheMiB,
        'moe-cache-cpu-share': (opts.hotCpuPercent / 100).toFixed(2) })
    }
  }
  if (item.mmproj) {
    fields.mmproj = join(files, item.mmproj)
    if (opts.visionDevice === 'cpu') fields['no-mmproj-offload'] = true
  }
  if (threads !== undefined) {
    if (!Number.isInteger(threads) || threads < 1 || threads > 128) throw new Error('Invalid threads')
    Object.assign(fields, { threads: threads, 'threads-batch': threads })
  }
  return fields
}
