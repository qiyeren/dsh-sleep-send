/**
 * dsh-sleep-send 附件行为回归测试
 *
 * 做法：用最小沙箱加载真实的 client.js（不 mock 它的逻辑），只桩掉
 * React 钩子、localStorage、IndexedDB、document 与 DSH 的 slots/timer/conversation 服务，
 * 然后直接调用插件注册的 SchedButton / SchedPopover，断言：
 *   1. 设定定时任务时，文字与附件一起被记下，且附件从草稿里被摘走（不丢弃对象）；
 *   2. 到点发送时，先挂回附件再提交（顺序 addAttachments → setDraft → submit）；
 *   3. 草稿被改动时取消，绝不覆盖用户输入；
 *   4. 纯附件消息可以设定；
 *   5. 刷新后浏览器附件对象消失，用 IndexedDB 字节重建后照常发送；
 *   6. 没有字节可重建时置为「待处理」，绝不静默发纯文字。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(here, '..', 'client.js'), 'utf8')
const LS_KEY = 'dsh.sched-send.v1'

/** React 钩子桩：渲染时收集 effect，渲染后立刻执行。 */
const reactState = { effects: [] }
const React = {
  useState(initial) { return [typeof initial === 'function' ? initial() : initial, () => {}] },
  useEffect(fn) { reactState.effects.push(fn) },
  useLayoutEffect() {}, // No DOM mount here; the browser fixture tests native dialog layout.
  useRef(initial) { return { current: initial } },
  createElement(type, props, ...children) {
    const kids = children.length === 0 ? undefined : children.length === 1 ? children[0] : children
    return { type, props: props || {}, children: kids }
  },
}

function render(Component, props) {
  reactState.effects = []
  const tree = Component(props)
  const pending = reactState.effects
  reactState.effects = []
  for (const fn of pending) fn()
  return tree
}

function walk(node, visit) {
  if (node === null || typeof node !== 'object') return
  if (Array.isArray(node)) { for (const n of node) walk(n, visit); return }
  visit(node)
  walk(node.children ?? node.props?.children, visit)
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return textOf(node.children ?? node.props?.children)
}

function findButton(tree, match) {
  let hit = null
  const test = typeof match === 'function' ? match : (label) => label === match
  walk(tree, (n) => {
    if (hit) return
    if (n.type === 'button' && test(textOf(n), n.props)) hit = n
  })
  return hit
}

/** IndexedDB 桩：内存 Map + 微任务里完成事务。 */
function makeIdb() {
  const data = new Map()
  const open = () => {
    const req = { result: null, onsuccess: null, onerror: null, onupgradeneeded: null }
    const db = {
      objectStoreNames: { contains: () => true },
      close() {},
      createObjectStore() { return {} },
      transaction() {
        const ops = []
        const tx = { oncomplete: null, onerror: null, onabort: null, objectStore: () => store }
        const store = {
          put(value, key) { const r = {}; ops.push(() => { data.set(key, value); r.onsuccess?.() }); return r },
          get(key) { const r = {}; ops.push(() => { r.result = data.get(key); r.onsuccess?.() }); return r },
          delete(key) { const r = {}; ops.push(() => { data.delete(key); r.onsuccess?.() }); return r },
          getAllKeys() { const r = {}; ops.push(() => { r.result = [...data.keys()]; r.onsuccess?.() }); return r },
        }
        queueMicrotask(() => { for (const op of ops) op(); tx.oncomplete?.() })
        return tx
      },
    }
    queueMicrotask(() => { req.result = db; req.onsuccess?.() })
    return req
  }
  return { data, open }
}

function makeLocalStorage(seed) {
  const map = new Map(seed ? [[LS_KEY, JSON.stringify(seed)]] : [])
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)) },
    removeItem: (k) => { map.delete(k) },
    read: () => JSON.parse(map.get(LS_KEY) || 'null'),
  }
}

/** 浏览器附件注册表 + conversation 控制器桩。 */
function makeConversation() {
  const registry = new Map()
  const uploads = {}
  let seq = 0
  return {
    registry,
    uploads,
    fileUploads: { getSnapshot: () => uploads },
    resolveDraftAttachments: (ids) => ids.map((id) => registry.get(id)).filter(Boolean),
    createDrafts: (_sid, files) => files.map((file) => {
      seq += 1
      const id = 'rebuilt-' + seq
      const kind = String(file.type || '').startsWith('image/') ? 'image' : 'file'
      const attachment = { kind, id, file }
      registry.set(id, attachment)
      if (kind !== 'image') uploads[id] = { status: 'ready', receiptId: 'r-' + id }
      return attachment
    }),
  }
}

/** 输入框动作桩：记录调用顺序，并像真实 machine 一样在 submit 后清空。 */
function makeActions(input) {
  const log = []
  return {
    log,
    setDraft: (text) => { log.push(['setDraft', text]); input.draft = text },
    // 提交时把当时的附件快照记下来，便于断言「发送瞬间附件确实挂在草稿上」
    submit: () => { log.push(['submit', [...input.attachmentIds]]); input.draft = ''; input.attachmentIds = [] },
    addAttachments: (ids) => {
      log.push(['addAttachments', [...ids]])
      input.attachmentIds = [...input.attachmentIds, ...ids]
      return true
    },
    removeAttachment: (id) => {
      log.push(['removeAttachment', id])
      input.attachmentIds = input.attachmentIds.filter((x) => x !== id)
      return true
    },
    pruneAttachments: () => {},
  }
}

function loadPlugin({ localStorage, indexedDB, conversation, DateImpl = Date }) {
  const timers = {
    intervals: [],
    timeouts: [],
    interval(cb) { this.intervals.push(cb); return () => {} },
    timeout(cb) { this.timeouts.push(cb); return () => {} },
  }
  const registered = {}
  const sandbox = {
    console,
    File,
    Blob,
    Promise,
    Date: DateImpl,
    Math,
    JSON,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Error,
    isNaN,
    parseInt,
    parseFloat,
    localStorage,
    indexedDB,
    document: { createElement: () => ({}), head: { appendChild: () => {} } },
    window: { __ModuleLoader__: { load: (rec) => { sandbox.__factory = rec.factory } }, setTimeout: setTimeout, clearTimeout: clearTimeout, setInterval: setInterval, clearInterval: clearInterval },
  }
  sandbox.setTimeout = setTimeout
  sandbox.clearTimeout = clearTimeout
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  const module = sandbox.__factory((name) => {
    if (name !== 'react') throw new Error('unexpected require: ' + name)
    return React
  })
  const ctx = {
    get(name) {
      if (name === 'slots') {
        return {
          inject(_slot, factory) { factory() },
          register(meta, Component) { registered[meta.name] = { meta, Component } },
        }
      }
      if (name === 'timer') return timers
      if (name === 'conversation') return conversation
      return undefined
    },
  }
  module.apply(ctx)
  return {
    timers,
    registered,
    Button: registered['conversation.input.right'].Component,
    Popover: registered['conversation.input.overlay'].Component,
  }
}

const flush = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms))
const target = (offsetMs) => Date.now() + offsetMs

function attachmentFile(name = '报告.pdf') {
  return new File(['hello attachment'], name, { type: 'application/pdf' })
}

test('打开定时面板按当前本地时间重算 +10 分钟，跨午夜且只在重新打开时重置', () => {
  let now = new Date(2026, 11, 31, 23, 20, 46, 782).getTime()
  class FixedDate extends Date {
    constructor(...args) { super(...(args.length ? args : [now])) }
    static now() { return now }
  }
  const original = { id: 'existing', text: '已设定任务', target: new Date(2027, 0, 3, 12).getTime(), mode: 'custom', attachments: [], held: '', attempts: 0 }
  const localStorage = makeLocalStorage({
    mode: 'auto', custom: { date: '2027-02-01', time: '12:30' }, schedules: { 'sess-1': [original] },
  })
  const plugin = loadPlugin({ localStorage, indexedDB: makeIdb(), conversation: makeConversation(), DateImpl: FixedDate })
  const input = { draft: '新草稿', attachmentIds: [], phase: 'plain' }
  const actions = makeActions(input)
  const props = { sessionId: 'sess-1', useInput: (sel) => sel(input), inputActions: actions }
  const panel = () => render(plugin.Popover, props)
  const open = () => findButton(render(plugin.Button, props), (_label, button) => button['aria-haspopup'] === 'dialog').props.onClick()
  const press = (label) => findButton(panel(), label).props.onClick()
  const timeFields = () => {
    const fields = {}
    walk(panel(), (node) => { if (node.type === 'input') fields[node.props.type] = node.props })
    return fields
  }
  const visibleTime = () => {
    const { date, time } = timeFields()
    return [date.value, time.value]
  }

  open()
  assert.equal(findButton(panel(), '智能时段').props['aria-pressed'], true, '打开不改变默认智能模式')
  press('自定义时间')
  assert.deepEqual(visibleTime(), ['2026-12-31', '23:30'], '覆盖上次选的未来日期和时间')
  timeFields().date.onChange({ target: { value: '2027-01-08' } })
  timeFields().time.onChange({ target: { value: '13:45' } })
  press('智能时段')
  press('自定义时间')
  assert.deepEqual(visibleTime(), ['2027-01-08', '13:45'], '同一次打开保留手选值')

  press('✕')
  assert.equal(panel(), null)
  now = new Date(2026, 11, 31, 23, 56, 47, 876).getTime()
  open()
  assert.equal(findButton(panel(), '自定义时间').props['aria-pressed'], true, '也保留已选的自定义模式')
  assert.deepEqual(visibleTime(), ['2027-01-01', '00:06'], '重开重新计算，跨年且与快捷项同一分钟精度')
  press('10分钟后')
  assert.deepEqual(visibleTime(), ['2027-01-01', '00:06'])
  assert.deepEqual(localStorage.read().schedules['sess-1'], [original], '原任务不变')
  assert.equal(input.draft, '新草稿')
  assert.deepEqual(actions.log, [], '打开、关闭和编辑定时选项不提交也不修改草稿')
})

test('设定任务时记下附件、摘走草稿里的附件，并把字节存进 IndexedDB', async () => {
  const localStorage = makeLocalStorage(null)
  const idb = makeIdb()
  const conversation = makeConversation()
  const file = attachmentFile()
  conversation.registry.set('a1', { kind: 'file', id: 'a1', file })

  const plugin = loadPlugin({ localStorage, indexedDB: idb, conversation })
  const input = { draft: '晚安', attachmentIds: ['a1'], phase: 'plain' }
  const actions = makeActions(input)
  const props = { sessionId: 'sess-1', useInput: (sel) => sel(input), inputActions: actions }

  const pill = render(plugin.Button, props)
  const mainButton = findButton(pill, '定时')
  assert.equal(mainButton.props.disabled, false, '有文字或附件时按钮可用')
  mainButton.props.onClick()

  const popover = render(plugin.Popover, props)
  const confirm = findButton(popover, (label) => label.startsWith('加入 · 📎1'))
  assert.ok(confirm, '预览里显示 1 个附件')
  confirm.props.onClick()
  await flush()

  assert.deepEqual(actions.log.map((x) => x[0]), ['removeAttachment', 'setDraft'])
  assert.equal(input.attachmentIds.length, 0, '附件已从草稿摘走')
  assert.equal(input.draft, '', '文字已清空')

  const saved = localStorage.read()
  const tasks = saved.schedules['sess-1']
  assert.equal(tasks.length, 1)
  assert.equal(tasks[0].text, '晚安')
  assert.equal(tasks[0].attachments.length, 1)
  assert.equal(tasks[0].attachments[0].name, '报告.pdf')
  assert.equal(tasks[0].held, '')

  assert.equal(idb.data.size, 1, '字节按任务 id 存了一份')
  const entry = [...idb.data.values()][0]
  assert.equal(entry.entries[0].name, '报告.pdf')
})

test('到点发送：先挂回附件，再写草稿，最后提交', async () => {
  const file = attachmentFile()
  const localStorage = makeLocalStorage({
    mode: 'auto',
    custom: { time: '12:30', date: '' },
    schedules: {
      'sess-1': [{
        id: 't1',
        text: '晚安',
        target: Date.now() - 1000,
        mode: 'auto',
        attachments: [{ id: 'a1', kind: 'file', name: '报告.pdf', size: file.size }],
        held: '',
      }],
    },
  })
  const conversation = makeConversation()
  conversation.registry.set('a1', { kind: 'file', id: 'a1', file })
  conversation.uploads.a1 = { status: 'ready', receiptId: 'r-a1' }
  const plugin = loadPlugin({ localStorage, indexedDB: makeIdb(), conversation })

  const input = { draft: '', attachmentIds: [], phase: 'plain' }
  const actions = makeActions(input)
  render(plugin.Button, { sessionId: 'sess-1', useInput: (sel) => sel(input), inputActions: actions })
  await flush(200)

  const order = actions.log.map((x) => x[0])
  assert.deepEqual(order, ['addAttachments', 'setDraft', 'submit'], '附件必须在提交前挂回')
  assert.deepEqual(actions.log[0][1], ['a1'])
  assert.deepEqual(actions.log[2][1], ['a1'], '发送瞬间附件挂在草稿上')
  assert.equal(localStorage.read().schedules['sess-1'], undefined, '发送后任务被移除')
})

test('草稿被改动时取消发送，绝不覆盖用户输入', async () => {
  const localStorage = makeLocalStorage({
    mode: 'auto',
    custom: { time: '12:30', date: '' },
    schedules: {
      'sess-1': [{ id: 't1', text: '晚安', target: Date.now() - 1000, mode: 'auto', attachments: [], held: '' }],
    },
  })
  const plugin = loadPlugin({ localStorage, indexedDB: makeIdb(), conversation: makeConversation() })
  const input = { draft: '我自己写的', attachmentIds: [], phase: 'plain' }
  const actions = makeActions(input)
  render(plugin.Button, { sessionId: 'sess-1', useInput: (sel) => sel(input), inputActions: actions })
  await flush(120)

  assert.equal(actions.log.filter((x) => x[0] === 'submit').length, 0, '不应提交')
  assert.equal(input.draft, '我自己写的', '用户内容未被覆盖')
})

test('纯附件消息可以设定', async () => {
  const localStorage = makeLocalStorage(null)
  const conversation = makeConversation()
  const file = attachmentFile('图片.png')
  conversation.registry.set('a9', { kind: 'file', id: 'a9', file })

  const plugin = loadPlugin({ localStorage, indexedDB: makeIdb(), conversation })
  const input = { draft: '', attachmentIds: ['a9'], phase: 'plain' }
  const actions = makeActions(input)
  const props = { sessionId: 'sess-1', useInput: (sel) => sel(input), inputActions: actions }

  const pill = render(plugin.Button, props)
  const mainButton = findButton(pill, '定时')
  assert.equal(mainButton.props.disabled, false, '只有附件时也能打开面板')
  mainButton.props.onClick()
  const popover = render(plugin.Popover, props)
  const confirm = findButton(popover, (label) => label.startsWith('加入'))
  assert.ok(confirm)
  assert.equal(confirm.props.disabled, false, '只有附件时确认按钮可用')
  confirm.props.onClick()
  await flush()

  const task = localStorage.read().schedules['sess-1'][0]
  assert.equal(task.text, '')
  assert.equal(task.attachments.length, 1)
})

test('刷新后用 IndexedDB 字节重建附件并照常发送', async () => {
  const localStorage = makeLocalStorage(null)
  const idb = makeIdb()

  // 第一次：设定任务，字节落库
  const first = makeConversation()
  const file = attachmentFile()
  first.registry.set('a1', { kind: 'file', id: 'a1', file })
  const plugin = loadPlugin({ localStorage, indexedDB: idb, conversation: first })
  const input = { draft: '晚安', attachmentIds: ['a1'], phase: 'plain' }
  const actions = makeActions(input)
  const props = { sessionId: 'sess-1', useInput: (sel) => sel(input), inputActions: actions }
  const pill = render(plugin.Button, props)
  findButton(pill, '定时').props.onClick()
  findButton(render(plugin.Popover, props), (label) => label.startsWith('加入')).props.onClick()
  await flush()

  const saved = localStorage.read()
  saved.schedules['sess-1'][0].target = target(-1000)
  localStorage.setItem(LS_KEY, JSON.stringify(saved))

  // 第二次：全新的浏览器对象注册表（模拟刷新），只剩字节
  const second = makeConversation()
  const plugin2 = loadPlugin({ localStorage, indexedDB: idb, conversation: second })
  const input2 = { draft: '', attachmentIds: [], phase: 'plain' }
  const actions2 = makeActions(input2)
  render(plugin2.Button, { sessionId: 'sess-1', useInput: (sel) => sel(input2), inputActions: actions2 })
  await flush(300)

  const order = actions2.log.map((x) => x[0])
  assert.deepEqual(order, ['addAttachments', 'setDraft', 'submit'], '重建后照常发送')
  const rebuiltId = actions2.log[0][1][0]
  assert.ok(String(rebuiltId).startsWith('rebuilt-'), '用的是重建出来的新附件 id')
  assert.equal(second.registry.size, 1)
})

test('没有字节可重建时置为待处理，绝不再发纯文字', async () => {
  const localStorage = makeLocalStorage({
    mode: 'auto',
    custom: { time: '12:30', date: '' },
    schedules: {
      'sess-1': [{
        id: 't-hold',
        text: '晚安',
        target: Date.now() - 1000,
        mode: 'auto',
        attachments: [{ id: 'gone', kind: 'file', name: '报告.pdf', size: 16 }],
        held: '',
      }],
    },
  })
  const plugin = loadPlugin({ localStorage, indexedDB: makeIdb(), conversation: makeConversation() })
  const input = { draft: '', attachmentIds: [], phase: 'plain' }
  const actions = makeActions(input)
  render(plugin.Button, { sessionId: 'sess-1', useInput: (sel) => sel(input), inputActions: actions })
  await flush(200)

  assert.equal(actions.log.filter((x) => x[0] === 'submit').length, 0, '不能只发文字')
  const tasks = localStorage.read().schedules['sess-1']
  assert.equal(tasks.length, 1, '任务被保留')
  assert.match(tasks[0].held, /未保存附件字节|无法重建/, '标记为待处理并给出原因')

  // 待处理任务不参与到期，不会被反复重发
  plugin.timers.intervals[0]()
  await flush(120)
  assert.equal(actions.log.filter((x) => x[0] === 'submit').length, 0)
})
