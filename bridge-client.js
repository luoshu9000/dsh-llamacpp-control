import { createConnection } from 'node:net'
import { spawn } from 'node:child_process'
import { mkdir, open } from 'node:fs/promises'
import { join, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'

const root=process.argv[2]
if(process.platform!=='linux'||!isAbsolute(root??''))throw Error('WSL Linux root required')
const dir=join(root,'run'), socketPath=join(dir,'control-v1.sock')
let input='';for await(const c of process.stdin){input+=c;if(input.length>65536)throw Error('Input too large')}
const request=JSON.parse(input)
const connect=()=>new Promise((resolve,reject)=>{
 let buf='',settled=false
 const sock=createConnection(socketPath)
 const finish=(e,v)=>{if(settled)return;settled=true;sock.destroy();e?reject(e):resolve(v)}
 sock.setEncoding('utf8');sock.setTimeout(335000,()=>finish(Error('Timeout')))
 sock.on('error',e=>finish(e))
 sock.on('connect',()=>sock.write(JSON.stringify(request)+'\n'))
 sock.on('data',c=>{buf+=c;if(buf.length>1024*1024)return finish(Error('Oversize'));if(buf.includes('\n'))try{finish(null,JSON.parse(buf.split('\n')[0]))}catch(e){finish(e)}})
 sock.on('end',()=>{if(!settled)finish(Error('Incomplete response'))})
})
try{
 try{console.log(JSON.stringify(await connect()))}
 catch(e){
  if(!['ENOENT','ECONNREFUSED'].includes(e.code))throw e
  await mkdir(dir,{recursive:true,mode:0o700})
  const log=await open(join(dir,'bridge.log'),'a',0o600)
  try{
   const child=spawn('flock',['-n',join(dir,'control-v1.lock'),process.execPath,fileURLToPath(new URL('./bridge-server.js',import.meta.url)),root],{detached:true,stdio:['ignore',log.fd,log.fd]})
   await new Promise((yes,no)=>{child.once('spawn',yes);child.once('error',no)});child.unref()
  }finally{await log.close()}
  let result,last
  for(let i=0;i<40;i++){try{result=await connect();break}catch(e){last=e;if(!['ENOENT','ECONNREFUSED'].includes(e.code))throw e;await sleep(250)}}
  if(!result)throw last??Error('No controller')
  console.log(JSON.stringify(result))
 }
}catch{console.log(JSON.stringify({status:503,body:{message:'无法连接 WSL 共享控制服务。'}}))}
