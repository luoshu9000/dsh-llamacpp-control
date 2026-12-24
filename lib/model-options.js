// One option schema for the host, the UI and saved-setting migration.
export const CTX = [32768, 65536, 131072, 262144, 524288]
export const KV_TYPES = ['q5_1', 'q8_0', 'q4_0', 'f16']
export const BATCH_SIZES = [0, 128, 256, 512, 1024, 2048, 4096, 8192]
export const integer = (value, min, max) => Number.isInteger(value) && value >= min && value <= max
const experts = item => (item.expertOffload ?? item.supportsExperts) === true
const vision = item => Boolean(item.mmproj ?? item.supportsVision)
const dflash = item => Boolean(item.dflashDraft ?? item.dflashConfigured ?? item.supportsDflash2)
const supportsDraft = item => item.supportsMtp === true || dflash(item)
export const draftActive = opts => opts.draftMode === 'dflash2' || opts.mtp > 0
const range = (min,max) => (_item,v) => integer(v,min,max)
const oneOf = values => (_item,v) => values.includes(v)
const batch = oneOf(BATCH_SIZES)
const schema = {
  numCtx: [i=>i.numCtx, (i,v)=>CTX.includes(v)||v===(i.numCtx??i.settings?.numCtx)],
  kvType: [()=> 'q5_1', oneOf(KV_TYPES)],
  mtp: [i=>i.mtp,(i,v)=>integer(v,0,i.supportsMtp?8:0)],
  draftMode: [i=>i.draftMode??'mtp',(i,v)=>v==='mtp'||dflash(i)&&v==='dflash2'],
  dflashDepth: [i=>i.dflashDepth??(dflash(i)?3:0),(i,v)=>integer(v,dflash(i)?1:0,dflash(i)?7:0)],
  visionDevice: [()=> 'cpu',(i,v)=>v==='cpu'||vision(i)&&v==='gpu'],
  placement: [i=>experts(i)?'experts':'auto',(i,v)=>['auto','layers'].includes(v)||experts(i)&&v==='experts'],
  gpuLayers: [()=>0,range(0,999)],
  expertGpuLayers: [()=>0,(i,v)=>integer(v,0,i.expertLayers??0)],
  hotCacheMiB: [i=>i.hotCacheMiB??0,(i,v)=>integer(v,0,experts(i)?65536:0)],
  hotCpuPercent: [i=>i.hotCpuPercent??90,range(0,100)],
  cacheFit: [i=>i.cacheFit??false,(i,v)=>typeof v==='boolean'&&(!v||experts(i))],
  loadMode: [i=>i.loadMode??'mmap',(i,v)=>v==='mmap'||experts(i)&&['auto','none','dio'].includes(v)],
  batchSize: [i=>i.batchSize??0,batch],
  ubatchSize: [i=>i.ubatchSize??0,batch],
  draftUbatch: [i=>i.draftUbatch??0,(i,v)=>batch(i,v)&&(v===0||supportsDraft(i))],
  draftKvType: [i=>i.draftKvType??'f16',(i,v)=>KV_TYPES.includes(v)&&(v==='f16'||supportsDraft(i))],
}
export const MODEL_KEYS = Object.keys(schema)
export const sameOptions = (a,b) => MODEL_KEYS.every(key=>a[key]===b[key])
export const defaults = item => Object.fromEntries(MODEL_KEYS.map(key=>[key,schema[key][0](item)]))
export const validOption = (item,key,value) => Object.hasOwn(schema,key)&&schema[key][1](item,value)
export function validCombination(options) {
  const explicit=['batchSize','ubatchSize','draftUbatch'].map(key=>options[key]??0).filter(Boolean)
  return explicit.every((n,i)=>i===0||n<=explicit[i-1])
}
export function effectiveOptions(item,data) {
  const entry = Object.hasOwn(data,item.model) ? data[item.model] : {}
  const opts = defaults(item)
  for(const key of MODEL_KEYS) if(validOption(item,key,entry?.[key])) opts[key]=entry[key]
  if(!validCombination(opts)) for(const key of ['batchSize','ubatchSize','draftUbatch']) opts[key]=schema[key][0](item)
  return opts
}
export const validDraft = (item,draft) => Object.entries(draft).every(([k,v])=>validOption(item,k,v)) &&
  validCombination({...item.settings,...draft})
