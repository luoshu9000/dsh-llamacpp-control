import { createServer } from 'node:net'
import { Readable } from 'node:stream'
import { mkdir, lstat, unlink, chmod, readFile, writeFile, rename } from 'node:fs/promises'
import { join, isAbsolute } from 'node:path'
import { randomUUID } from 'node:crypto'
import { applyLocal } from './index.js'

process.umask(0o077)
const root=process.argv[2]
if(process.platform!=='linux'||!isAbsolute(root??''))throw Error('WSL Linux root required')
const dir=join(root,'run'), socketPath=join(dir,'control-v1.sock'), configPath=join(dir,'bridge-config.json'), keyPath=join(dir,'api-key')
await mkdir(dir,{recursive:true,mode:0o700})
// Started only under an OS-held flock. A stale socket is removed only if it is a socket.
try{if(!(await lstat(socketPath)).isSocket())throw Error('Unexpected bridge socket path');await unlink(socketPath)}catch(e){if(e.code!=='ENOENT')throw e}
const methods={status:'GET',models:'GET',toggle:'POST',settings:'POST',load:'POST',imports:'GET',import:'POST'}
let routes=new Map(),loaded='',inflight=0,activePost=false,configPromise
const peer={signal:new AbortController().signal}
async function readKey(){const key=(await readFile(keyPath,'utf8')).trim();if(!/^[A-Za-z0-9_.~-]{24,256}$/.test(key))throw Error('Invalid key');return key}
async function saveKey(key){const p=keyPath+'.'+randomUUID();try{await writeFile(p,key+'\n',{mode:0o600,flag:'wx'});await rename(p,keyPath)}finally{await unlink(p).catch(()=>{})}}
async function reloadConfig(){
 const raw=await readFile(configPath,'utf8')
 if(raw===loaded)return
 if(inflight>0&&loaded)return
 const cfg=JSON.parse(raw)
 if(cfg.root!==root)throw Error('Bridge root mismatch')
 const next=new Map()
 const ctx={effect(run){run()},webServer:{register(route){next.set(route.path.split('/').at(-1),route);return()=>{}}},get(name){if(name==='credentials')return{resolve:async()=>({value:await readKey().catch(()=>undefined)}),set:async(_ref,key)=>saveKey(key)}}}
 applyLocal(ctx,cfg)
 routes=next;loaded=raw
}
function ensureConfig(){return configPromise??=(reloadConfig().finally(()=>{configPromise=null}))}
async function dispatch(request){
 if(!request||typeof request!=='object'||Array.isArray(request))return{status:400,body:{message:'Invalid control request'}}
 const {name,payload}=request
 if(name==='key')return{status:200,body:{key:await readKey()}} // Unix IPC only; never a browser route.
 if(!Object.hasOwn(methods,name))return{status:404,body:{message:'Unknown control operation'}}
 const change=methods[name]==='POST'
 if(change&&activePost)return{status:409,body:{message:'另一个控制器正在处理中，请稍候。'}}
 if(change)activePost=true
 try{
   await ensureConfig();inflight++
   try{
     const req=Readable.from(payload===undefined?[]:[JSON.stringify(payload)])
     req.method=methods[name];req.headers=payload===undefined?{}:{'content-type':'application/json'}
     let output
     const res={statusCode:200,setHeader(){},end(s){output=s?JSON.parse(s):{}}}
     await routes.get(name).handler(req,res,peer)
     if(!change&&output?.service&&activePost)output.service.busy=true
     return {status:res.statusCode,body:output??{}}
   }finally{inflight--}
 }finally{if(change)activePost=false}
}
const server=createServer(sock=>{
 let buf='',done=false
 sock.setEncoding('utf8');sock.setTimeout(340000,()=>sock.destroy())
 sock.on('error',()=>{});sock.on('data',c=>{
   if(done)return;buf+=c
   if(buf.length>65536){done=true;sock.end(JSON.stringify({status:400,body:{message:'Request too large'}})+'\n');return}
   if(!buf.includes('\n'))return
   done=true
   Promise.resolve().then(()=>dispatch(JSON.parse(buf.split('\n')[0]))).catch(()=>({status:503,body:{message:'WSL 控制后端不可用；请查看 bridge.log。'}})).then(r=>{if(!sock.destroyed)sock.end(JSON.stringify(r)+'\n')})
 })
})
server.on('error',e=>{console.error('Bridge socket:',e.code);process.exitCode=1})
server.listen(socketPath,async()=>{await chmod(socketPath,0o600);console.log('Shared WSL controller ready')})
for(const sig of ['SIGTERM','SIGINT'])process.on(sig,()=>server.close(()=>{unlink(socketPath).catch(()=>{}).finally(()=>process.exit(0))}))
