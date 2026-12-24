import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { BATCH_SIZES, CTX, KV_TYPES, MODEL_KEYS, defaults, validOption, validCombination, effectiveOptions, validDraft, sameOptions } from '../lib/model-options.js'
import { applyLocal } from '../index.js'
import { expertCpuPattern, modelPreset } from '../lib/model-preset.js'
import { createLifecycle } from '../lib/lifecycle.js'
import { ROUTES, bodyOf, register } from '../lib/common.js'

let count = 0
function property(condition, label) { ++count; assert.ok(condition, label) }
let seed = 0x152a009d
const rand = n => ((seed = (Math.imul(seed,1664525)+1013904223)>>>0) % n)
const choose = a => a[rand(a.length)]
const dense = {model:'dense', modelFile:'dense.gguf', numCtx:16384, mtp:0}
const moe = {model:'moe', modelFile:'moe.gguf', dflashDraft:'draft.gguf', numCtx:131072, mtp:1, supportsMtp:true, mmproj:'projector.gguf', expertOffload:true, expertLayers:40}
const values = [null,undefined,NaN,Infinity,'1','auto','experts','mmap','none','dio','cpu','gpu','layers',true,false,{},[], -1,0,1,2,8,9,40,41,99,100,101,999,1000,65536,65537,...BATCH_SIZES,...CTX,...KV_TYPES,'mtp','dflash2']
for (const item of [dense,moe]) {
  const base = defaults(item)
  for (const key of MODEL_KEYS) property(validOption(item,key,base[key]), 'default is valid: '+key)
  for (let i=0;i<4096;i++) {
    const edits = Object.fromEntries([...MODEL_KEYS,'arbitrary','__proto__'].map(k=>[k,choose(values)]))
    const opts = effectiveOptions(item,{[item.model]:edits})
    property(Object.keys(opts).length===MODEL_KEYS.length, 'closed option schema')
    property(MODEL_KEYS.every(k=>validOption(item,k,opts[k])), 'no invalid effective option')
    property(validCombination(opts), 'joint batch constraints')
    property(sameOptions(opts,effectiveOptions(item,{[item.model]:opts})), 'normalization idempotence')
    property(!validDraft({...item,settings:base},{arbitrary:1}), 'unknown edits rejected')
    if(item===dense) property(opts.mtp===0&&opts.visionDevice==='cpu'&&opts.placement!=='experts'&&opts.hotCacheMiB===0&&!opts.cacheFit&&opts.draftUbatch===0&&opts.draftKvType==='f16'&&opts.draftMode==='mtp'&&opts.dflashDepth===0,'dense model never gains unsupported capabilities')
  }
}
for (const batchSize of BATCH_SIZES) for (const ubatchSize of BATCH_SIZES) for (const draftUbatch of BATCH_SIZES) {
  const a={batchSize,ubatchSize,draftUbatch}
  const explicit=[batchSize,ubatchSize,draftUbatch].filter(Boolean)
  property(validCombination(a)===explicit.every((n,i)=>i===0||n<=explicit[i-1]),'all 512 batch triples')
  property(validDraft({...moe,settings:defaults(moe)},a)===validCombination(a),'host and UI agree on batch combinations')
}
// Exhaustive preset mapping: each valid batch triple, policy mode, MTP choice
// and runtime capability must emit exact values or leave a runtime default.
for(const item of [dense,moe]) for(const placement of ['auto','layers',...(item===moe?['experts']:[])])
for(const cacheFit of [false,true]) for(const fitSupported of [false,true])
for(const mtp of item===moe?[0,1,2]:[0]) for(const batchSize of BATCH_SIZES) for(const ubatchSize of BATCH_SIZES) {
  const opts={...defaults(item),placement,cacheFit:cacheFit&&item===moe,mtp,batchSize,ubatchSize,draftUbatch:mtp&&ubatchSize?ubatchSize:0}
  if(!validCombination(opts)) continue
  const f=modelPreset(item,opts,'/test/models',11,fitSupported)
  property(f['batch-size']===(batchSize||undefined)&&f['ubatch-size']===(ubatchSize||undefined),'exact batch flags')
  property(f['spec-draft-n-ubatch']===(opts.draftUbatch||undefined),'draft batch only with MTP')
  property(f['spec-type']===(mtp?'draft-mtp':'none')&&f['spec-draft-n-max']===(mtp||undefined),'exact MTP depth')
  for(const draftKvType of item===moe?KV_TYPES:['f16']){
    const draft=modelPreset(item,{...opts,draftKvType},'/test/models',11,fitSupported)
    const expected=mtp&&draftKvType!=='f16'?draftKvType:undefined
    property(draft['spec-draft-type-k']===expected&&draft['spec-draft-type-v']===expected,'independent draft KV flags')
    property(draft['cache-type-k']===opts.kvType&&draft['cache-type-v']===opts.kvType,'target KV unchanged')
  }
  property(f['cache-type-k']===opts.kvType&&f['cache-type-v']===opts.kvType&&f.c===opts.numCtx,'context and precision')
  property(f.parallel===1&&f['load-on-startup']===false,'one slot, no weight load on router start')
  const fit=placement==='experts'&&opts.cacheFit&&fitSupported
  property(Boolean(f['moe-cache-fit'])===Boolean(fit),'auto fit only in compatible expert mode')
  property(!fit||(!Object.hasOwn(f,'moe-cache-mib')&&!Object.hasOwn(f,'n-gpu-layers')&&!Object.hasOwn(f,'cpu-moe')),'auto fit excludes conflicting manual placement')
  property(Boolean(f.mmproj)===Boolean(item.mmproj),'vision projector only if declared')
}
for(const dflashDepth of [1,2,3,4,5,6,7]) for(const mtp of [0,1,2]) for(const draftKvType of KV_TYPES){
  const opts={...defaults(moe),draftMode:'dflash2',dflashDepth,mtp,draftKvType,draftUbatch:256}
  const f=modelPreset(moe,opts,'/controlled/models',11,true)
  property(f['spec-type']==='draft-dflash2'&&f['spec-draft-n-max']===dflashDepth,'DFlash mode/depth independent of MTP setting')
  property(f['spec-draft-model']==='/controlled/models/draft.gguf'&&f['spec-draft-ngl']===99,'only declared draft path')
  property(f['spec-draft-n-ubatch']===256,'DFlash draft microbatch')
  property(f['cache-type-k']===opts.kvType&&f['cache-type-v']===opts.kvType,'DFlash target KV unchanged')
}
assert.throws(()=>modelPreset(dense,{...defaults(dense),draftMode:'dflash2'},'/test',11,true),/configured draft/)
// Enumerate each GPU-placement split, every block in a bounded main model,
// and the trailing MTP block. Only the final N expert tensors stay on GPU.
for (const total of [...Array.from({length:40},(_,i)=>i+1),64,128,256]) {
  for (let n=1;n<=total;n++) {
    const regex=new RegExp(expertCpuPattern(total,n).split('=')[0])
    for (let blk=0;blk<=total+1;blk++) {
      property(regex.test('blk.'+blk+'.ffn_gate_exps.weight') === (blk<total-n||blk>=total),'MoE expert partition')
      property(!regex.test('blk.'+blk+'.attn_q.weight'),'non-expert tensor unaffected')
    }
  }
}
// Exhaustive finite lifecycle model (5 observations; repeat last observation).
// In the real implementation every signal still uses a PID identity check.
const record={pid:42,start:'100'}
const states=['owned','gone','unknown']
for(let code=0;code<3**5;code++) {
  let n=code;const trace=Array.from({length:5},()=>{const x=states[n%3];n=Math.floor(n/3);return x})
  for(const busyPort of [false,true]) {
    let index=0,last,cleared=false,signals=[]
    const life=createLifecycle({
      inspect:async()=>last=trace[Math.min(index++,trace.length-1)],
      sendSignal:async(r,sig)=>{property(last==='owned'&&r===record,'signals only to owned identity');signals.push(sig)},
      clearRecord:async r=>{property(last==='gone'&&r===record,'clear only after exact process gone');cleared=true},
      tcpOpen:async()=>busyPort,sleep:async()=>{},fault:(status,message)=>Object.assign(new Error(message),{status})
    })
    let failed=false;try{await life.terminate(record,{gracePolls:1,killPolls:1})}catch(e){failed=true;assert.equal(e.status,502)}
    property(!signals.includes('SIGKILL')||signals[0]==='SIGTERM','escalation follows TERM')
    property(failed||cleared&&!busyPort,'success implies clear record and free port')
    property(!cleared||last==='gone','record never discarded after unknown identity')
    property(!busyPort||failed,'external port occupancy never reports stopped')
  }
}
// Each registered route has the same auth/method guards. Check every cross
// product of HTTP method and peer state; unauthenticated requests never enter.
for(const [name,method] of Object.entries(ROUTES)) {
  let route,inside=0
  const ctx={effect:fn=>fn(),webServer:{register:r=>route=r}}
  register(ctx,name,async()=>{inside++})
  property(route.auth==='required'&&route.kind==='exact','route requires auth')
  for(const peer of [null,{signal:AbortSignal.abort()},{signal:new AbortController().signal}]) {
    for(const verb of ['GET','POST','DELETE','PUT','HEAD']) {
      const prev=inside;const response={setHeader(){},end(){}}
      await route.handler({method:verb},response,peer)
      const valid=!!peer&&!peer.signal.aborted&&verb===method
      property(inside-prev===Number(valid),'auth/method gate')
      if(!valid) property(response.statusCode===(!peer||peer.signal.aborted?401:405),'correct rejection')
    }
  }
}
const utf=Buffer.from(JSON.stringify({text:'测试😀é'}))
for(let i=0;i<=utf.length;i++) property((await bodyOf(Readable.from([utf.subarray(0,i),utf.subarray(i)]))).text==='测试😀é','JSON split UTF-8 does not corrupt')
for(const text of ['null','[]','42','"x"','{','{}x',JSON.stringify({x:'一'.repeat(1500)})]) {
  await assert.rejects(bodyOf(Readable.from([Buffer.from(text)])),e=>e.status===400);count++
}
assert.equal(await bodyOf(Readable.from([]),true),undefined)
for(const model of [1, true, {toString:()=> 'coerced'}, [], null, 'white space']) {
  assert.throws(()=>applyLocal({}, {localModels:[{model,displayName:'invalid',modelFile:'ok.gguf'}]}),/unique IDs/);count++
}
console.log('Property checks passed:',count,'seed=0x152a009d; option normalization, capability gating, batch combinations, expert partition, bounded lifecycle, authentication, UTF-8, IDs')
