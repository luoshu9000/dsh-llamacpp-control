import assert from 'node:assert/strict'
import { createLifecycle } from '../lib/lifecycle.js'
const record = {pid:42,start:'100'}
function fixture(mode) {
  let state='owned', ticks=0, signals=[], cleared=false
  const life=createLifecycle({
    inspect: async()=>state,
    sendSignal:async(_r,sig)=>{signals.push(sig);if(mode==='graceful'&&sig==='SIGTERM')state='gone';if(mode==='kill'&&sig==='SIGKILL')state='gone'},
    clearRecord:async r=>{assert.deepEqual(r,record);assert.equal(state,'gone');cleared=true},
    tcpOpen:async()=>mode==='port-held',
    sleep:async()=>{ticks++;if(mode==='pid-reused'&&ticks===2)state='gone';if(mode==='unknown'&&ticks===1)state='unknown';if(mode==='port-held'&&ticks===1)state='gone'},
    fault:(status,message)=>Object.assign(new Error(message),{status})
  })
  return {run:()=>life.terminate(record,{gracePolls:2,killPolls:2}),get:()=>({signals,cleared})}
}
for (const [mode, signals] of [['graceful',['SIGTERM']],['kill',['SIGTERM','SIGKILL']],['pid-reused',['SIGTERM']]]) {
  const f=fixture(mode);await f.run();assert.deepEqual(f.get(),{signals,cleared:true})
}
let f=fixture('unknown');await assert.rejects(f.run(),/身份/);assert.deepEqual(f.get(),{signals:['SIGTERM'],cleared:false})
f=fixture('stubborn');await assert.rejects(f.run(),/尚未退出/);assert.deepEqual(f.get(),{signals:['SIGTERM','SIGKILL'],cleared:false})
f=fixture('port-held');await assert.rejects(f.run(),/端口仍被占用/);assert.equal(f.get().cleared,true)
console.log('Lifecycle: graceful, escalation, PID reuse, uncertain identity, failed kill, and port ownership passed.')
