import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { applyLocal as apply } from '../index.js'

const tmp = await mkdtemp(join(tmpdir(), 'llama-control-test-'))
const routes = new Map()
const context = { effect(run) { run() }, webServer: { register(route) { routes.set(route.path.split('/').at(-1), route) } } }
const server = createServer(c => c.end())
try {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = server.address().port
  const gguf = { model: 'qwen4:test', displayName: 'Qwen', modelFile: 'dir/first.gguf', extraShards: ['dir/second.gguf'],
    mmproj: 'dir/mmproj.gguf', dflashDraft:'dir/draft.gguf', numCtx: 131072, mtp: 1, supportsMtp: true, expertOffload: true, expertLayers: 40, hotCacheMiB: 768 }
  const dense = { model: 'dense:q4', displayName: 'Dense', modelFile: 'dense.gguf' }
  assert.throws(() => apply(context, { root: tmp, localModels: [{ ...gguf, modelFile: '../first.gguf' }] }), /relative GGUF/)
  assert.throws(() => apply(context, { root: tmp, localModels: [{ ...gguf, dflashDraft: '../outside.gguf' }] }), /relative GGUF/)
  assert.throws(() => apply(context, { root: tmp, localModels: [{ ...gguf, supportsMtp: false }] }), /default/)
  assert.throws(() => apply(context, { root: tmp, localModels: [gguf, gguf] }), /unique/)
  const root = join(tmp, 'root')
  await mkdir(join(root, 'models/dir'), { recursive: true })
  await mkdir(join(root, 'import'))
  await writeFile(join(root, 'models/dir/first.gguf'), 'GGUFfake')
  await writeFile(join(root, 'models/dir/mmproj.gguf'), 'GGUFfake')
  await writeFile(join(tmp, 'outside.gguf'), 'GGUFfake')
  await symlink(join(tmp, 'outside.gguf'), join(root, 'models/dense.gguf'))
  await writeFile(join(root, 'import/added.gguf'), 'GGUFfake')
  apply(context, { root, port, localModels: [gguf, dense], models: [{ model: 'added:q4', displayName: 'Added', fileName: 'added.gguf' }] })
  for (const r of routes.values()) assert.equal(r.auth, 'required')
  assert.equal(routes.size, 7)
  const okPeer = { signal: new AbortController().signal }
  async function dispatch(route, data, { peer = okPeer, method = data ? 'POST' : 'GET' } = {}) {
    const req = Readable.from(data ? [JSON.stringify(data)] : [])
    req.method = method
    const res = { setHeader() {}, end(value) { this.body = value ? JSON.parse(value) : null } }
    await routes.get(route).handler(req, res, peer)
    return res
  }
  assert.equal((await dispatch('models', undefined, { peer: null })).statusCode, 401)
  assert.equal((await dispatch('models', undefined, { peer: { signal: AbortSignal.abort() } })).statusCode, 401)
  assert.equal((await dispatch('models', {})).statusCode, 405)
  assert.equal((await dispatch('toggle', {})).statusCode, 409)
  assert.equal((await dispatch('load', { model: gguf.model, command: 'not allowed' })).statusCode, 400)
  const external = await dispatch('models')
  assert.equal(external.body.service.state, 'external')
  assert.ok(external.body.models.every(m=>!m.canLoad&&m.loaded===null&&m.activeSettings===null))
  await new Promise(resolve => server.close(resolve))
  let r = await dispatch('models')
  assert.equal(r.body.service.state, 'stopped')
  assert.equal(r.body.models[0].installed, false)
  assert.equal(r.body.models[1].installed, false)
  await writeFile(join(root, 'models/dir/second.gguf'), 'GGUFfake')
  r = await dispatch('models')
  assert.equal(r.body.models[0].canLoad, true)
  assert.equal(r.body.models[0].loaded, false)
  assert.equal(r.body.models[0].settings.hotCacheMiB, 768)
  assert.equal(r.body.models[0].settings.visionDevice, 'cpu')
  assert.equal(r.body.models[0].expertLayers, 40)
  // All subsets of main shard, extra shard and vision projector: the
  // catalog must offer a loadable model iff every required file is valid.
  const required=['first.gguf','second.gguf','mmproj.gguf'].map(name=>join(root,'models/dir',name))
  for(let mask=0;mask<8;mask++){
    for(let i=0;i<required.length;i++){
      if(mask&(1<<i)) await writeFile(required[i],'GGUFfake')
      else await unlink(required[i]).catch(e=>{if(e.code!=='ENOENT')throw e})
    }
    const m=(await dispatch('models')).body.models[0]
    assert.equal(m.installed,mask===7)
    assert.equal(m.canLoad,mask===7)
  }
  for(const file of required){
    await writeFile(file,'NOTGGUF')
    assert.equal((await dispatch('models')).body.models[0].canLoad,false)
    await writeFile(file,'GGUFfake')
  }
  for(const path of ['../first.gguf','/tmp/first.gguf','dir/../first.gguf','dir/./first.gguf','dir/file.txt','dir/first.gguf;command'])
    assert.throws(()=>apply(context,{root,localModels:[{...gguf,modelFile:path}]}),/relative GGUF/)

  for (const numCtx of [32768, 65536, 131072, 262144, 524288]) {
    const saved = await dispatch('settings', { model: gguf.model, numCtx, mtp: 1, saveDefault: true })
    assert.equal(saved.statusCode, 200)
    assert.equal(saved.body.loaded, false)
    assert.equal(saved.body.settings.numCtx, numCtx)
    assert.equal((await dispatch('models')).body.service.state, 'stopped')
  }
  for (const args of [{ mtp: 9 }, { mtp: true }, { expertGpuLayers: 41 }, { hotCpuPercent: 101 }, { hotCacheMiB: -1 }, { cacheFit: 'yes' }, { loadMode: 'bad' }, { gpuLayers: 1.5 }, { saveDefault: false }, { kvType: 'nvfp4' }, { draftKvType: 'nvfp4' }, { placement: 'arbitrary' }, { numCtx: '65536' }, { numCtx: 65536, load: 'true' }, { numCtx: 65536, path: '/tmp/no' }]) {
    assert.equal((await dispatch('settings', { model: gguf.model, ...args })).statusCode, 400)
  }
  for (const fields of [{ mtp: 1 }, { draftMode:'dflash2' }, { dflashDepth:3 }, { draftKvType: 'q5_1' }, { placement: 'experts' }, { hotCacheMiB: 768 }, { cacheFit: true }, { loadMode: 'none' }, { visionDevice: 'gpu' }]) {
    assert.equal((await dispatch('settings', { model: dense.model, ...fields })).statusCode, 400)
  }
  for(const draftKvType of ['f16','q8_0','q5_1','q4_0']){
    const saved=await dispatch('settings',{model:gguf.model,draftKvType})
    assert.equal(saved.statusCode,200)
    assert.equal(saved.body.settings.draftKvType,draftKvType)
    assert.equal(saved.body.loaded,false)
  }
  assert.equal((await dispatch('settings', { model: gguf.model, cacheFit: true })).statusCode, 409)
  assert.equal((await dispatch('settings', { model: gguf.model, loadMode: 'none' })).statusCode, 200)
  assert.equal((await dispatch('settings', { model: gguf.model, loadMode: 'mmap' })).statusCode, 200)
  await mkdir(join(root, 'runtime'))
  await writeFile(join(root, 'runtime/llama-server'), '#!/bin/sh\nprintf -- "--moe-cache-fit supports automatic cache; --spec-type draft-dflash2\\n"\n', { mode: 0o700 })
  assert.equal((await dispatch('models')).body.models[0].supportsCacheFit, true)
  assert.equal((await dispatch('models')).body.models[1].supportsCacheFit, false)
  const missingDraft=(await dispatch('models')).body.models[0]
  assert.equal(missingDraft.canLoad,true)
  assert.equal(missingDraft.supportsDflash2,false)
  assert.equal((await dispatch('settings',{model:gguf.model,draftMode:'dflash2'})).statusCode,409)
  await writeFile(join(root,'models/dir/draft.gguf'),'GGUFdraft')
  assert.equal((await dispatch('models')).body.models[0].supportsDflash2,true)
  for(const dflashDepth of [1,3,7]){
    const r=await dispatch('settings',{model:gguf.model,draftMode:'dflash2',dflashDepth,saveDefault:true,load:false})
    assert.equal(r.statusCode,200);assert.equal(r.body.settings.draftMode,'dflash2');assert.equal(r.body.settings.dflashDepth,dflashDepth);assert.equal(r.body.loaded,false)
  }
  assert.equal((await dispatch('settings',{model:gguf.model,draftMode:'mtp'})).statusCode,200)

  const fitSaved = await dispatch('settings', { model: gguf.model, cacheFit: true, loadMode: 'none', hotCpuPercent: 0 })
  assert.equal(fitSaved.statusCode, 200)
  assert.equal(fitSaved.body.settings.cacheFit, true)
  assert.equal(fitSaved.body.settings.loadMode, 'none')
  assert.equal((await dispatch('settings', { model: gguf.model, cacheFit: false, loadMode: 'mmap', hotCpuPercent: 90 })).statusCode, 200)
  const stored = JSON.parse(await readFile(join(root, 'run/settings.json'), 'utf8'))
  assert.equal(stored[gguf.model].numCtx, 524288)
  assert.equal(stored[gguf.model].hotCacheMiB, 768)
  assert.equal(stored[dense.model], undefined)
  assert.equal((await dispatch('import', { fileName: '../outside.gguf' })).statusCode, 400)
  assert.equal((await dispatch('imports')).body.models[0].bytes, 8)
  assert.equal((await dispatch('import', { fileName: 'added.gguf' })).statusCode, 200)
  assert.equal(await readFile(join(root, 'models/added.gguf'), 'utf8'), 'GGUFfake')
  assert.equal((await dispatch('imports')).body.models[0].imported, true)
  assert.equal((await dispatch('models')).body.models[2].canLoad, true)
  console.log('Authenticated routes, external port refusal, tag and path allowlists, split GGUF completeness, and GGUF import passed.')
} finally {
  if (server.listening) await new Promise(resolve => server.close(resolve))
  await rm(tmp, { recursive: true, force: true })
}
