import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { apply } from '../index.js'

const root = await mkdtemp(join(tmpdir(), 'dsh-ollama-check-'))
const realFetch = globalThis.fetch
try {
  const routes = new Map()
  const ctx = { effect: (register) => register(), webServer: { register: (route) => routes.set(route.path, route) } }
  const localModels = ['legacy', 'new', 'missing'].map(model => ({
    model: model + ':q4', displayName: model, manifestPath: 'registry.ollama.ai/library/' + model + '/q4',
  }))
  for (const relative of ['manifests/registry.ollama.ai/library/legacy/q4', 'manifests-v2/ollama.com/library/new/q4']) {
    const path = join(root, 'models', relative)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, '{}')
  }
  apply(ctx, { root, localModels })
  assert.equal(routes.size, 6)
  for (const r of routes.values()) assert.equal(r.auth, 'required')
  const route = routes.get('/ollama-control/models')
  async function get(peer) {
    const response = { setHeader() {}, end: body => { response.body = JSON.parse(body) } }
    await route.handler({ method: 'GET' }, response, peer)
    return response
  }
  let calls = 0
  globalThis.fetch = async () => { calls++; throw new Error('service stopped') }
  assert.equal((await get(undefined)).statusCode, 401)
  assert.equal((await get({ signal: AbortSignal.abort() })).statusCode, 401)
  assert.equal(calls, 0)
  const r = await get({ signal: new AbortController().signal })
  assert.equal(r.statusCode, 200)
  assert.equal(r.body.service.state, 'stopped')
  assert.deepEqual(r.body.models.map(m => [m.installed, m.canLoad]), [[true, true], [true, true], [false, false]])
  assert.throws(() => apply(ctx, { root, localModels: [{ ...localModels[0], manifestPath: '../outside/file/tag' }] }), /stay below/)
  console.log('Host route, authenticated peer, and Ollama manifest checks passed.')
} finally {
  globalThis.fetch = realFetch
  await rm(root, { recursive: true, force: true })
}
