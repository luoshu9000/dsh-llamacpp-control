import assert from 'node:assert/strict'

let registration
let slotRegistration
let sent
const model = {
  model: 'qwen4:test', displayName: 'Qwen4', installed: true, registered: true,
  canLoad: true, loaded: false, supportsMtp: true, settingsError: false,
  settings: { numCtx: 65536, mtp: 0 },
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
  const store = props.hooks.ollamaControl
  store.set({ ...store.getSnapshot(), service: 'managed', models: [model], selected: model.model, dialogOwner: 'session' })
  const render = element => {
    if (element == null || typeof element !== 'object') return element
    if (typeof element.type === 'function') return render(element.type({ ...element.props, children: element.children }))
    return { ...element, children: element.children.map(render) }
  }
  const flatten = element => element && typeof element === 'object'
    ? [element, ...element.children.flatMap(flatten)] : []
  let tree = flatten(render(createElement(slotRegistration.Component, {
    ...props, useLlamaCppControl: selector => selector(store.getSnapshot()),
  })))
  const style = tree.filter(node => node.type === 'style').map(node => node.children.join('')).join('\n')
  assert.match(style, /prefers-color-scheme: dark/)
  assert.match(style, /--dsw-alias-background-default/)
  assert.match(style, /focus-visible/)
  assert.match(style, /:disabled/)
  assert.ok(tree.some(node => node.props.role === 'dialog' && node.props['aria-modal'] === true))
  assert.ok(tree.some(node => node.type === 'input' && node.props.type === 'range' && node.props.max === 4))
  assert.ok(tree.some(node => node.type === 'input' && node.props.role === 'switch' && !node.props.disabled))
  store.set({ ...store.getSnapshot(), service: 'stopped', models: [{ ...model, registered: false, settings: null }] })
  const renderDialog = () => flatten(render(createElement(slotRegistration.Component, {
    ...props, useLlamaCppControl: selector => selector(store.getSnapshot()),
  })))
  const button = (label) => renderDialog().find(node => node.type === 'button' && node.children.includes(label))
  assert.equal(button('仅启动 llama.cpp').props.disabled, false)
  assert.ok(renderDialog().some(node => node.type === 'input' && node.props.type === 'range' && node.props.disabled))
  const calls = []
  globalThis.fetch = async (url, options) => {
    calls.push(url)
    if (url === '/llamacpp-control/toggle') return Response.json({ service: { state: 'managed' } })
    if (url === '/llamacpp-control/settings') {
      sent = JSON.parse(options.body)
      return Response.json({ settings: { numCtx: 131072, mtp: 1 } })
    }
    if (url === '/llamacpp-control/models') return Response.json({ service: { state: 'managed' }, models: [model] })
    throw new Error(`Unexpected URL: ${url}`)
  }
  await button('仅启动 llama.cpp').props.onClick()
  assert.deepEqual(calls, ['/llamacpp-control/toggle', '/llamacpp-control/models'])
  assert.ok(renderDialog().some(node => node.type === 'input' && node.props.type === 'range' && !node.props.disabled))
  props.chooseContext(2)
  props.chooseMtp(true)
  await button('仅保存参数').props.onClick()
  assert.deepEqual(sent, { model: model.model, numCtx: 131072, mtp: 1 })
  props.chooseContext(2)
  props.chooseMtp(true)
  await button('保存并加载').props.onClick()
  assert.deepEqual(sent, { model: model.model, numCtx: 131072, mtp: 1, load: true })
  assert.ok(!calls.includes('/llamacpp-control/load'))
  store.set({ ...store.getSnapshot(), models: [{ ...model, supportsMtp: false }], dialogOwner: 'session' })
  tree = flatten(render(createElement(slotRegistration.Component, {
    ...props, useLlamaCppControl: selector => selector(store.getSnapshot()),
  })))
  assert.ok(tree.some(node => node.type === 'input' && node.props.role === 'switch' && node.props.disabled))
  console.log('DSH client render, theme, accessibility, disabled MTP, and settings payload checks passed.')
} finally {
  globalThis.window = realWindow
  globalThis.fetch = realFetch
}
