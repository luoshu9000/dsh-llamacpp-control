import assert from 'node:assert/strict'

let registration
let slotRegistration
let sent
const model = {
  model: 'qwen4:test', displayName: 'Qwen4', installed: true, registered: true,
  canLoad: true, loaded: false, supportsMtp: true, settingsError: false,
  supportsVision: true, supportsExperts: true, expertLayers: 40, kvTypes: ['q5_1', 'q8_0'],
  settings: { numCtx: 65536, mtp: 1, kvType: 'q5_1', visionDevice: 'cpu', placement: 'experts',
    gpuLayers: 0, expertGpuLayers: 0, hotCacheMiB: 768, hotCpuPercent: 90, cacheFit: false, loadMode: 'mmap' },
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
    effect() {},
    slots: {
      inject(name, callback) {
        if (name === 'conversation.session.header.utilities') callback()
      },
      register(config, Component) { slotRegistration = { config, Component } },
    },
  })
  const props = slotRegistration.config.inject()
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
  console.log('DSH client render, theme, accessibility, settings and connection recovery checks passed.')
} finally {
  globalThis.window = realWindow
  globalThis.fetch = realFetch
}
