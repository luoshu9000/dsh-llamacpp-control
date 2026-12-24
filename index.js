import { spawn, execFile } from 'node:child_process'
import { createConnection } from 'node:net'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { access, constants, copyFile, link, mkdir, open, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, sep } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { createLifecycle } from './lib/lifecycle.js'
import { applyBridge } from './lib/bridge-plugin.js'

// Match the DSH profile entry, client module, and HTTP namespace.
export const name = 'llamacpp-control'
export const inject = ['webServer', 'credentials']
const PREFIX = '/llamacpp-control'
const routerId = id => 'dsh-' + createHash('sha256').update(id).digest('hex').slice(0, 24)
const CTX = [32768, 65536, 131072, 262144, 524288]
const KV_TYPES = ['q5_1', 'q8_0', 'q4_0', 'f16']
const MODEL_KEYS = ['numCtx', 'kvType', 'mtp', 'visionDevice', 'placement', 'gpuLayers', 'expertGpuLayers', 'hotCacheMiB', 'hotCpuPercent', 'cacheFit', 'loadMode']
const sameOptions = (a, b) => MODEL_KEYS.every(key => a[key] === b[key])
const integer = (value, min, max) => Number.isInteger(value) && value >= min && value <= max

function defaults(item) {
  return { numCtx: item.numCtx, kvType: 'q5_1', mtp: item.mtp, visionDevice: 'cpu',
    placement: item.expertOffload ? 'experts' : 'auto', gpuLayers: 0, expertGpuLayers: 0,
    hotCacheMiB: item.hotCacheMiB ?? 0, hotCpuPercent: item.hotCpuPercent ?? 90,
    cacheFit: item.cacheFit ?? false, loadMode: item.loadMode ?? 'mmap' }
}

function validOption(item, key, value) {
  switch (key) {
    case 'numCtx': return CTX.includes(value) || value === item.numCtx
    case 'kvType': return KV_TYPES.includes(value)
    case 'mtp': return integer(value, 0, item.supportsMtp ? 8 : 0)
    case 'visionDevice': return value === 'cpu' || (Boolean(item.mmproj) && value === 'gpu')
    case 'placement': return ['auto', 'layers'].includes(value) || (item.expertOffload && value === 'experts')
    case 'gpuLayers': return integer(value, 0, 999)
    case 'expertGpuLayers': return integer(value, 0, item.expertLayers ?? 0)
    case 'hotCacheMiB': return integer(value, 0, item.expertOffload ? 65536 : 0)
    case 'hotCpuPercent': return integer(value, 0, 100)
    case 'cacheFit': return typeof value === 'boolean' && (!value || item.expertOffload === true)
    case 'loadMode': return value === 'mmap' || (item.expertOffload === true && ['auto', 'none', 'dio'].includes(value))
    default: return false
  }
}

function expertCpuPattern(total, onGpu) {
  // Offload routed experts only, leaving non-expert tensors and MTP placement unchanged.
  const first = total - onGpu
  // Protect extra blocks (e.g. MTP) if the configured count excludes them.
  // A negative lookahead is supported by llama.cpp's ECMAScript tensor regex.
  const gpu = Array.from({ length: onGpu }, (_, i) => first + i).join('|')
  return '^blk\\.(?!(?:' + gpu + ')\\.)[0-9]+\\.ffn_.*_exps.*=CPU'
}

const VALID_ID = /^[A-Za-z0-9_.:/-]+$/
const REL = /^([A-Za-z0-9_. -]+\/)*[A-Za-z0-9_. -]+\.gguf$/i
const inside = (root, path) => path.startsWith(root + sep)

function relativeGguf(value) {
  if (typeof value !== 'string' || !REL.test(value) || value.split('/').some(p => p === '.' || p === '..')) {
    throw new Error('Model files must be relative GGUF paths within their configured directory.')
  }
  return value
}
function normalize(config) {
  const models = config.localModels ?? []
  const imports = config.models ?? []
  if (!Array.isArray(models) || !Array.isArray(imports)) throw new Error('Model config must contain arrays.')
  const seen = new Set()
  const names = new Set()
  return [
    ...models.map(item => ({ ...item, importFile: undefined })),
    ...imports.map(item => {
      const file = relativeGguf(item.fileName)
      if (basename(file) !== file || names.has(file)) throw new Error('Import files must have unique GGUF basenames.')
      names.add(file)
      return { ...item, importFile: file, modelFile: item.modelFile ?? file }
    }),
  ].map(item => {
    if (!VALID_ID.test(item.model ?? '') || seen.has(item.model) || typeof item.displayName !== 'string') {
      throw new Error('Models require unique IDs and display names.')
    }
    seen.add(item.model)
    const numCtx = item.numCtx ?? 16384
    const mtp = item.mtp ?? 0
    if (!Number.isInteger(numCtx) || numCtx < 1024 || numCtx > 524288 ||
        !integer(mtp, 0, item.supportsMtp === true ? 8 : 0)) throw new Error('Invalid default model settings.')
    if (item.supportsMtp !== undefined && typeof item.supportsMtp !== 'boolean') throw new Error('Invalid MTP capability.')
    if (item.expertOffload !== undefined && typeof item.expertOffload !== 'boolean') throw new Error('Invalid expert offload setting.')
    if (item.expertLayers !== undefined && (!item.expertOffload || !integer(item.expertLayers, 1, 256))) throw new Error('Invalid expert layer count.')
    if (!validOption(item, 'hotCacheMiB', item.hotCacheMiB ?? 0) ||
        !validOption(item, 'hotCpuPercent', item.hotCpuPercent ?? 90) ||
        !validOption(item, 'cacheFit', item.cacheFit ?? false) || !validOption(item, 'loadMode', item.loadMode ?? 'mmap')) throw new Error('Invalid default hot expert cache settings.')
    if (item.extraShards !== undefined && !Array.isArray(item.extraShards)) throw new Error('Invalid split GGUF list.')
    return { ...item, numCtx, mtp, modelFile: relativeGguf(item.modelFile),
      mmproj: item.mmproj === undefined ? undefined : relativeGguf(item.mmproj),
      extraShards: (item.extraShards ?? []).map(relativeGguf) }
  })
}

async function modelFile(root, file) {
  const path = join(root, file)
  try {
    if (!inside(await realpath(root), await realpath(path)) || !(await stat(path)).isFile()) return null
    await access(path, constants.R_OK)
    const fd = await open(path, 'r')
    try {
      const magic = Buffer.alloc(4)
      const { bytesRead } = await fd.read(magic, 0, 4, 0)
      return bytesRead === 4 && magic.toString() === 'GGUF' ? path : null
    } finally { await fd.close() }
  } catch { return null }
}

async function atomic(path, data) {
  const temp = path + '.' + randomUUID()
  try {
    await writeFile(temp, data, { flag: 'wx', mode: 0o600 })
    await rename(temp, path)
  } finally { await unlink(temp).catch(() => {}) }
}

function tcpOpen(port) {
  return new Promise(resolve => {
    const socket = createConnection({ host: '127.0.0.1', port })
    const done = value => { socket.destroy(); resolve(value) }
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
    socket.setTimeout(800, () => done(false))
  })
}
async function procStart(pid) {
  try {
    const status = await readFile('/proc/' + pid + '/stat', 'utf8')
    const values = status.slice(status.lastIndexOf(')') + 2).split(' ')
    if (['Z', 'X'].includes(values[0])) return null
    if (!/^\d+$/.test(values[19])) throw new Error('Invalid process identity.')
    return values[19]
  } catch (error) {
    if (['ENOENT', 'ESRCH'].includes(error.code)) return null
    throw error
  }
}

// A pidfd binds the signal to the process instance, not a reusable numeric PID.
// Python is optional for graceful TERM on systems without pidfd, but mandatory
// for escalating to KILL; an uncertain process is never force-killed.
const PIDFD_SIGNAL = `
import os, sys, signal
pid, start, binary, preset, port, sig = sys.argv[1:]
try:
    fd = os.pidfd_open(int(pid))
except ProcessLookupError:
    sys.exit(3)
except (AttributeError, OSError):
    sys.exit(5)
try:
    root = '/proc/' + pid
    with open(root + '/stat') as f:
        st = f.read().rsplit(')', 1)[1].strip().split()
    if st[0] in ('Z', 'X') or st[19] != start:
        sys.exit(3)
    if os.path.realpath(root + '/exe', strict=True) != os.path.realpath(binary, strict=True):
        sys.exit(4)
    with open(root + '/cmdline', 'rb') as f:
        args = f.read().decode().split(chr(0))
    if '--models-preset' not in args or '--port' not in args:
        sys.exit(4)
    if args[args.index('--models-preset') + 1] != preset or args[args.index('--port') + 1] != port:
        sys.exit(4)
    signal.pidfd_send_signal(fd, getattr(signal, sig))
except (ProcessLookupError, FileNotFoundError):
    sys.exit(3)
except (AttributeError, NotImplementedError):
    sys.exit(5)
except Exception:
    sys.exit(4)
finally:
    os.close(fd)
`
function send(res, status, payload) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}
function fault(status, message) {
  const error = new Error(message)
  error.status = status
  return error
}
async function bodyOf(req) {
  let data = ''
  for await (const chunk of req) {
    data += chunk
    if (data.length > 4096) throw fault(400, '请求太长。')
  }
  try {
    const body = JSON.parse(data)
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid JSON')
    return body
  } catch { throw fault(400, '无效的请求。') }
}

export function apply(ctx, config = {}) {
  return applyBridge(ctx, config)
}

export function applyLocal(ctx, config = {}) {
  const root = config.root ?? join(homedir(), 'devtools', 'llama-control')
  const importRoot = config.importRoot ?? join(root, 'import')
  const port = config.port ?? 11435
  for (const path of [root, importRoot]) {
    if (typeof path !== 'string' || !isAbsolute(path) || /[\r\n\0;]/.test(path)) throw new Error('Use an absolute local path.')
  }
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid service port.')
  const binary = join(root, 'runtime', 'llama-server')
  const runtime = dirname(binary)
  const stateDir = join(root, 'run')
  const files = join(root, 'models')
  const preset = join(stateDir, 'local-models.ini')
  const settingsPath = join(stateDir, 'settings.json')
  const pidPath = join(stateDir, 'router.json')
  const keyPath = join(stateDir, 'api-key')
  const activeOptionsPath = join(stateDir, 'active-options.json')
  const credential = config.apiKeyEnv ?? 'LLAMA_LOCAL_API_KEY'
  if (!/^[A-Z_][A-Z0-9_]*$/.test(credential)) throw new Error('Invalid API key reference.')
  const models = normalize(config)
  let busy = false
  let liveOverride = null
  let hydratePromise

  // Detect the runtime capability, not a hard-coded build number; cache by binary identity.
  let featureProbe
  async function supportsCacheFit() {
    let info
    try { info = await stat(binary) } catch { return false }
    const stamp = [info.ino, info.size, info.mtimeMs].join(':')
    if (featureProbe?.stamp === stamp) return featureProbe.promise
    const promise = new Promise(resolve => execFile(binary, ['--help'], {
      timeout: 7000, maxBuffer: 2 * 1024 * 1024,
      env: { ...process.env, LD_LIBRARY_PATH: runtime + ':/usr/lib/wsl/lib' },
    }, (error, stdout, stderr) => resolve(!error && /--moe-cache-fit\s/.test(stdout + stderr))))
    featureProbe = { stamp, promise }
    return promise
  }

  async function api(path, body, timeout = 8000) {
    const response = await fetch('http://127.0.0.1:' + port + path, {
      headers: { authorization: 'Bearer ' + (await readFile(keyPath, 'utf8')).trim(), 'content-type': 'application/json' },
      ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeout),
    })
    const result = await response.json().catch(() => ({}))
    if (!response.ok) throw new Error('llama.cpp ' + path + ' returned HTTP ' + response.status)
    return result
  }
async function readRecord() {
    try {
      const rec = JSON.parse(await readFile(pidPath, 'utf8'))
      if (!Number.isSafeInteger(rec.pid) || rec.pid < 2 || typeof rec.start !== 'string' || !/^\d+$/.test(rec.start)) {
        throw fault(502, '本地进程记录无效，保留记录以便排查。')
      }
      return rec
    } catch (error) {
      if (error.code === 'ENOENT') return null
      throw error
    }
  }
  const sameRecord = (a, b) => a && b && a.pid === b.pid && a.start === b.start
  async function inspect(record) {
    if (!record) return 'gone'
    try {
      if (await procStart(record.pid) !== record.start) return 'gone'
      if (await realpath('/proc/' + record.pid + '/exe') !== await realpath(binary)) return 'unknown'
      const argv = (await readFile('/proc/' + record.pid + '/cmdline', 'utf8')).split('\0')
      const presetIndex = argv.indexOf('--models-preset'), portIndex = argv.indexOf('--port')
      if (presetIndex < 0 || portIndex < 0 || argv[presetIndex + 1] !== preset || argv[portIndex + 1] !== String(port)) return 'unknown'
      return await procStart(record.pid) === record.start ? 'owned' : 'gone'
    } catch {
      try { if (await procStart(record.pid) !== record.start) return 'gone' } catch {}
      return 'unknown'
    }
  }
  async function sendSignal(record, sig) {
    const state = await inspect(record)
    if (state === 'gone') return
    if (state !== 'owned') throw fault(502, '无法确认 llama.cpp 进程身份，未发送信号。')
    const code = await new Promise(resolve => {
      const helper = spawn('python3', ['-c', PIDFD_SIGNAL, String(record.pid), record.start, binary, preset, String(port), sig], { stdio: 'ignore' })
      helper.once('error', () => resolve(5))
      helper.once('close', value => resolve(value))
    })
    if (code === 0 || code === 3) return
    if (code !== 5 || sig !== 'SIGTERM') throw fault(502, '无法安全发送 ' + sig + '，已保留进程记录。')
    // Legacy non-pidfd platform: re-check immediately before graceful TERM only.
    const again = await inspect(record)
    if (again === 'gone') return
    if (again !== 'owned') throw fault(502, '无法确认 llama.cpp 进程身份，未发送信号。')
    try { process.kill(record.pid, sig) } catch (error) { if (error.code !== 'ESRCH') throw error }
  }
  async function clearRecord(record) {
    if (sameRecord(await readRecord(), record)) await unlink(pidPath).catch(error => { if (error.code !== 'ENOENT') throw error })
  }
  const life = createLifecycle({ inspect, sendSignal, clearRecord, tcpOpen: () => tcpOpen(port), sleep, fault })
  async function owner() {
    const record = await readRecord()
    return await inspect(record) === 'owned' ? record.pid : null
  }
  async function serviceState() {
    const record = await readRecord()
    const state = await inspect(record)
    if (state === 'owned') return 'managed'
    if (state === 'unknown') return 'external'
    return await tcpOpen(port) ? 'external' : 'stopped'
  }
  async function persistOverride(value) {
    const rec = await readRecord()
    if (value && rec && await inspect(rec) === 'owned') {
      await atomic(activeOptionsPath, JSON.stringify({ record: rec, override: value }) + '\n')
    } else {
      await unlink(activeOptionsPath).catch(error => { if (error.code !== 'ENOENT') throw error })
    }
    liveOverride = value
  }
  async function hydrateOverride() {
    try {
      const saved = JSON.parse(await readFile(activeOptionsPath, 'utf8'))
      const rec = await readRecord()
      const item = models.find(x => x.model === saved.override?.model)
      if (sameRecord(rec, saved.record) && await inspect(rec) === 'owned' && item &&
          MODEL_KEYS.every(k => validOption(item, k, saved.override.value?.[k]))) liveOverride = saved.override
    } catch { /* no valid temporary state */ }
  }
  function hydrate() { return hydratePromise ??= hydrateOverride() }
  function revisionOf(item, data) {
    return createHash('sha256').update(JSON.stringify(effective(item, data))).digest('hex').slice(0, 24)
  }
  async function settings() {
    try {
      const data = JSON.parse(await readFile(settingsPath, 'utf8'))
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid settings JSON')
      return data
    } catch (error) {
      if (error.code === 'ENOENT') return {}
      throw error
    }
  }
  function effective(item, data) {
    const entry = Object.hasOwn(data, item.model) ? data[item.model] : {}
    const opts = defaults(item)
    for (const key of MODEL_KEYS) if (validOption(item, key, entry?.[key])) opts[key] = entry[key]
    return opts
  }
  async function installed(item) {
    const all = await Promise.all([item.modelFile, ...item.extraShards, ...(item.mmproj ? [item.mmproj] : [])]
      .map(file => modelFile(files, file)))
    return all.every(Boolean)
  }
  async function writePreset(data, override = liveOverride) {
    const lines = ['version = 1']
    for (const item of models) {
      if (!await installed(item)) continue
      const opts = override?.model === item.model ? override.value : effective(item, data)
      const fields = {
        model: join(files, item.modelFile), alias: item.model, c: opts.numCtx,
        parallel: 1, 'flash-attn': 'on', jinja: true, 'load-on-startup': false,
        'load-mode': 'mmap', 'lazy-mode': 'on', 'cache-ram': 0,
        'cache-type-k': opts.kvType, 'cache-type-v': opts.kvType,
        'sleep-idle-seconds': 300,
        'spec-type': opts.mtp ? 'draft-mtp' : 'none',
      }
      if (opts.mtp) fields['spec-draft-n-max'] = opts.mtp
      if (opts.placement === 'layers') Object.assign(fields, { 'n-gpu-layers': opts.gpuLayers, fit: 'off' })
      if (opts.placement === 'experts') {
        if (opts.cacheFit && await supportsCacheFit()) {
          // Unspecified expert placement, cache size and microbatches are chosen
          // by llama.cpp. An explicit load mode or CPU share still constrains it.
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
      if (config.threads !== undefined) {
        if (!Number.isInteger(config.threads) || config.threads < 1 || config.threads > 128) throw new Error('Invalid threads')
        Object.assign(fields, { threads: config.threads, 'threads-batch': config.threads })
      }
      lines.push('', '[' + routerId(item.model) + ']', ...Object.entries(fields).map(([key, value]) => key + ' = ' + value))
    }
    await mkdir(stateDir, { recursive: true, mode: 0o700 })
    await atomic(preset, lines.join('\n') + '\n')
  }
  async function start() {
    if (await serviceState() !== 'stopped') throw fault(409, '本地端口已被占用。')
    await access(binary, constants.X_OK)
    await persistOverride(null)
    await writePreset(await settings())
    const credentials = ctx.get?.('credentials')
    if (!credentials) throw new Error('DSH credentials service is required.')
    let key = (await credentials.resolve(credential))?.value
    if (!key) {
      key = randomBytes(32).toString('hex')
      await credentials.set(credential, key)
    }
    if (!/^[A-Za-z0-9_.~-]{24,256}$/.test(key)) throw new Error('The local llama.cpp API key must be at least 24 safe ASCII characters.')
    await atomic(keyPath, key + '\n')
    const cache = join(root, 'cache')
    await mkdir(cache, { recursive: true, mode: 0o700 })
    const log = await open(join(stateDir, 'llama-server.log'), 'a', 0o600)
    let child, record
    try {
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('LLAMA_ARG_')))
      child = spawn(binary, ['--host', '127.0.0.1', '--port', String(port), '--models-preset', preset,
        '--models-max', '1', '--api-key-file', keyPath, '--no-webui', '--offline'], {
        cwd: root, env: { ...env, LD_LIBRARY_PATH: runtime + ':/usr/lib/wsl/lib', LLAMA_CACHE: cache },
        detached: true, stdio: ['ignore', log.fd, log.fd],
      })
      await new Promise((yes, no) => { child.once('spawn', yes); child.once('error', no) })
      const startTime = await procStart(child.pid)
      if (!startTime) throw new Error('Runner exited before PID registration.')
      record = { pid: child.pid, start: startTime }
      await atomic(pidPath, JSON.stringify(record))
      for (let i = 0; i < 36; i++) {
        if (!await owner()) throw new Error('Runner did not stay open.')
        try {
          const result = await api('/models', undefined, 500)
          if (Array.isArray(result.data)) { child.unref(); return }
        } catch { /* startup still in progress */ }
        await sleep(250)
      }
      throw new Error('Router startup timed out.')
} catch (error) {
      // A failed start is not proof that its subprocess exited. Keep ownership
      // until the exact child is gone, even when shutdown timed out.
      if (!record && child?.pid && child.exitCode === null && child.signalCode === null) {
        try {
          const startTime = await procStart(child.pid)
          if (startTime) record = { pid: child.pid, start: startTime }
        } catch {}
      }
      if (record) {
        try {
          if (!await readRecord()) await atomic(pidPath, JSON.stringify(record))
          await life.terminate(record, { gracePolls: 20, killPolls: 20 })
        } catch (cleanup) {
          child?.unref()
          throw fault(502, 'llama.cpp 启动失败且尚未确认停止；' + (cleanup.status ? cleanup.message : '已保留进程记录，请检查运行日志。'))
        }
      } else if (child?.pid && child.exitCode === null && child.signalCode === null) {
        // No reliable identity: do not send a signal to a bare PID.
        child.unref()
        throw fault(502, 'llama.cpp 启动失败，未能记录进程身份；请检查运行日志及端口状态。')
      }
      throw fault(502, 'llama.cpp 启动失败；已确认启动进程退出。请检查运行日志。')
    } finally { await log.close() }
  }
  async function stop() {
    const record = await readRecord()
    if (!record || await inspect(record) !== 'owned') throw fault(409, '只停止由插件启动且身份可确认的 llama.cpp。')
    await life.terminate(record)
    await persistOverride(null)
  }
  function lookup(id) {
    const item = models.find(item => item.model === id)
    if (!item) throw fault(400, '请选择已登记的模型。')
    return item
  }
  function statusOf(list, id) { return list.find(entry => entry.id === routerId(id))?.status }
  async function list(reload = false) {
    const response = await api('/models' + (reload ? '?reload=1' : ''), undefined, reload ? 30000 : 5000)
    if (!Array.isArray(response.data)) throw new Error('Invalid router state.')
    return response.data
  }
  async function waitUnloaded(item) {
    for (let i = 0; i < 75; i++) {
      const state = statusOf(await list(), item.model)
      if (!state || !['loaded', 'loading', 'sleeping'].includes(state.value)) return
      await sleep(200)
    }
    throw fault(502, '模型未能卸载，请稍后重试。')
  }
  async function preload(item, force = false) {
    if (!await installed(item)) throw fault(409, '模型文件不完整。')
    let state = statusOf(await list(), item.model)
    if (state?.value === 'loaded' && !force) return
    // Wake sleeping models and recycle a worker if its startup settings changed.
    if (state?.value === 'sleeping' || (force && ['loaded', 'loading'].includes(state?.value))) {
      await api('/models/unload', { model: routerId(item.model) }, 30000)
      await waitUnloaded(item)
      state = statusOf(await list(), item.model)
    }
    if (state?.value !== 'loading') await api('/models/load', { model: routerId(item.model) }, 150000)
    for (let i = 0; i < 500; i++) {
      state = statusOf(await list(), item.model)
      if (state?.value === 'loaded') return
      if (state?.failed || !state) throw fault(502, '模型加载失败，请检查 llama.cpp 日志。')
      await sleep(250)
    }
    throw fault(502, '模型加载超时，请检查 llama.cpp 日志。')
  }
  async function configure(item, updates, { saveDefault, load, expectedRevision }) {
    if (!await installed(item)) throw fault(409, '模型文件不完整。')
    const state = await serviceState()
    if (state === 'external') throw fault(409, '端口由其他服务占用。')
    if (state !== 'managed') liveOverride = null
    const old = await settings()
    if (expectedRevision !== undefined && expectedRevision !== revisionOf(item, old)) throw fault(409, '其他控制器已修改默认参数，请刷新后重新编辑。')
    const previousOverride = liveOverride
    const before = effective(item, old)
    const value = { ...before, ...updates }
    if (value.placement === 'experts' && value.cacheFit && !await supportsCacheFit()) throw fault(409, '当前 llama.cpp 不支持自动专家缓存，请升级运行时或关闭自动适配。')
    const previous = previousOverride?.model === item.model ? previousOverride.value : before
    const next = saveDefault ? { ...old, [item.model]: value } : old
    let override = previousOverride
    if (load) override = saveDefault || sameOptions(value, before) ? null : { model: item.model, value }
    else if (saveDefault && !previousOverride && state === 'managed' && !sameOptions(before, value)) {
      const entry = statusOf(await list(), item.model)
      if (['loading', 'loaded', 'sleeping'].includes(entry?.value)) override = { model: item.model, value: before }
    }
    const writeSettings = () => atomic(settingsPath, JSON.stringify(next, null, 2) + '\n')
    if (state === 'stopped') {
      if (!load) {
        await mkdir(stateDir, { recursive: true, mode: 0o700 })
        await writeSettings()
        return { value }
      }
      await start()
    }
    try {
      if (saveDefault || load) {
        await writePreset(next, override)
        await list(true)
      }
      if (load) {
        try { await preload(item, !sameOptions(previous, value)) }
        catch (error) { throw fault(502, '未能用这组参数加载模型。请减少显存占用或查看 llama.cpp 日志。') }
      }
      if (saveDefault) await writeSettings()
      await persistOverride(override)
      return { value }
    } catch (error) {
      await writePreset(old, previousOverride).catch(() => {})
      await list(true).catch(() => {})
      throw error
    }
  }

  function route(path, method, fn) {
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', auth: 'required', path: PREFIX + path,
      handler: async (req, res, peer) => {
        if (!peer || peer.signal?.aborted) return send(res, 401, { message: 'DSH sign-in required.' })
        if (req.method !== method) {
          res.statusCode = 405; res.setHeader('allow', method); res.end(); return
        }
        const change = method === 'POST'
        if (change && busy) return send(res, 409, { message: '已有本地模型操作正在进行。' })
        if (change) busy = true
        try {
          await hydrate()
          const payload = await fn(req)
          send(res, payload?.settingsSaved === true ? 502 : 200, payload)
        } catch (error) {
          send(res, error.status ?? 502, { message: error.status ? error.message : '本地 llama.cpp 操作失败，请检查运行日志。' })
        } finally {
          if (change) busy = false
        }
      },
    }), name + ': ' + method + ' ' + path)
  }
  const getManaged = async () => {
    if (await serviceState() !== 'managed') throw fault(409, '请先仅启动 llama.cpp。')
  }
  route('/status', 'GET', async () => ({ service: { state: await serviceState(), busy } }))
  route('/models', 'GET', async () => {
    const service = await serviceState()
    const localSettings = await settings()
    const router = service === 'managed' ? await list().catch(() => null) : []
    const observed = router !== null
    const cacheFitAvailable = await supportsCacheFit()
    return { service: { state: service, busy }, models: await Promise.all(models.map(async item => {
      const present = await installed(item)
      const routerState = observed ? statusOf(router, item.model) : null
      const saved = present ? effective(item, localSettings) : null
      const modelState = !present ? 'missing' : service === 'managed' ? (!observed ? 'unknown' : routerState?.value ?? 'unregistered') : service === 'stopped' ? 'unloaded' : 'unknown'
      const requestedActive = ['loaded', 'loading', 'sleeping'].includes(modelState) ? (liveOverride?.model === item.model ? liveOverride.value : saved) : null
      const active = requestedActive?.cacheFit && !cacheFitAvailable ? { ...requestedActive, cacheFit: false, loadMode: 'mmap' } : requestedActive
      return { model: item.model, displayName: item.displayName, installed: present,
        registered: observed ? Boolean(routerState) : null, canLoad: present && service !== 'external' && observed,
        state: modelState, loaded: observed ? routerState?.value === 'loaded' : null, activeSettings: active,
        settingsRevision: saved ? revisionOf(item, localSettings) : null, supportsMtp: item.supportsMtp === true,
        supportsVision: Boolean(item.mmproj), supportsExperts: item.expertOffload === true,
        expertLayers: item.expertLayers ?? 0, kvTypes: KV_TYPES, supportsCacheFit: item.expertOffload === true && cacheFitAvailable,
        settings: saved,
        temporary: !!active && !!saved && !sameOptions(active, saved), settingsError: !observed }
    })) }
  })
  route('/toggle', 'POST', async req => {
    let target
    if (req.headers?.['content-type']?.includes('application/json')) {
      const body = await bodyOf(req); target=body.target
      if (!['managed','stopped'].includes(target) || Object.keys(body).some(k=>k!=='target')) throw fault(400,'无效的目标状态。')
    } else req.resume()
    const state = await serviceState()
    if (state === 'external') throw fault(409, '端口由其他服务占用。')
    target ??= state === 'managed' ? 'stopped' : 'managed'
    if (target !== state) await (target === 'stopped' ? stop() : start())
    return { service: { state: target, busy: false } }
  })
  route('/settings', 'POST', async req => {
    const body = await bodyOf(req)
    const item = lookup(body.model)
    const { model, load = false, saveDefault = true, expectedRevision, ...updates } = body
    if ((expectedRevision !== undefined && (typeof expectedRevision !== 'string' || !/^[a-f0-9]{24}$/.test(expectedRevision))) || typeof load !== 'boolean' || typeof saveDefault !== 'boolean' || (!saveDefault && !load) ||
        !Object.keys(updates).length ||
        Object.entries(updates).some(([key, value]) => !validOption(item, key, value))) {
      throw fault(400, '无效的模型设置。')
    }
    const { value } = await configure(item, updates, { saveDefault, load, expectedRevision })
    return { model, settings: value, loaded: load, saved: saveDefault }
  })
  route('/load', 'POST', async req => {
    const body = await bodyOf(req)
    if (Object.keys(body).some(key => key !== 'model')) throw fault(400, '无效的加载请求。')
    const item = lookup(body.model)
    await configure(item, {}, { saveDefault: false, load: true })
    return { model: item.model, service: { state: 'managed', busy: false } }
  })
  route('/imports', 'GET', async () => ({
    importRoot, models: (await Promise.all(models.filter(item => item.importFile).map(async item => {
      const source = await modelFile(importRoot, item.importFile)
      return source ? { fileName: item.importFile, model: item.model, displayName: item.displayName,
        bytes: (await stat(source)).size, imported: await installed(item) } : null
    }))).filter(Boolean),
  }))
  route('/import', 'POST', async req => {
    const body = await bodyOf(req)
    const item = models.find(item => item.importFile && item.importFile === body.fileName)
    if (!item || Object.keys(body).some(key => key !== 'fileName')) throw fault(400, '该文件不在导入清单中。')
    const source = await modelFile(importRoot, item.importFile)
    if (!source) throw fault(409, '找不到可读的 GGUF 文件。')
    if (await serviceState() === 'external') throw fault(409, '端口由其他服务占用。')
    const destination = join(files, item.modelFile)
    await mkdir(dirname(destination), { recursive: true })
    if (!inside(await realpath(files), await realpath(dirname(destination)) + sep)) throw fault(409, '无效的模型目录。')
    if (!await modelFile(files, item.modelFile)) {
      try { await link(source, destination) } catch (error) {
        if (error.code !== 'EXDEV') throw error
        await copyFile(source, destination, constants.COPYFILE_EXCL)
      }
    }
    if (await serviceState() === 'managed') {
      await writePreset(await settings()); await list(true)
    }
    return { model: item.model, message: 'GGUF 已登记到本地 llama.cpp。' }
  })
}
