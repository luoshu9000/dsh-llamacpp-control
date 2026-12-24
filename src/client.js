import { createElement } from 'react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'

const MODELS_ROUTE = '/llamacpp-control/models'
const TOGGLE_ROUTE = '/llamacpp-control/toggle'
const LOAD_ROUTE = '/llamacpp-control/load'
const SETTINGS_ROUTE = '/llamacpp-control/settings'
import { CTX as CONTEXT_SIZES, BATCH_SIZES, validDraft, draftActive } from '../lib/model-options.js'
const CONTEXT_LABELS = ['32K', '64K', '128K', '256K', '512K']

const sameModels = (left, right) => JSON.stringify(left) === JSON.stringify(right)

class LlamaCppControlController {
  constructor() {
    this.view = createSnapshotStore({
      service: 'unknown', busy: false, models: [], selected: '',
      dialogOwner: null, message: '', error: false, connectionError: false, draft: {}, saveDefault: false, activeModel: '', draftRevision: null,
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
    void this.refresh(false)
    this.timer = setInterval(() => { void this.refresh(Boolean(this.view.getSnapshot().dialogOwner)) }, 2500)
  }

  stop() {
    this.disposed = true
    clearInterval(this.timer)
    this.abort.abort()
  }

  refresh(full = true) {
    if (this.refreshing) return full && !this.fullRefresh ? this.refreshing.then(() => this.refresh(true)) : this.refreshing
    this.fullRefresh = full
    this.refreshing = (async () => {
      try {
        const response = await fetch(full ? MODELS_ROUTE : '/llamacpp-control/status', { cache: 'no-store', signal: this.abort.signal })
        if (!response.ok) throw new Error('无法读取本地 llama.cpp 状态。')
        const body = await response.json()
        if (!full) {
          this.publish({ service: body.service?.state ?? 'unknown', connectionError: false, busy: this.pending || body.service?.busy === true })
          return
        }
        const models = Array.isArray(body.models) ? body.models : []
        const service = body.service?.state ?? 'unknown'
        const current = this.view.getSnapshot()
        const activeModel = models.find(item => ['loaded','loading','sleeping'].includes(item.state) || item.loaded)?.model ?? ''
        const dirty = Object.keys(current.draft).length > 0
        const selected = !dirty && activeModel && activeModel !== current.activeModel ? activeModel
          : models.some(item => item.model === current.selected && item.canLoad) ? current.selected
          : activeModel || (models.find(item => item.canLoad)?.model ?? '')
        this.publish({ service, models, selected, activeModel, connectionError: false, busy: this.pending || body.service?.busy === true,
          ...(selected === current.selected ? {} : { draft: {}, saveDefault: false, draftRevision: null }) })
      } catch (error) {
        if (!this.disposed) this.publish({ service: 'unknown', activeModel: '', models: this.view.getSnapshot().models.map(m => ({...m,state:'unknown',loaded:null,activeSettings:null,canLoad:false,settingsError:true})), busy: this.pending, connectionError: true })
      }
    })().finally(() => { this.refreshing = null })
    return this.refreshing
  }

  open(owner, trigger) {
    this.trigger = trigger
    this.publish({ dialogOwner: owner, message: '', error: false })
    return this.refresh()
  }

  close() {
    this.publish({ dialogOwner: null })
    this.trigger?.focus()
    this.trigger = null
  }
  choose(model) { this.publish({ selected: model, draft: {}, saveDefault: false, draftRevision: null }) }
  setOption(key, value) {
    const view = this.view.getSnapshot()
    const item = view.models.find(item => item.model === view.selected)
    const saved = item?.settings
    if (!saved || view.busy) return
    const draft = { ...view.draft }
    if (value === saved[key]) delete draft[key]
    else draft[key] = value
    this.publish({ draft, draftRevision: Object.keys(draft).length ? (view.draftRevision ?? item.settingsRevision ?? null) : null })
  }
  setSaveDefault(value) { this.publish({ saveDefault: value }) }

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
        this.publish({ draft: {}, saveDefault: false, draftRevision: null })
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
    return this.post(TOGGLE_ROUTE, { target: service === 'managed' ? 'stopped' : 'managed' }, service === 'managed' ? 'llama.cpp 已停止。' : 'llama.cpp 已启动，未加载模型。', false)
  }

  load() {
    const { selected, models, draft } = this.view.getSnapshot()
    if (!models.some(item => item.model === selected && item.canLoad)) return
    if (Object.keys(draft).length) return this.saveSettings(true)
    return this.post(LOAD_ROUTE, { model: selected }, '模型已按默认参数加载；对话模型仍需在聊天框中选择。')
  }

  saveSettings(load = false) {
    const { selected, models, draft, saveDefault, draftRevision } = this.view.getSnapshot()
    const item = models.find(model => model.model === selected)
    if (!item?.canLoad || !item.settings || item.settingsError || !Object.keys(draft).length ||
        !validDraft(item, draft) || (!saveDefault && !load) || (draftRevision && draftRevision !== item.settingsRevision)) return
    return this.post(SETTINGS_ROUTE, { model: selected, ...draft, saveDefault, load, ...(draftRevision ? { expectedRevision: draftRevision } : {}) },
      load ? (saveDefault ? '已加载，并保存为此模型的默认参数。' : '已使用临时参数加载，模型默认参数不变。')
        : '已保存为此模型的默认参数；下次加载时生效。')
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
.oc-settings { display:grid;gap:12px;padding:14px;border:1px solid var(--oc-border);border-radius:8px;background:var(--oc-field) }.oc-settings h4 { margin:0 }.oc-settings summary { cursor:pointer;font-weight:600 }.oc-settings[open] summary { margin-bottom:12px }
.oc-setting-group { min-width:0;margin:0 0 12px;padding:10px 12px;display:grid;gap:10px;border:1px solid var(--oc-border);border-radius:8px }.oc-setting-group legend { padding:0 5px;font-size:.9em;font-weight:600 }
.oc-panel select,.oc-panel input[type=number] { min-height:30px;max-width:100%;padding:3px 6px;border:1px solid var(--oc-border);border-radius:6px;background:var(--oc-bg);color:var(--oc-text) }.oc-panel input[type=number] { width:90px }.oc-panel select:focus-visible,.oc-panel summary:focus-visible { outline:2px solid var(--oc-accent);outline-offset:2px }.oc-subsettings { margin-top:4px }.oc-subsettings summary { font-weight:400 }.oc-subsettings[open] summary { margin-bottom:6px }.oc-row { display:flex;align-items:center;justify-content:space-between;gap:12px }.oc-chip { padding:2px 8px;border:1px solid var(--oc-border);border-radius:999px;color:var(--oc-muted);font-size:.8em }.oc-chip[data-on="true"] { color:var(--oc-accent);border-color:var(--oc-accent) }
.oc-range { width:100%;accent-color:var(--oc-accent);cursor:pointer }.oc-stops { display:flex;justify-content:space-between;font-size:.75em;color:var(--oc-muted) }.oc-switch { width:20px;height:20px;accent-color:var(--oc-accent);cursor:pointer }.oc-help { font-size:.85em }.oc-actions { display:flex;justify-content:flex-end;flex-wrap:wrap;gap:8px;margin-top:16px }
.oc-panel button { padding:7px 12px;border:1px solid var(--oc-border);border-radius:7px;background:var(--oc-field);color:var(--oc-text);cursor:pointer }.oc-panel button:hover:not(:disabled) { border-color:var(--oc-accent) }.oc-panel button:disabled,.oc-panel input:disabled { opacity:.5;cursor:not-allowed }.oc-panel button:focus-visible,.oc-panel input:focus-visible,.oc-icon:focus-visible { outline:2px solid var(--oc-accent, var(--dsw-alias-state-success-primary, #168348));outline-offset:2px }
.oc-message[data-error="true"] { color:var(--dsw-alias-state-error-primary, #d33) }.oc-icon { display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;padding:0;border:1px solid var(--dsw-alias-border-l4, #888);border-radius:13px;background:transparent;color:var(--oc-status);cursor:pointer }.oc-icon:disabled { opacity:.55;cursor:wait }
@media (max-width:480px) { .oc-panel { padding:14px }.oc-actions button { flex:1 1 auto } }
`

function ModelSettings({ view, item, props }) {
  if (!item?.settings) return null
  const opts = { draftKvType:'f16', draftMode:'mtp', dflashDepth:3, ...item.settings, ...view.draft }
  const externalDraft = opts.draftMode === 'dflash2'
  const draftLabel = externalDraft ? 'DFlash2' : 'MTP'
  const actual = opts.numCtx / 1024 + 'K'
  const contextIndex = CONTEXT_SIZES.indexOf(opts.numCtx)
  const disabled = !item.canLoad || item.settingsError || view.busy
  const switcher = (text, checked, action) => createElement('label', { className: 'oc-row' },
    createElement('span', null, text), createElement('input', { className: 'oc-switch', type: 'checkbox',
      role: 'switch', checked, disabled, 'aria-label': text, onChange: event => action(event.target.checked) }))
  const numeric = (label, key, min, max, step = 1) => createElement('label', { className: 'oc-row' },
    createElement('span', null, label), createElement('input', { type: 'number', min, max, step, disabled,
      value: opts[key] ?? '', onChange: event => props.setOption(key, event.target.value === '' ? null : Number(event.target.value)) }))
  const select = (label, key, choices) => createElement('label', { className: 'oc-row' },
    createElement('span', null, label), createElement('select', { value: opts[key] ?? (typeof choices[0]?.[0] === 'number' ? 0 : ''), disabled,
      onChange: event => props.setOption(key, typeof choices[0]?.[0] === 'number' ? Number(event.target.value) : event.target.value) },
    ...choices.map(([value, text]) => createElement('option', { key: value, value }, text))))
  const group = (title, ...children) => createElement('fieldset', { className: 'oc-setting-group' },
    createElement('legend', null, title), ...children)
  const placement = [['auto', '自动'], ['layers', '整层放置'], ...(item.supportsExperts ? [['experts', '按专家放置']] : [])]
  const hotOn = opts.hotCacheMiB === null || opts.hotCacheMiB > 0
  const fitted = opts.cacheFit === true && item.supportsCacheFit
  return createElement('details', { className: 'oc-settings', key: item.model },
    createElement('summary', null, '高级选项 ', item.temporary && createElement('span', { className: 'oc-chip' }, '当前为临时参数')),
    group('上下文与缓存',
      createElement('div', null, createElement('label', { htmlFor: 'oc-context' }, '上下文长度：' + actual),
        createElement('input', { id: 'oc-context', className: 'oc-range', type: 'range', min: 0, max: 4, step: 1,
          value: Math.max(0, contextIndex), disabled, 'aria-valuetext': actual,
          onChange: event => props.setOption('numCtx', CONTEXT_SIZES[Number(event.target.value)]) }),
        createElement('div', { className: 'oc-stops', 'aria-hidden': true }, ...CONTEXT_LABELS.map(label => createElement('span', { key: label }, label))),
        contextIndex < 0 && createElement('button', { type: 'button', disabled, onClick: () => props.setOption('numCtx', 32768) }, '设为 32K')),
      select('KV 缓存精度', 'kvType', (item.kvTypes ?? ['q5_1']).map(type => [type, type])),
      createElement('small', { className: 'oc-help' }, '这里只调整上下文缓存，不改变模型文件的量化精度。')),
    group('批处理',
      ...[['逻辑批次（b）','batchSize'],['物理微批次（ub）','ubatchSize'], ...(draftActive(opts) ? [[draftLabel+' 微批次','draftUbatch']] : [])].map(([label,key]) =>
        select(label, key, BATCH_SIZES.map(size => [size, size === 0 ? '运行时默认 / 自动' : String(size)]))),
      createElement('small', { className: 'oc-help' }, '批次影响输入处理速度与显存；较大不一定更快。')),
    (item.supportsMtp || item.supportsVision || item.dflashConfigured) && group('生成与视觉',
      (item.supportsDflash2 || externalDraft) && select('预测方式','draftMode',[['mtp','内置 MTP'],['dflash2','DFlash2（外部草稿）']]),
      externalDraft && !item.supportsDflash2 && createElement('small',{className:'oc-help'},'DFlash2 草稿或运行时不可用，请切回 MTP。'),
      !externalDraft && item.supportsMtp && switcher('MTP 多 Token 预测',opts.mtp!==0,on=>props.setOption('mtp',on?1:0)),
      externalDraft && numeric('DFlash2 每轮草拟 Token 数','dflashDepth',1,7),
      !externalDraft && item.supportsMtp && opts.mtp!==0 && numeric('每轮草拟 Token 数','mtp',1,8),
      draftActive(opts) && select(draftLabel+' 草稿 KV 精度','draftKvType',['f16','q8_0','q5_1','q4_0'].map(type=>[type,type])),
      draftActive(opts) && createElement('small',{className:'oc-help'},'仅改变草稿缓存，不改变主模型 KV 精度。'),
      item.supportsVision && select('视觉投影位置', 'visionDevice', [['cpu', 'CPU（省显存）'], ['gpu', 'GPU（读图更快）']])),
    group('CPU / GPU 放置',
      select('放置方式', 'placement', placement),
      opts.placement === 'layers' && numeric('放到 GPU 的整层数', 'gpuLayers', 0, 999),
      opts.placement === 'experts' && (item.supportsCacheFit || opts.cacheFit) && switcher('自动适配专家缓存', opts.cacheFit === true, on => {
        props.setOption('cacheFit', on)
        if (on) props.setOption('loadMode', 'auto')
      }),
      opts.placement === 'experts' && opts.cacheFit && !item.supportsCacheFit && createElement('small', {className:'oc-help'}, '当前运行时不支持自动适配，请关闭此选项后保存。'),
      opts.placement === 'experts' && select('权重加载方式', 'loadMode', [['mmap','mmap（兼容）'],['auto','自动'],['none','固定内存（高内存占用）'],['dio','Direct I/O']]),
      fitted && createElement('small', {className:'oc-help'}, '由 llama.cpp 根据可用内存与显存决定缓存大小和微批次，保留 512 MiB 显存余量。实际分配见运行日志。'),
      opts.placement === 'experts' && !fitted && item.expertLayers > 0 &&
        numeric('固定放 GPU 的专家层数', 'expertGpuLayers', 0, item.expertLayers),
      opts.placement === 'experts' && !fitted && switcher('热专家缓存', hotOn,
        on => props.setOption('hotCacheMiB', on ? (item.settings.hotCacheMiB || 768) : 0)),
      opts.placement === 'experts' && !fitted && hotOn && numeric('热专家缓存容量（MiB）', 'hotCacheMiB', 0, 65536),
      opts.placement === 'experts' && (hotOn || fitted) && createElement('details', { className: 'oc-subsettings' },
        createElement('summary', null, '缓存细节'), numeric('缓存满后，未命中交给 CPU（%）', 'hotCpuPercent', 0, 100)),
      opts.placement === 'experts' && !fitted && opts.expertGpuLayers > 0 && hotOn &&
        createElement('small', { className: 'oc-help' }, '两种放置可以叠加，也会叠加占用显存。')),
    createElement('label', { className: 'oc-row' },
      createElement('span', null, '保存为此模型的默认设置'),
      createElement('input', { type: 'checkbox', checked: view.saveDefault, disabled,
        onChange: event => props.setSaveDefault(event.target.checked) })),
    createElement('p', { className: 'oc-help' }, '不勾选时只应用到本次加载。调整不会立即影响正在运行的模型。'),
    !validDraft(item, view.draft) && createElement('p', { role: 'alert', className: 'oc-help' }, '请填写范围内的整数。'))
}

const stateLabel = item => ({loaded:'已驻留',loading:'加载中',sleeping:'已休眠',unloaded:'未加载',missing:'未安装',unknown:'状态未知',unregistered:'尚未登记'}[item.state] ?? (item.loaded?'已驻留':'未加载'))
function describeActive(o) {
  if(!o)return ''
  const place=o.placement==='experts'?(o.cacheFit?'专家缓存自动适配 / 加载 '+o.loadMode+'（实际分配见日志）':'专家放置 / GPU 专家 '+o.expertGpuLayers+' 层 / 热缓存 '+o.hotCacheMiB+' MiB / '+(o.loadMode??'mmap')):o.placement==='layers'?'整层放置 '+o.gpuLayers+' 层':'自动放置'
  const speculation = o.draftMode==='dflash2'?'DFlash2 '+o.dflashDepth:'MTP '+o.mtp
  return (o.numCtx/1024)+'K · KV '+o.kvType+' · '+speculation+(draftActive(o)?' / 草稿KV '+(o.draftKvType??'f16'):'')+' · 视觉 '+o.visionDevice.toUpperCase()+' · '+place+' · b/ub '+(o.batchSize||'自动')+'/'+(o.ubatchSize||'自动')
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
    type: 'button', onClick: event => props.open(props.owner, event.currentTarget),
    'aria-label': label, title: label, className: 'oc-icon', style: { '--oc-status': color },
  }, createElement(Icon, { state }))
  if (view.dialogOwner !== props.owner) return createElement('span', null, createElement('style', null, styles), button)
  const selectedItem = view.models.find(item => item.model === view.selected)
  const dirty = Object.keys(view.draft).length > 0
  const valid = selectedItem?.settings && validDraft(selectedItem, view.draft)
  const conflict = dirty && view.draftRevision && view.draftRevision !== selectedItem?.settingsRevision
  const canSave = selectedItem?.canLoad && valid && view.saveDefault && dirty && !conflict
  const choices = view.models.length === 0
    ? createElement('p', null, '没有已登记的本地 llama.cpp 模型。')
    : createElement('div', { className: 'oc-models' }, ...view.models.map(item => createElement('label', {
      key: item.model, className: 'oc-model',
    }, createElement('input', {
      type: 'radio', name: 'llamacpp-model', disabled: !item.canLoad || view.busy,
      checked: view.selected === item.model, onChange: () => props.choose(item.model),
    }), createElement('span', null, createElement('strong', null, item.displayName), createElement('br'), createElement('small', null,
      `${item.model} · ${stateLabel(item)}`)))))
  return createElement('span', null, createElement('style', null, styles), button, createElement('div', {
    role: 'dialog', 'aria-modal': true, 'aria-labelledby': 'oc-dialog-title', className: 'oc-overlay',
    onKeyDown: event => {
      if (event.key === 'Escape') { props.close(); return }
      if (event.key !== 'Tab') return
      const focusable = [...event.currentTarget.querySelectorAll('button:not(:disabled),input:not(:disabled),select:not(:disabled),summary')].filter(el => el.getClientRects().length)
      if (!focusable.length) return
      if (event.shiftKey && event.target === focusable[0]) { event.preventDefault(); focusable.at(-1).focus() }
      else if (!event.shiftKey && event.target === focusable.at(-1)) { event.preventDefault(); focusable[0].focus() }
    },
  }, createElement('div', { className: 'oc-panel' },
  createElement('h3', { id: 'oc-dialog-title' }, '本地 llama.cpp 模型'),
  createElement('p', {className:'oc-help'}, '共享 WSL 后端 · Windows / WSL 状态同步 · '+ (view.busy?'正在处理':view.service==='managed'?'服务运行中':view.service==='stopped'?'服务已停止':view.service==='external'?'端口占用':'连接状态未知')),
  createElement('p', null, view.service === 'external'
    ? '检测到其他服务占用本地 llama.cpp 端口。请先在原启动方式中停止它。'
    : '选中模型不会加载。需要改参数时，先设置，再决定是否预加载。'),
  choices,
  selectedItem?.activeSettings && createElement('p',{className:'oc-help'},'实际活动参数：'+describeActive(selectedItem.activeSettings)),
  conflict && createElement('div',{role:'alert',className:'oc-message','data-error':true},'另一端已修改默认设置。请重新读取后编辑。',createElement('button',{type:'button',onClick:()=>props.choose(view.selected)},'重新读取')),
  createElement(ModelSettings, { view, item: selectedItem, props }),
  view.connectionError && createElement('p', { role: 'alert', className: 'oc-message', 'data-error': true }, 'WSL 共享控制服务暂时不可达，状态未知；正在自动重连。'),
  view.message && createElement('p', { role: view.error ? 'alert' : 'status', className: 'oc-message', 'data-error': view.error }, view.message),
  createElement('div', { className: 'oc-actions' },
    ['stopped', 'managed'].includes(view.service) && createElement('button', { type: 'button', disabled: view.busy, onClick: props.toggle },
      view.service === 'stopped' ? '仅启动 llama.cpp' : '停止 llama.cpp'),
    view.saveDefault && createElement('button', { type: 'button', disabled: view.busy || !canSave, onClick: props.saveSettings }, '仅保存默认参数'),
    createElement('button', { type: 'button', onClick: props.close, autoFocus: true }, '关闭'),
    createElement('button', { type: 'button', disabled: view.busy || !selectedItem?.canLoad || conflict || (dirty && !valid), onClick: props.load },
      view.busy ? '处理中…' : dirty ? (selectedItem?.loaded ? '应用并重新加载' : '应用并加载') : view.service === 'stopped' ? '启动并加载' : '加载模型')))))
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
    owner, hooks: { llamaCppControl: controller.view },
    open: (value, trigger) => controller.open(value, trigger), close: () => controller.close(),
    choose: model => controller.choose(model), setOption: (key, value) => controller.setOption(key, value),
    setSaveDefault: value => controller.setSaveDefault(value), saveSettings: () => controller.saveSettings(),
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
