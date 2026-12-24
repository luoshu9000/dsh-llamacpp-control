// Isolated lifecycle policy. "gone" means this exact process instance is gone;
// an unavailable or unverifiable identity is NOT evidence of termination.
export function createLifecycle({ inspect, sendSignal, clearRecord, tcpOpen, sleep, fault }) {
  const fail = text => fault(502, text)
  async function waitGone(record, polls) {
    for (let i = 0; i <= polls; i++) {
      const state = await inspect(record)
      if (state === 'gone') return true
      if (state === 'unknown') throw fail('进程身份无法确认，已保留进程记录。')
      if (i < polls) await sleep(250)
    }
    return false
  }
  async function signal(record, sig) {
    const state = await inspect(record)
    if (state === 'gone') return false
    if (state !== 'owned') throw fail('进程身份无法确认，未发送 ' + sig + '。')
    await sendSignal(record, sig)
    return true
  }
  return {
    async terminate(record, { gracePolls = 80, killPolls = 20 } = {}) {
      if (await signal(record, 'SIGTERM') && !await waitGone(record, gracePolls)) {
        // Revalidate after the final grace-period wait and before escalation.
        if (await signal(record, 'SIGKILL') && !await waitGone(record, killPolls)) {
          throw fail('llama.cpp 尚未退出，已保留进程记录；请稍后重试或检查日志。')
        }
      }
      // Only delete the exact record after its process instance has exited.
      await clearRecord(record)
      for (let i = 0; i < 20; i++) {
        if (!await tcpOpen()) return
        await sleep(250)
      }
      throw fail('原 llama.cpp 进程已退出，但端口仍被占用；请检查其他本地服务。')
    },
  }
}
