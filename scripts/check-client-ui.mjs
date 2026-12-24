import assert from 'node:assert/strict'

let registration
let slotRegistration
const slotRegistrations=new Map()
let sent
const effects=[]
const model = {
  model: 'qwen4:test', displayName: 'Qwen4', installed: true, registered: true,
  canLoad: true, loaded: false, supportsMtp: true, settingsError: false,
  supportsVision: true, supportsExperts: true, expertLayers: 40, kvTypes: ['q5_1', 'q8_0'],
  settings: { numCtx: 65536, mtp: 1, kvType: 'q5_1', visionDevice: 'cpu', placement: 'experts',
    gpuLayers: 0, expertGpuLayers: 0, hotCacheMiB: 768, hotCpuPercent: 90, cacheFit: false, loadMode: 'mmap', batchSize:0, ubatchSize:0, draftUbatch:0, draftKvType:'f16', draftMode:'mtp', dflashDepth:0 },
}
const realWindow = globalThis.window
const realFetch = globalThis.fetch
try {
  globalThis.window = { __ModuleLoader__: { load: value => { registration = value } } }
  await import(`../lib/client.js?ui=${Date.now()}`)
  const createElement = (type, props, ...children) => ({ type, props: props || {}, children })
  const createSnapshotStore = initial => ({
    state: initial,
    getSnapshot() { return this.state },
    set(next) { this.state = next },
  })
  const bundle = registration.factory(name => {
    if (name === 'react') return { createElement }
    if (name === '@deepseek-ai/dsh-client-store') return { createSnapshotStore }
    throw new Error(`Unexpected module: ${name}`)
  })
  bundle.apply({
    effect(run) { effects.push(run) },
    slots: {
      inject(_name, callback) { callback() },
      register(config, Component) {
        slotRegistrations.set(config.name,{config,Component})
        if(config.name==='conversation.session.header.utilities')slotRegistration={config,Component}
      },
    },
  })
  assert.equal(slotRegistrations.size,2)
  const rootProps=slotRegistrations.get('conversation.header.leading').config.inject()
  const props = slotRegistration.config.inject()
  assert.equal(rootProps.owner,'root')
  assert.equal(props.owner,'session')
  assert.equal(rootProps.hooks.llamaCppControl,props.hooks.llamaCppControl)

  // Match DSH slot assembly: hook names become useX props, not hand-wired props.
  const hooks = Object.fromEntries(Object.entries(props.hooks).map(([name, source]) =>
    ['use' + name[0].toUpperCase() + name.slice(1), selector => selector(source.getSnapshot())]))
  const store = props.hooks.llamaCppControl
  store.set({ ...store.getSnapshot(), service: 'managed', models: [model], selected: model.model, dialogOwner: 'session' })
  const render = element => {
    if (element == null || typeof element !== 'object') return element
    if (typeof element.type === 'function') return render(element.type({ ...element.props, children: element.children }))
    return { ...element, children: element.children.map(render) }
  }
  const flatten = element => element && typeof element === 'object'
    ? [element, ...element.children.flatMap(flatten)] : []
  let tree = flatten(render(createElement(slotRegistration.Component, {
    ...props, ...hooks,
  })))
  const style = tree.filter(node => node.type === 'style').map(node => node.children.join('')).join('\n')
  assert.match(style, /prefers-color-scheme: dark/)
  assert.match(style, /--dsw-alias-background-default/)
  assert.match(style, /focus-visible/)
  assert.match(style, /:disabled/)
  assert.ok(tree.some(node => node.props.role === 'dialog' && node.props['aria-modal'] === true))
  assert.ok(tree.some(node => node.type === 'input' && node.props.type === 'range' && node.props.max === 4))
  assert.ok(tree.some(node => node.type === 'input' && node.props.role === 'switch' && !node.props.disabled))
  store.set({ ...store.getSnapshot(), service: 'stopped', models: [{ ...model, registered: false }] })
  const renderDialog = () => flatten(render(createElement(slotRegistration.Component, {
    ...props, ...hooks,
  })))
  const button = (label) => renderDialog().find(node => node.type === 'button' && node.children.includes(label))
  assert.equal(button('仅启动 llama.cpp').props.disabled, false)
  assert.ok(renderDialog().some(node => node.type === 'summary' && node.children.includes('高级选项 ')))
  assert.ok(renderDialog().some(node => node.type === 'input' && node.props.type === 'range' && !node.props.disabled))
  const calls = []
  globalThis.fetch = async (url, options) => {
    calls.push(url)
    if (url === '/llamacpp-control/settings') {
      sent = JSON.parse(options.body)
      return Response.json({ loaded: sent.load, saved: sent.saveDefault })
    }
    if (url === '/llamacpp-control/models') return Response.json({ service: { state: 'managed' }, models: [model] })
    throw new Error('Unexpected URL: ' + url)
  }
  props.setOption('hotCacheMiB', 1024)
  await button('应用并加载').props.onClick()
  assert.deepEqual(sent, { model: model.model, hotCacheMiB: 1024, saveDefault: false, load: true })
  props.setOption('numCtx', 131072)
  props.setOption('mtp', 2)
  props.setSaveDefault(true)
  await button('仅保存默认参数').props.onClick()
  assert.deepEqual(sent, { model: model.model, numCtx: 131072, mtp: 2, saveDefault: true, load: false })
  props.setOption('expertGpuLayers', 41)
  assert.equal(button('应用并加载').props.disabled, true)
  props.setOption('expertGpuLayers', 2)
  store.set({ ...store.getSnapshot(), models: [{ ...model, loaded: true }], dialogOwner: 'session' })
  await button('应用并重新加载').props.onClick()
  assert.deepEqual(sent, { model: model.model, expertGpuLayers: 2, saveDefault: false, load: true })
  store.set({ ...store.getSnapshot(), models: [{ ...model, supportsMtp: false, supportsVision: false, supportsExperts: false,
    settings: { ...model.settings, placement: 'auto' } }], dialogOwner: 'session' })
  tree = renderDialog()
  assert.ok(!tree.some(node => node.type === 'input' && node.props.role === 'switch'))
  assert.ok(!tree.some(node => node.type === 'option' && node.props.value === 'experts'))
  store.set({ ...store.getSnapshot(), models: [{ ...model, supportsCacheFit: true }], selected: model.model, dialogOwner: 'session' })
  props.setOption('cacheFit', true)
  props.setOption('loadMode', 'none')
  props.setOption('hotCpuPercent', 0)
  props.setSaveDefault(true)
  assert.ok(renderDialog().some(node => node.type === 'input' && node.props['aria-label'] === '自动适配专家缓存' && node.props.checked))
  assert.ok(!renderDialog().some(node => node.type === 'input' && node.props['aria-label'] === '热专家缓存'))
  await button('仅保存默认参数').props.onClick()
  assert.deepEqual(sent, { model: model.model, cacheFit: true, loadMode: 'none', hotCpuPercent: 0, saveDefault: true, load: false })
  // Exercise actual controls and cross-field validation, not only controller test calls.
  globalThis.fetch = async (url,options) => {
    if(url==='/llamacpp-control/settings'){sent=JSON.parse(options.body);return Response.json({})}
    return Response.json({service:{state:'stopped'},models:[model]})
  }
  const batchSelect=label=>renderDialog().find(node=>node.type==='label'&&node.children.some(child=>child?.type==='span'&&child.children.includes(label))).children.find(child=>child?.type==='select')
  for(const n of [128,256,512,1024,2048]) {
    batchSelect('逻辑批次（b）').props.onChange({target:{value:String(n)}})
    batchSelect('物理微批次（ub）').props.onChange({target:{value:String(n)}})
    batchSelect('MTP 微批次').props.onChange({target:{value:String(n)}})
    assert.equal(store.getSnapshot().draft.batchSize,n)
    await button('应用并加载').props.onClick()
    assert.deepEqual(sent,{model:model.model,batchSize:n,ubatchSize:n,draftUbatch:n,saveDefault:false,load:true})
  }
  for(const type of ['q8_0','q5_1','q4_0']){
    batchSelect('MTP 草稿 KV 精度').props.onChange({target:{value:type}})
    await button('应用并加载').props.onClick()
    assert.deepEqual(sent,{model:model.model,draftKvType:type,saveDefault:false,load:true})
  }
  const dflashModel={...model,dflashConfigured:true,supportsDflash2:true,settings:{...model.settings,dflashDepth:3}}
  store.set({...store.getSnapshot(),models:[dflashModel],selected:model.model,dialogOwner:'session'})
  batchSelect('预测方式').props.onChange({target:{value:'dflash2'}})
  assert.ok(renderDialog().some(n=>n.type==='input'&&n.props.type==='number'&&n.props.value===3))
  assert.ok(renderDialog().some(n=>n.type==='span'&&n.children.includes('DFlash2 微批次')))
  assert.ok(!renderDialog().some(n=>n.props['aria-label']==='MTP 多 Token 预测'))
  props.setOption('dflashDepth',4)
  await button('应用并加载').props.onClick()
  assert.deepEqual(sent,{model:model.model,draftMode:'dflash2',dflashDepth:4,saveDefault:false,load:true})
  store.set({...store.getSnapshot(),models:[model],selected:model.model})
  props.setOption('batchSize',128);props.setOption('ubatchSize',512)
  assert.equal(button('应用并加载').props.disabled,true)
  props.choose(model.model)
  // A failed background poll must not leave a stale red banner after recovery.
  globalThis.fetch = async () => { throw new Error('transient connection error') }
  await props.open('session', { focus() {} })
  assert.equal(store.getSnapshot().service, 'unknown')
  assert.equal(store.getSnapshot().connectionError, true)
  assert.ok(renderDialog().some(node => node.type === 'p' && node.children.some(s => typeof s === 'string' && s.includes('正在自动重连'))))
  assert.equal(button('加载模型').props.disabled, true)
  store.set({ ...store.getSnapshot(), message: '保留真实操作提示', error: true })
  globalThis.fetch = async () => Response.json({ service: { state: 'stopped' }, models: [{ ...model, state: 'unloaded' }] })
  // Simulate the next poll via a temporary failed operation's finally refresh.
  await props.open('session', { focus() {} })
  assert.equal(store.getSnapshot().connectionError, false)
  assert.equal(store.getSnapshot().service, 'stopped')
  assert.ok(!renderDialog().some(node => node.type === 'p' && node.children.some(s => typeof s === 'string' && s.includes('正在自动重连'))))
  assert.equal(button('启动并加载').props.disabled, false)
  // Startup only asks for status; opening during an outstanding status poll
  // must still request a fresh catalog before allowing interaction.
  props.close()
  let release
  const statusCalls=[]
  globalThis.fetch=async url=>{
    statusCalls.push(url)
    if(url.endsWith('/status')) return new Promise(resolve=>{release=()=>resolve(Response.json({service:{state:'managed'}}))})
    return Response.json({service:{state:'managed'},models:[{...model,state:'loaded',loaded:true}]})
  }
  const dispose=effects[0]()
  const opening=props.open('session',{focus(){}})
  assert.deepEqual(statusCalls,['/llamacpp-control/status'])
  release();await opening
  assert.deepEqual(statusCalls,['/llamacpp-control/status','/llamacpp-control/models'])
  assert.equal(store.getSnapshot().activeModel,model.model)
  dispose()
  console.log('DSH client render, theme, accessibility, settings and connection recovery checks passed.')
} finally {
  globalThis.window = realWindow
  globalThis.fetch = realFetch
}
