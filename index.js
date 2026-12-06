import { spawn } from 'node:child_process'
import { createConnection } from 'node:net'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { access, constants, copyFile, link, mkdir, open, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, sep } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

// Match the DSH profile entry, client module, and HTTP namespace.
export const name = 'llamacpp-control'
export const inject = ['webServer', 'connection', 'credentials']
const PREFIX = '/llamacpp-control'
const routerId = id => 'dsh-' + createHash('sha256').update(id).digest('hex').slice(0, 24)
const CTX = [32768, 65536, 131072, 262144, 524288]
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
        ![0, 1].includes(mtp) || (mtp === 1 && item.supportsMtp !== true)) throw new Error('Invalid default model settings.')
    if (item.supportsMtp !== undefined && typeof item.supportsMtp !== 'boolean') throw new Error('Invalid MTP capability.')
    if (item.expertOffload !== undefined && typeof item.expertOffload !== 'boolean') throw new Error('Invalid expert offload setting.')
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
  const status = await readFile('/proc/' + pid + '/stat', 'utf8')
  const values = status.slice(status.lastIndexOf(')') + 2).split(' ')
  if (values[0] === 'Z' || !/^\d+$/.test(values[19])) throw new Error('Process not running.')
  return values[19]
}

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
  const credential = config.apiKeyEnv ?? 'LLAMA_LOCAL_API_KEY'
  if (!/^[A-Z_][A-Z0-9_]*$/.test(credential)) throw new Error('Invalid API key reference.')
  const models = normalize(config)
  let busy = false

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
  async function owner() {
    try {
      const { pid, start } = JSON.parse(await readFile(pidPath, 'utf8'))
      if (!Number.isSafeInteger(pid) || pid < 2 || await procStart(pid) !== start) return null
      if (await realpath('/proc/' + pid + '/exe') !== await realpath(binary)) return null
      const argv = (await readFile('/proc/' + pid + '/cmdline', 'utf8')).split('\0')
      if (argv[argv.indexOf('--models-preset') + 1] !== preset ||
          argv[argv.indexOf('--port') + 1] !== String(port)) return null
      return pid
    } catch { return null }
  }
  async function serviceState() {
    if (await owner()) return 'managed'
    return await tcpOpen(port) ? 'external' : 'stopped'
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
    return { numCtx: CTX.includes(entry?.numCtx) ? entry.numCtx : item.numCtx,
      mtp: item.supportsMtp && [0, 1].includes(entry?.mtp) ? entry.mtp : item.mtp }
  }
  async function installed(item) {
    const all = await Promise.all([item.modelFile, ...item.extraShards, ...(item.mmproj ? [item.mmproj] : [])]
      .map(file => modelFile(files, file)))
    return all.every(Boolean)
  }
  async function writePreset(data) {
    const lines = ['version = 1']
    for (const item of models) {
      if (!await installed(item)) continue
      const opts = effective(item, data)
      const fields = {
        model: join(files, item.modelFile), alias: item.model, c: opts.numCtx,
        parallel: 1, 'flash-attn': 'on', jinja: true, 'load-on-startup': false,
        'load-mode': 'mmap', 'lazy-mode': 'on', 'cache-ram': 0,
        'cache-type-k': 'q5_1', 'cache-type-v': 'q5_1',
        'sleep-idle-seconds': 300,
        'spec-type': opts.mtp ? 'draft-mtp' : 'none',
      }
      if (opts.mtp) fields['spec-draft-n-max'] = 1
      if (item.expertOffload) Object.assign(fields, { 'n-gpu-layers': 99, 'cpu-moe': true, fit: 'off' })
      if (item.mmproj) Object.assign(fields, { mmproj: join(files, item.mmproj), 'no-mmproj-offload': true })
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
    let child
    try {
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('LLAMA_ARG_')))
      child = spawn(binary, ['--host', '127.0.0.1', '--port', String(port), '--models-preset', preset,
        '--models-max', '1', '--api-key-file', keyPath, '--no-webui', '--offline'], {
        cwd: root, env: { ...env, LD_LIBRARY_PATH: runtime + ':/usr/lib/wsl/lib', LLAMA_CACHE: cache },
        detached: true, stdio: ['ignore', log.fd, log.fd],
      })
      await new Promise((yes, no) => { child.once('spawn', yes); child.once('error', no) })
      await atomic(pidPath, JSON.stringify({ pid: child.pid, start: await procStart(child.pid) }))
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
      child?.kill('SIGTERM')
      await unlink(pidPath).catch(() => {})
      throw error
    } finally { await log.close() }
  }
  async function stop() {
    const pid = await owner()
    if (!pid) throw fault(409, '只停止由插件启动的 llama.cpp。')
    process.kill(pid, 'SIGTERM')
    for (let i = 0; i < 80; i++) {
      if (!await owner()) { await unlink(pidPath).catch(() => {}); return }
      await sleep(250)
    }
    throw new Error('Router is still shutting down.')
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
  async function preload(item) {
    if (!await installed(item)) throw fault(409, '模型文件不完整。')
    let state = statusOf(await list(), item.model)
    if (state?.value === 'loaded') return
    // An idle model may have gone to sleep. Wake it without generating user content.
    if (state?.value === 'sleeping') {
      await api('/models/unload', { model: routerId(item.model) }, 30000)
      for (let i = 0; i < 75; i++) {
        if (statusOf(await list(), item.model)?.value === 'unloaded') break
        await sleep(200)
      }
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
  async function save(item, updates) {
    if (!await installed(item)) throw fault(409, '模型文件不完整。')
    const old = await settings()
    const before = effective(item, old)
    const value = { ...before, ...updates }
    if (before.numCtx === value.numCtx && before.mtp === value.mtp) return value
    const next = { ...old, [item.model]: value }
    try {
      await writePreset(next)
      await list(true)
      await atomic(settingsPath, JSON.stringify(next, null, 2) + '\n')
      return value
    } catch (error) {
      await writePreset(old)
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
    const router = service === 'managed' ? await list().catch(() => []) : []
    return { service: { state: service, busy }, models: await Promise.all(models.map(async item => {
      const present = await installed(item)
      const routerState = statusOf(router, item.model)
      return { model: item.model, displayName: item.displayName, installed: present,
        registered: Boolean(routerState), canLoad: present && service !== 'external',
        loaded: routerState?.value === 'loaded', supportsMtp: item.supportsMtp === true,
        settings: service === 'managed' && present ? effective(item, localSettings) : null, settingsError: false }
    })) }
  })
  route('/toggle', 'POST', async req => {
    req.resume()
    const state = await serviceState()
    if (state === 'external') throw fault(409, '端口由其他服务占用。')
    await (state === 'managed' ? stop() : start())
    return { service: { state: state === 'managed' ? 'stopped' : 'managed', busy: false } }
  })
  route('/settings', 'POST', async req => {
    const body = await bodyOf(req)
    const item = lookup(body.model)
    const has = key => Object.hasOwn(body, key)
    if (Object.keys(body).some(key => !['model', 'numCtx', 'mtp', 'load'].includes(key)) ||
        (!has('numCtx') && !has('mtp')) || (has('numCtx') && !CTX.includes(body.numCtx)) ||
        (has('mtp') && (!item.supportsMtp || ![0, 1].includes(body.mtp))) ||
        (has('load') && typeof body.load !== 'boolean')) throw fault(400, '无效的模型设置。')
    await getManaged()
    const saved = await save(item, { ...(has('numCtx') ? { numCtx: body.numCtx } : {}), ...(has('mtp') ? { mtp: body.mtp } : {}) })
    if (body.load) {
      try { await preload(item) } catch {
        return { model: item.model, settings: saved, settingsSaved: true, message: '参数已保存，但模型加载失败。可直接重试加载。' }
      }
    }
    return { model: item.model, settings: saved, loaded: body.load === true }
  })
  route('/load', 'POST', async req => {
    const body = await bodyOf(req)
    if (Object.keys(body).some(key => key !== 'model')) throw fault(400, '无效的加载请求。')
    const item = lookup(body.model)
    if (!await installed(item)) throw fault(409, '模型文件不完整。')
    if (await serviceState() === 'stopped') await start()
    await getManaged()
    await preload(item)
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
