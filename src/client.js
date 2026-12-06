import { createElement } from 'react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'

const MODELS_ROUTE = '/llamacpp-control/models'
const TOGGLE_ROUTE = '/llamacpp-control/toggle'
const LOAD_ROUTE = '/llamacpp-control/load'
const SETTINGS_ROUTE = '/llamacpp-control/settings'
const CONTEXT_SIZES = [32768, 65536, 131072, 262144, 524288]
const CONTEXT_LABELS = ['32K', '64K', '128K', '256K', '512K']

function sameModels(left, right) {
  return left.length === right.length && left.every((item, index) => {
    const other = right[index]
    return item.model === other.model && item.displayName === other.displayName &&
      item.installed === other.installed && item.registered === other.registered &&
      item.canLoad === other.canLoad && item.loaded === other.loaded &&
      item.supportsMtp === other.supportsMtp && item.settingsError === other.settingsError &&
      item.settings?.numCtx === other.settings?.numCtx && item.settings?.mtp === other.settings?.mtp
  })
}

class LlamaCppControlController {
  constructor() {
    this.view = createSnapshotStore({
      service: 'unknown', busy: false, models: [], selected: '',
      dialogOwner: null, message: '', error: false, contextChoice: null, mtpChoice: null,
    })
    this.pending = false
    this.disposed = false
    this.abort = new AbortController()
    this.refreshing = null
    this.timer = null
  }

  publish(change) {
    if (this.disposed) return
    const current = this.view.getSnapshot()
    if (change.models && sameModels(current.models, change.models)) change = { ...change, models: current.models }
    if (Object.entries(change).every(([key, value]) => Object.is(current[key], value))) return
    this.view.set({ ...current, ...change })
  }

  start() {
    void this.refresh()
    this.timer = setInterval(() => { void this.refresh() }, 10_000)
  }

  stop() {
    this.disposed = true
    clearInterval(this.timer)
    this.abort.abort()
  }

  refresh() {
    if (this.refreshing) return this.refreshing
    this.refreshing = (async () => {
      try {
        const response = await fetch(MODELS_ROUTE, { cache: 'no-store', signal: this.abort.signal })
        if (!response.ok) throw new Error('无法读取本地 llama.cpp 状态。')
        const body = await response.json()
        const models = Array.isArray(body.models) ? body.models : []
        const service = body.service?.state ?? 'unknown'
        const current = this.view.getSnapshot()
        const selected = models.some(item => item.model === current.selected && item.canLoad)
          ? current.selected : (models.find(item => item.canLoad)?.model ?? '')
        this.publish({ service, models, selected, busy: this.pending || body.service?.busy === true,
          ...(selected === current.selected ? {} : { contextChoice: null, mtpChoice: null }) })
      } catch (error) {
        if (!this.disposed) this.publish({ service: 'unknown', busy: this.pending, error: true, message: error.message })
      }
    })().finally(() => { this.refreshing = null })
    return this.refreshing
  }

  open(owner, trigger) {
    this.trigger = trigger
    this.publish({ dialogOwner: owner, message: '', error: false })
    void this.refresh()
  }

  close() {
    this.publish({ dialogOwner: null })
    this.trigger?.focus()
    this.trigger = null
  }
  choose(model) { this.publish({ selected: model, contextChoice: null, mtpChoice: null }) }
  chooseContext(index) { this.publish({ contextChoice: CONTEXT_SIZES[index] ?? null }) }
  chooseMtp(enabled) { this.publish({ mtpChoice: enabled ? 1 : 0 }) }

  async post(route, payload, success, clearDraft = true) {
    if (this.pending || this.view.getSnapshot().busy) return
    this.pending = true
    this.publish({ busy: true, message: '正在处理，请稍候…', error: false })
    try {
      const response = await fetch(route, {
        method: 'POST', cache: 'no-store', signal: this.abort.signal,
        ...(payload === undefined ? {} : {
          headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
        }),
      })
      const body = await response.json().catch(() => ({}))
      if (clearDraft && (response.ok || body.settingsSaved === true)) {
        this.publish({ contextChoice: null, mtpChoice: null })
      }
      if (!response.ok) throw new Error(body.message || `HTTP ${response.status}`)
      this.publish({ message: success, error: false })
    } catch (error) {
      if (!this.disposed) this.publish({ message: error.message, error: true })
    } finally {
      this.pending = false
      // A poll started before the operation may have captured stale state.
      if (this.refreshing) await this.refreshing
      await this.refresh()
    }
  }

  toggle() {
    const { service } = this.view.getSnapshot()
    if (service !== 'managed' && service !== 'stopped') return
    return this.post(TOGGLE_ROUTE, undefined, service === 'managed' ? 'llama.cpp 已停止。' : 'llama.cpp 已启动，未加载模型。', false)
  }

  load() {
    const { selected, models, contextChoice, mtpChoice } = this.view.getSnapshot()
    if (!models.some(item => item.model === selected && item.canLoad)) return
    if (contextChoice !== null || mtpChoice !== null) return this.saveSettings(true)
    return this.post(LOAD_ROUTE, { model: selected }, '模型已加载；对话模型仍需在聊天框中选择。')
  }

  saveSettings(load = false) {
    const { service, selected, models, contextChoice, mtpChoice } = this.view.getSnapshot()
    const item = models.find(model => model.model === selected)
    if (service !== 'managed' || !item?.canLoad || !item.settings || item.settingsError || (contextChoice === null && mtpChoice === null)) return
    const payload = { model: selected }
    if (contextChoice !== null) payload.numCtx = contextChoice
    if (mtpChoice !== null && item.supportsMtp) payload.mtp = mtpChoice
    if (load) payload.load = true
    return this.post(SETTINGS_ROUTE, payload, load
      ? '参数已保存，模型已按新参数加载。对话模型仍需在聊天框选择。'
      : '参数已保存，未预加载模型；下次使用时生效。')
  }
}

function Icon({ state }) {
  const common = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }
  if (state === 'managed') return createElement('svg', { width: 16, height: 16, viewBox: '0 0 16 16', 'aria-hidden': true }, createElement('rect', { x: 3.1, y: 3.1, width: 9.8, height: 9.8, rx: 1.4, fill: 'currentColor' }))
  if (state === 'busy') return createElement('svg', { width: 16, height: 16, viewBox: '0 0 16 16', 'aria-hidden': true }, createElement('g', null, createElement('animateTransform', { attributeName: 'transform', type: 'rotate', from: '0 8 8', to: '360 8 8', dur: '0.8s', repeatCount: 'indefinite' }), createElement('path', { d: 'M13.2 8a5.2 5.2 0 1 1-1.52-3.68', ...common }), createElement('path', { d: 'M11.68 1.9v2.9H8.78', ...common })))
  return createElement('svg', { width: 16, height: 16, viewBox: '0 0 16 16', 'aria-hidden': true }, createElement('circle', { cx: 8, cy: 8, r: 6.2, ...common }), createElement('path', { d: 'm6.6 5.55 4.05 2.45-4.05 2.45z', fill: 'currentColor', stroke: 'none' }))
}

const styles = `
.oc-overlay { --oc-bg: var(--dsw-alias-background-default, #fff); --oc-text: var(--dsw-alias-label-primary, #171717); --oc-muted: var(--dsw-alias-label-secondary, #555); --oc-border: var(--dsw-alias-border-l4, #d4d4d4); --oc-accent: var(--dsw-alias-state-success-primary, #168348); --oc-field: var(--dsw-alias-background-secondary, #f6f6f6); position:fixed;z-index:1000;inset:0;display:grid;place-items:center;background:rgba(0,0,0,.55);padding:16px;box-sizing:border-box }
body[data-ds-dark-theme] .oc-overlay, html[data-ds-theme-source="dark"] .oc-overlay { --oc-bg:var(--dsw-alias-background-default, #1e1e1e); --oc-text:var(--dsw-alias-label-primary, #f4f4f4); --oc-muted:var(--dsw-alias-label-secondary, #b8b8b8); --oc-border:var(--dsw-alias-border-l4, #555); --oc-accent:var(--dsw-alias-state-success-primary, #70d39a); --oc-field:var(--dsw-alias-background-secondary, #292929) }
@media (prefers-color-scheme: dark) { html:not([data-ds-theme-source="light"]) .oc-overlay { --oc-bg:var(--dsw-alias-background-default, #1e1e1e); --oc-text:var(--dsw-alias-label-primary, #f4f4f4); --oc-muted:var(--dsw-alias-label-secondary, #b8b8b8); --oc-border:var(--dsw-alias-border-l4, #555); --oc-accent:var(--dsw-alias-state-success-primary, #70d39a); --oc-field:var(--dsw-alias-background-secondary, #292929) } }
.oc-panel { width:min(560px, 100%);max-height:calc(100vh - 32px);overflow:auto;box-sizing:border-box;padding:20px;border-radius:12px;background:var(--oc-bg);color:var(--oc-text);box-shadow:0 16px 48px rgba(0,0,0,.32) }
.oc-panel h3 { margin:0 0 8px;font-size:1.15rem }.oc-panel p { margin:8px 0;color:var(--oc-muted) }
.oc-models { display:grid;gap:8px;margin:14px 0 }.oc-model { display:flex;align-items:flex-start;gap:8px;padding:9px;border:1px solid var(--oc-border);border-radius:8px;overflow-wrap:anywhere;cursor:pointer }.oc-model:has(input:checked) { border-color:var(--oc-accent);background:var(--oc-field) }.oc-model:has(input:disabled) { opacity:.58;cursor:not-allowed }.oc-model small { color:var(--oc-muted) }
.oc-settings { display:grid;gap:12px;padding:14px;border:1px solid var(--oc-border);border-radius:8px;background:var(--oc-field) }.oc-settings h4 { margin:0 }.oc-row { display:flex;align-items:center;justify-content:space-between;gap:12px }.oc-chip { padding:2px 8px;border:1px solid var(--oc-border);border-radius:999px;color:var(--oc-muted);font-size:.8em }.oc-chip[data-on="true"] { color:var(--oc-accent);border-color:var(--oc-accent) }
.oc-range { width:100%;accent-color:var(--oc-accent);cursor:pointer }.oc-stops { display:flex;justify-content:space-between;font-size:.75em;color:var(--oc-muted) }.oc-switch { width:20px;height:20px;accent-color:var(--oc-accent);cursor:pointer }.oc-help { font-size:.85em }.oc-actions { display:flex;justify-content:flex-end;flex-wrap:wrap;gap:8px;margin-top:16px }
.oc-panel button { padding:7px 12px;border:1px solid var(--oc-border);border-radius:7px;background:var(--oc-field);color:var(--oc-text);cursor:pointer }.oc-panel button:hover:not(:disabled) { border-color:var(--oc-accent) }.oc-panel button:disabled,.oc-panel input:disabled { opacity:.5;cursor:not-allowed }.oc-panel button:focus-visible,.oc-panel input:focus-visible,.oc-icon:focus-visible { outline:2px solid var(--oc-accent, var(--dsw-alias-state-success-primary, #168348));outline-offset:2px }
.oc-message[data-error="true"] { color:var(--dsw-alias-state-error-primary, #d33) }.oc-icon { display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;padding:0;border:1px solid var(--dsw-alias-border-l4, #888);border-radius:13px;background:transparent;color:var(--oc-status);cursor:pointer }.oc-icon:disabled { opacity:.55;cursor:wait }
@media (max-width:480px) { .oc-panel { padding:14px }.oc-actions button { flex:1 1 auto } }
`

function ModelSettings({ view, item, props }) {
  if (!item) return null
  const available = view.service === 'managed' && item.settings && !item.settingsError
  const currentIndex = CONTEXT_SIZES.indexOf(item.settings?.numCtx)
  const chosenIndex = view.contextChoice === null ? currentIndex : CONTEXT_SIZES.indexOf(view.contextChoice)
  const rangeIndex = chosenIndex < 0 ? 0 : chosenIndex
  const actual = item.settings?.numCtx ? `${Math.round(item.settings.numCtx / 1024)}K` : '未设置'
  const contextText = view.contextChoice === null ? `当前 ${actual}${currentIndex < 0 ? '；拖动滑块选择新值' : ''}` : `将设为 ${CONTEXT_LABELS[rangeIndex]}`
  const mtp = view.mtpChoice ?? item.settings?.mtp ?? 0
  return createElement('section', { className: 'oc-settings', 'aria-label': `${item.displayName} 模型设置` },
    createElement('div', { className: 'oc-row' }, createElement('h4', null, '模型设置'),
      createElement('span', { className: 'oc-chip', 'data-on': item.loaded }, item.loaded ? '已驻留' : '未驻留')),
    createElement('div', null, createElement('label', { htmlFor: 'oc-context' }, `上下文长度：${contextText}`),
      createElement('input', { id: 'oc-context', className: 'oc-range', type: 'range', min: 0, max: 4, step: 1,
        value: rangeIndex, disabled: !available || view.busy,
        'aria-valuetext': view.contextChoice === null && currentIndex < 0 ? `当前 ${actual}，拖动后选择 32K 到 512K` : CONTEXT_LABELS[rangeIndex],
        onChange: event => props.chooseContext(Number(event.target.value)),
      }), createElement('div', { className: 'oc-stops', 'aria-hidden': true }, ...CONTEXT_LABELS.map(label => createElement('span', { key: label }, label))),
      currentIndex < 0 && view.contextChoice === null && createElement('button', {
        type: 'button', disabled: !available || view.busy, onClick: () => props.chooseContext(0),
      }, '选择 32K')),
    createElement('label', { className: 'oc-row' }, createElement('span', null, 'MTP 多 Token 预测 ',
      createElement('span', { className: 'oc-chip', 'data-on': mtp === 1 }, !item.supportsMtp ? '不可用' : mtp === 1 ? '开 · 1' : '关 · 0')),
      createElement('input', { className: 'oc-switch', type: 'checkbox', role: 'switch', checked: mtp === 1,
        disabled: !available || !item.supportsMtp || view.busy,
        onChange: event => props.chooseMtp(event.target.checked), 'aria-label': 'MTP 多 Token 预测',
      })),
    createElement('p', { className: 'oc-help' }, item.settingsError ? '无法读取模型参数，请检查 llama.cpp 日志。'
      : view.service !== 'managed' ? '点「仅启动 llama.cpp」即可读取并修改参数，不会加载模型。'
        : item.loaded ? '修改后保存会卸载当前模型。「保存并加载」会按新参数直接重载。'
          : '可以先调参数，再选择仅保存，或保存并加载。'),
  )
}

function LlamaCppControlAction(props) {
  const view = props.useLlamaCppControl(state => state)
  const state = view.busy ? 'busy' : view.service
  const label = view.service === 'external' ? '本地端口被其他服务占用，插件不能停止或加载模型'
    : view.service === 'managed' ? '本地 llama.cpp 已运行，打开模型控制'
      : view.service === 'stopped' ? '本地 llama.cpp 已停止，打开模型控制' : '正在检查本地 llama.cpp'
  const color = view.service === 'external' ? '#b7791f'
    : view.service === 'managed' ? 'var(--dsw-alias-state-success-primary, #32a467)'
      : 'var(--dsw-alias-state-error-primary, #e5484d)'
  const button = createElement('button', {
    type: 'button', disabled: view.busy, onClick: event => props.open(props.owner, event.currentTarget),
    'aria-label': label, title: label, className: 'oc-icon', style: { '--oc-status': color },
  }, createElement(Icon, { state }))
  if (view.dialogOwner !== props.owner) return createElement('span', null, createElement('style', null, styles), button)
  const selectedItem = view.models.find(item => item.model === view.selected)
  const dirty = view.contextChoice !== null || view.mtpChoice !== null
  const canSave = view.service === 'managed' && selectedItem?.canLoad && selectedItem.settings && !selectedItem.settingsError && dirty
  const choices = view.models.length === 0
    ? createElement('p', null, '没有已登记的本地 llama.cpp 模型。')
    : createElement('div', { className: 'oc-models' }, ...view.models.map(item => createElement('label', {
      key: item.model, className: 'oc-model',
    }, createElement('input', {
      type: 'radio', name: 'llamacpp-model', disabled: !item.canLoad,
      checked: view.selected === item.model, onChange: () => props.choose(item.model),
    }), createElement('span', null, createElement('strong', null, item.displayName), createElement('br'), createElement('small', null,
      `${item.model} · ${item.canLoad ? '可尝试加载' : item.installed ? '当前服务不可加载' : '未安装'}${item.loaded ? ' · 已驻留' : ''}`)))))
  return createElement('span', null, createElement('style', null, styles), button, createElement('div', {
    role: 'dialog', 'aria-modal': true, 'aria-labelledby': 'oc-dialog-title', className: 'oc-overlay',
    onKeyDown: event => {
      if (event.key === 'Escape') { props.close(); return }
      if (event.key !== 'Tab') return
      const focusable = [...event.currentTarget.querySelectorAll('button:not(:disabled),input:not(:disabled)')]
      if (!focusable.length) return
      if (event.shiftKey && event.target === focusable[0]) { event.preventDefault(); focusable.at(-1).focus() }
      else if (!event.shiftKey && event.target === focusable.at(-1)) { event.preventDefault(); focusable[0].focus() }
    },
  }, createElement('div', { className: 'oc-panel' },
  createElement('h3', { id: 'oc-dialog-title' }, '本地 llama.cpp 模型'),
  createElement('p', null, view.service === 'external'
    ? '检测到其他服务占用本地 llama.cpp 端口。请先在原启动方式中停止它。'
    : '选中模型不会加载。需要改参数时，先设置，再决定是否预加载。'),
  choices,
  createElement(ModelSettings, { view, item: selectedItem, props }),
  view.message && createElement('p', { role: view.error ? 'alert' : 'status', className: 'oc-message', 'data-error': view.error }, view.message),
  createElement('div', { className: 'oc-actions' },
    ['stopped', 'managed'].includes(view.service) && createElement('button', { type: 'button', disabled: view.busy || dirty, onClick: props.toggle },
      view.service === 'stopped' ? '仅启动 llama.cpp' : '停止 llama.cpp'),
    view.service === 'managed' && createElement('button', { type: 'button', disabled: view.busy || !canSave, onClick: props.saveSettings }, '仅保存参数'),
    createElement('button', { type: 'button', disabled: view.busy, onClick: props.close, autoFocus: true }, '关闭'),
    createElement('button', { type: 'button', disabled: view.busy || !selectedItem?.canLoad || (dirty && !canSave), onClick: props.load },
      view.busy ? '处理中…' : dirty ? '保存并加载' : view.service === 'stopped' ? '启动并加载' : '加载模型')))))
}

function NewSessionLlamaCppControlAction(props) {
  return createElement('span', {
    'data-llamacpp-control-new-session': '',
    style: { position: 'absolute', top: '16px', right: '72px', zIndex: 2 },
  },
  createElement('style', null,
    'header:has(nav[aria-label]) [data-llamacpp-control-new-session] { display: none; }'),
  createElement(LlamaCppControlAction, props))
}

export const inject = ['slots']
export function apply(ctx) {
  const controller = new LlamaCppControlController()
  ctx.effect(() => { controller.start(); return () => controller.stop() }, 'llamacpp-control: shared browser controller')
  const face = owner => () => ({
    owner, hooks: { ollamaControl: controller.view },
    open: (value, trigger) => controller.open(value, trigger), close: () => controller.close(),
    choose: model => controller.choose(model), chooseContext: index => controller.chooseContext(index),
    chooseMtp: enabled => controller.chooseMtp(enabled), saveSettings: () => controller.saveSettings(),
    toggle: () => controller.toggle(), load: () => controller.load(),
  })
  ctx.slots.inject('conversation.header.leading', () => ctx.slots.register({
    name: 'conversation.header.leading', inject: face('root'),
  }, NewSessionLlamaCppControlAction))
  ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
    name: 'conversation.session.header.utilities', id: 'llamacpp-control', order: -20,
    inject: face('session'),
  }, LlamaCppControlAction))
}
