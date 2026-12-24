import { writeFile, rename, unlink } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'

// One allowlist for both authenticated HTTP and private bridge dispatch.
export const ROUTES = Object.freeze({status:'GET', models:'GET', toggle:'POST', settings:'POST', load:'POST', imports:'GET', import:'POST'})
export function fault(status, message) { return Object.assign(new Error(message), { status }) }
export async function atomic(path, data) {
  const temp = path + '.' + randomUUID()
  try { await writeFile(temp, data, { flag: 'wx', mode: 0o600 }); await rename(temp, path) }
  finally { await unlink(temp).catch(() => {}) }
}
export async function bodyOf(req, optional = false) {
  const chunks = []; let size = 0
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk); size += bytes.length
    if (size > 4096) throw fault(400, '请求太长。')
    chunks.push(bytes)
  }
  if (!size && optional) return undefined
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw Error()
    return body
  } catch { throw fault(400, '无效的请求。') }
}
export function send(res, status, payload) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

// All browser routes require the same authenticated, live peer and HTTP method.
// The private bridge uses these exact registered handlers as well.
export function register(ctx, name, handler) {
  const method = ROUTES[name]
  if (!method) throw Error('Unknown route')
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', auth: 'required', path: '/llamacpp-control/' + name,
    handler: async (req,res,peer) => {
      if (!peer || peer.signal?.aborted) return send(res,401,{message:'DSH sign-in required.'})
      if (req.method !== method) { res.statusCode=405; res.setHeader('allow',method); res.end(); return }
      return handler(req,res,method==='POST')
    },
  }), 'llamacpp-control: '+method+' '+name)
}
