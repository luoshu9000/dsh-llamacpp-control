import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {mkdir,mkdtemp,writeFile,rm,stat} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {once} from 'node:events'
import {setTimeout as sleep} from 'node:timers/promises'
const root=await mkdtemp(join(tmpdir(),'dsh-bridge-test-'))
const serverScript=fileURLToPath(new URL('../bridge-server.js',import.meta.url))
const clientScript=fileURLToPath(new URL('../bridge-client.js',import.meta.url))
let server
try {
 await mkdir(join(root,'run'));await mkdir(join(root,'models'))
 await writeFile(join(root,'models/test.gguf'),'GGUFfixture')
 await writeFile(join(root,'run/api-key'),'fixture-key-abcdefghijklmnopqrstuvwxyz\n',{mode:0o600})
 await writeFile(join(root,'run/bridge-config.json'),JSON.stringify({root,port:21435,localModels:[{model:'fixture:q4',displayName:'Fixture',modelFile:'test.gguf',numCtx:32768}]}))
 server=spawn(process.execPath,[serverScript,root],{stdio:['ignore','ignore','inherit']})
 for(let i=0;i<40;i++){if(await stat(join(root,'run/control-v1.sock')).then(s=>s.isSocket()).catch(()=>false))break;await sleep(50)}
 const call=(name,payload)=>new Promise((yes,no)=>{
  const c=spawn(process.execPath,[clientScript,root],{stdio:['pipe','pipe','inherit']});let out=''
  c.stdout.on('data',x=>out+=x);c.on('error',no);c.on('close',()=>{try{yes(JSON.parse(out))}catch(e){no(e)}});c.stdin.end(JSON.stringify({name,payload}))
 })
 const a=await call('models'),b=await call('models')
 assert.equal(a.status,200);assert.deepEqual(a.body,b.body)
 const rev=a.body.models[0].settingsRevision
 const saved=await call('settings',{model:'fixture:q4',numCtx:65536,saveDefault:true,load:false,expectedRevision:rev})
 assert.equal(saved.status,200)
 const second=await call('models')
 assert.equal(second.body.models[0].settings.numCtx,65536)
 assert.notEqual(second.body.models[0].settingsRevision,rev)
 assert.equal((await call('settings',{model:'fixture:q4',numCtx:131072,saveDefault:true,load:false,expectedRevision:rev})).status,409)
 const restored=await call('settings',{model:'fixture:q4',numCtx:32768,saveDefault:true,load:false,expectedRevision:second.body.models[0].settingsRevision})
 assert.equal(restored.status,200);assert.equal((await call('models')).body.models[0].settings.numCtx,32768)
 // Independent concurrent clients contend for the same revision. Only one
 // can commit; stale writes never overwrite it. Vary both desired settings.
 const sizes=[32768,65536,131072,262144,524288]
 for (let i=0;i<16;i++) {
  const before=(await call('models')).body.models[0]
  const choices=sizes.filter(n=>n!==before.settings.numCtx)
  const changes=[choices[i%choices.length],choices[(i+1)%choices.length]]
  const results=await Promise.all(changes.map(numCtx=>call('settings',{model:'fixture:q4',numCtx,saveDefault:true,load:false,expectedRevision:before.settingsRevision})))
  assert.deepEqual(results.map(r=>r.status).sort(),[200,409])
  const winner=changes[results.findIndex(r=>r.status===200)]
  const after=await call('models')
  assert.equal(after.body.models[0].settings.numCtx,winner)
  assert.equal(after.body.service.state,'stopped')
 }
 assert.equal((await call('bad')).status,404)
 console.log('Shared backend: independent clients, default synchronization, stale version rejection, restoration and route allowlist passed.')
} finally {
 if(server&&server.exitCode===null){server.kill('SIGTERM');await once(server,'exit')}
 await rm(root,{recursive:true,force:true})
}
