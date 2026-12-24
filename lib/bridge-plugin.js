import { spawn } from 'node:child_process'
import { mkdir, readFile, writeFile, rename, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomBytes, randomUUID } from 'node:crypto'

const ROUTES = {status:'GET', models:'GET', toggle:'POST', settings:'POST', load:'POST', imports:'GET', import:'POST'}
const bridgeScript = fileURLToPath(new URL('../bridge-client.js', import.meta.url))
const safePath = p => typeof p === 'string' && /^\/[A-Za-z0-9._ /-]+$/.test(p) && !p.split('/').includes('..')
async function atomic(path, value) {
  const tmp=path+'.'+randomUUID()
  try { await writeFile(tmp,value,{flag:'wx',mode:0o600});await rename(tmp,path) }
  finally { await unlink(tmp).catch(()=>{}) }
}
function fail(status,message){return Object.assign(new Error(message),{status})}
async function body(req) {
  let s=''; for await(const c of req){s+=c;if(s.length>4096)throw fail(400,'请求太长。')}
  if(!s)return undefined
  try { const v=JSON.parse(s); if(!v||typeof v!=='object'||Array.isArray(v))throw Error(); return v } catch{throw fail(400,'无效的请求。')}
}

export function createBridgeClient(config, platform=process.platform) {
  const root=config.root ?? (platform==='win32'?null:join(homedir(),'devtools','llama-control'))
  if(!safePath(root))throw Error('WSL control root must be an absolute Linux path.')
  const isWindows=platform==='win32'
  const distribution=config.distribution??'Ubuntu-24.04'
  const nodePath=config.nodePath
  const script=config.bridgeScript??bridgeScript
  if(isWindows&&(!/^[A-Za-z0-9._-]+$/.test(distribution)||!safePath(nodePath)||!safePath(script))) throw Error('Windows needs a valid WSL distribution, Linux nodePath and bridgeScript.')
  const exe=isWindows?'wsl.exe':process.execPath
  const args=isWindows?['--distribution',distribution,'--exec',nodePath,script,root]:[bridgeScript,root]
  return async (name,payload,timeout=330000)=>new Promise((resolve,reject)=>{
    const child=spawn(exe,args,{stdio:['pipe','pipe','ignore'],windowsHide:true})
    let output='',settled=false
    const finish=(error,value)=>{if(settled)return;settled=true;clearTimeout(timer);error?reject(error):resolve(value)}
    const timer=setTimeout(()=>{child.kill();finish(fail(503,'WSL 控制服务响应超时。'))},timeout)
    child.stdout.setEncoding('utf8');child.stdout.on('data',c=>{output+=c;if(output.length>1024*1024){child.kill();finish(fail(503,'WSL 控制服务响应过大。'))}})
    child.once('error',()=>finish(fail(503,'无法启动 WSL 控制客户端。')))
    child.once('close',code=>{try{const r=JSON.parse(output); if(!Number.isInteger(r.status))throw Error();finish(null,r)}catch{finish(fail(503,'WSL 控制服务不可达。'))}})
    child.stdin.on('error',()=>{})
    child.stdin.end(JSON.stringify({name,payload})+'\n')
  })
}

export function applyBridge(ctx,config={}) {
  const isWindows=process.platform==='win32'
  const root=config.root??(isWindows?null:join(homedir(),'devtools','llama-control'))
  const execute=createBridgeClient(config)
  const credentials=ctx.get?.('credentials')
  const ref=config.apiKeyEnv??(isWindows?'WSL_LLAMA_LOCAL_API_KEY':'LLAMA_LOCAL_API_KEY')
  if(!/^[A-Z_][A-Z0-9_]*$/.test(ref))throw Error('Invalid credentials reference.')
  const prepare=(async()=>{
    if(isWindows)return
    if(!credentials)throw Error('DSH credentials service required.')
    const dir=join(root,'run');await mkdir(dir,{recursive:true,mode:0o700})
    const keyPath=join(dir,'api-key')
    let key
    try{key=(await readFile(keyPath,'utf8')).trim()}catch(e){if(e.code!=='ENOENT')throw e}
    if(!key)key=(await credentials.resolve(ref))?.value
    if(!key)key=randomBytes(32).toString('hex')
    if(!/^[A-Za-z0-9_.~-]{24,256}$/.test(key))throw Error('Invalid local llama API key.')
    if((await credentials.resolve(ref))?.value!==key)await credentials.set(ref,key)
    // No credentials are included in the configuration snapshot.
    const {localModels,models,threads,port,importRoot}=config
    await atomic(keyPath,key+'\n')
    const path=join(dir,'bridge-config.json')
    const json=JSON.stringify({root,localModels,models,threads,port,importRoot,apiKeyEnv:ref},null,2)+'\n'
    if(await readFile(path,'utf8').catch(()=>null)!==json)await atomic(path,json)
  })()
  // Observe rejection even before the first browser request.
  prepare.catch(()=>{})
  let keyPromise, lastKeySync=0
  async function syncKey(force=false) {
    if(!isWindows)return
    if(!force && Date.now()-lastKeySync<30000)return
    if(!credentials)throw fail(503,'Windows DSH 凭据服务不可用。')
    if(keyPromise)return keyPromise
    keyPromise=(async()=>{
      const res=await execute('key',undefined,20000)
      if(res.status!==200||!(/^[A-Za-z0-9_.~-]{24,256}$/.test(res.body?.key??'')))throw fail(503,'无法同步 WSL 推理凭据。')
      if((await credentials.resolve(ref))?.value!==res.body.key)await credentials.set(ref,res.body.key)
      lastKeySync=Date.now()
    })().finally(()=>{keyPromise=null})
    return keyPromise
  }
  for (const [name,method] of Object.entries(ROUTES)) {
    ctx.effect(()=>ctx.webServer.register({kind:'exact',auth:'required',path:'/llamacpp-control/'+name,
      handler:async(req,res,peer)=>{
        const send=(status,payload)=>{res.statusCode=status;res.setHeader('content-type','application/json; charset=utf-8');res.setHeader('cache-control','no-store');res.end(JSON.stringify(payload))}
        if(!peer||peer.signal?.aborted)return send(401,{message:'DSH sign-in required.'})
        if(req.method!==method){res.statusCode=405;res.setHeader('allow',method);res.end();return}
        try {
          await prepare
          const payload=method==='POST'?await body(req):undefined
          await syncKey(method==='POST')
          const r=await execute(name,payload)
          // Internal bridge response is allowlisted; credentials are never exposed to the browser.
          return send(r.status,r.body)
        }catch(e){return send(e.status??503,{message:e.status?e.message:'WSL 共享控制后端不可达，请检查 WSL 配置。'})}
      }
    }),'llamacpp-control: shared WSL '+name)
  }
}
