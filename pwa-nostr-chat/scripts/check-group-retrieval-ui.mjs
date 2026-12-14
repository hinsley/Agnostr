// Run against a local production preview. The relay stub only receives temporary test keys and events.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateSecretKey, getPublicKey, finalizeEvent } from 'nostr-tools'
import {
  buildV2ChatTemplate, buildV2EditMessageTemplate, buildV2EpochBundlePackage, buildV2ReactionTemplate,
  createGenesisGroupStateV2, generateEpochSecretV2, getV2ShardDTag, getV2ShardTag, unlockEpochForMember, validateStateTransition,
} from '../src/lib/secureGroupV2.ts'

const base = new URL(process.argv[2] || 'http://127.0.0.1:4175/')
assert.equal(base.hostname, '127.0.0.1')
const mobile = process.argv.includes('--mobile')
const dir = mkdtempSync(join(tmpdir(), 'agnostr-group-read-'))
const port = Number(process.env.CDP_PORT || (mobile ? 9523 : 9522))
const chrome = spawn(process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
  '--headless', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
  '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server',
  '--window-size=1280,960', `--remote-debugging-port=${port}`, `--user-data-dir=${dir}`, 'about:blank',
], { stdio: 'ignore' })
const sleep = ms => new Promise(r => setTimeout(r, ms))
let ws
try {
  let target
  for (let i = 0; i < 100 && !target; i++) {
    try { target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(x => x.type === 'page') } catch {}
    if (!target) await sleep(80)
  }
  assert.ok(target, 'Chrome did not start')
  ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject })
  let id = 0
  const requests = new Map()
  ws.onmessage = ({ data }) => {
    const reply = JSON.parse(data)
    requests.get(reply.id)?.(reply)
    requests.delete(reply.id)
  }
  const cdp = (method, params = {}) => new Promise((resolve, reject) => {
    requests.set(++id, reply => reply.error ? reject(Error(reply.error.message)) : resolve(reply.result))
    ws.send(JSON.stringify({ id, method, params }))
  })
  const run = async (fn, input) => {
    const r = await cdp('Runtime.evaluate', { expression: `(${fn})(${JSON.stringify(input)})`, awaitPromise: true, returnByValue: true })
    if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)
    return r.result.value
  }
  const wait = async (fn, input) => {
    for (let i = 0; i < 125; i++) {
      try { const result = await run(fn, input); if (result) return result } catch {}
      await sleep(100)
    }
    throw Error('Timed out: ' + input + '\n' + await run(() => document.body.innerText.slice(-2000)))
  }
  await cdp('Page.enable')
  const founder = generateSecretKey()
  const owner = getPublicKey(founder)
  const device = generateSecretKey()
  const serverId = 'f7240d89a9aac805'
  const now = Math.floor(Date.now() / 1000)
  const then = now - 12 * 86400
  const { state, epochSecretB64, epochSecretBytes } = createGenesisGroupStateV2({
    id: serverId, name: 'Group retrieval', founderPubkey: owner, founderNicknameHint: 'Alice',
    nowSec: then - 100, channels: ['general', 'other'].map(id => ({ id, name: id })),
  })
  const member = (pubkey, nicknameHint) => ({
    pubkey, nicknameHint, roleId: 'member', joinedEpoch: 1, joinedAt: then - 90, addedBy: owner,
  })
  state.members.push(member(getPublicKey(device), 'Reader'))
  const summary = {
    id: serverId, name: state.name, kind: 'virtual', protocolVersion: 2, encrypted: true,
    founderPubkey: owner, channels: state.channels, relays: state.relays,
    description: '', accentColor: state.accentColor, icon: state.icon,
    moderators: [], bannedPubkeys: [], lastActiveChannelId: 'general', joinedAt: Date.now(),
    rev: 1, v2Epoch: 1, isJoinedMember: true,
  }
  const bundle = (state, key = epochSecretBytes) => buildV2EpochBundlePackage({
    state, epochSecretBytes: key, authorPubkey: owner, nowSec: state.updatedAt,
  })
  const sign = template => finalizeEvent(template, founder)
  const first = await bundle(state)
  const { slots, ...header } = first.envelope
  const epoch = sign({ ...first.epochTemplate, content: JSON.stringify({ ...header, shardCount: 2 }) })
  const entries = Object.entries(slots)
  assert.equal(entries.length, 2)
  if (await unlockEpochForMember({
    groupId: serverId, epoch: 1, ephPk: header.ephPk,
    memberSecretKey: device, slots: Object.fromEntries(entries.slice(0, 1)),
  })) entries.reverse()
  const shards = entries.map((entry, index) => sign({
    kind: 30078, created_at: state.updatedAt,
    tags: [['d', getV2ShardDTag(serverId, 1, owner, index)], ['t', getV2ShardTag(serverId, owner, 1)]],
    content: JSON.stringify({
      v: 2, epoch: 1, rev: 1, shardIndex: index, shardCount: 2, slots: Object.fromEntries([entry]),
    }),
  }))
  const channel = { groupId: serverId, epoch: 1, epochSecretB64, channelId: 'general' }
  const chat = async (content, nowSec, channelId = 'general') => sign(await buildV2ChatTemplate({
    ...channel, channelId, content, nickname: 'Alice', nowSec,
  }))
  const oldest = await chat('Oldest stored message', then - 30)
  const boundary = await chat('History boundary', then)
  const current = await chat('Original content', then + 1)
  const edit = sign(await buildV2EditMessageTemplate({
    ...channel, targetId: current.id, text: 'Corrected content', nowSec: then + 2,
  }))
  const reaction = sign(await buildV2ReactionTemplate({
    ...channel, targetId: current.id, emoji: '⭐', nowSec: now,
  }))
  const setup = ({ seed, summary, older, cached, recent }) => {
    localStorage.setItem('agnostr:v2:device_seed', seed)
    localStorage.setItem('agnostr:v2:settings', JSON.stringify({ bitchatEnabled: false }))
    localStorage.setItem('agnostr:v2:servers', JSON.stringify([summary]))
    localStorage.setItem('agnostr:v2:smsgs:' + summary.id + ':general', JSON.stringify([cached, null, cached]))
    window.saved = channel => JSON.parse(localStorage.getItem('agnostr:v2:smsgs:' + summary.id + ':' + channel) || '[]')
    window.state = () => JSON.parse(localStorage.getItem('agnostr:v2:servers'))[0]?.v2State
    window.subs = []
    window.reads = []
    window.active = prefix => window.subs.filter(x => x.id.startsWith('agnostr-' + prefix))
    window.emit = ([prefix, ...events]) => {
      const subs = window.active(prefix)
      for (const { socket, id } of subs) {
        for (const ev of events) socket.frame(['EVENT', id, ev])
      }
      return subs.length
    }
    window.WebSocket = class extends EventTarget {
      static CONNECTING = 0
      static OPEN = 1
      static CLOSED = 3
      readyState = 0
      constructor() {
        super()
        queueMicrotask(() => { this.readyState = 1; this.dispatchEvent(new Event('open')) })
      }
      frame(packet) {
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(packet) }))
      }
      send(raw) {
        const [type, id, ...filters] = JSON.parse(raw)
        if (type === 'REQ' || type === 'CLOSE') {
          window.subs = window.subs.filter(x => x.id !== id || x.socket !== this)
        }
        if (type !== 'REQ') return
        const sub = { id, filters, socket: this }
        window.subs.push(sub)
        window.reads.push(sub)
        queueMicrotask(() => {
          if (id.startsWith('agnostr-srv-chat-')) {
            for (const ev of recent) this.frame(['EVENT', id, ev])
          }
          if (id.startsWith('agnostr-srv-older-')) {
            if (window.holdHistory) return
            for (const ev of older) this.frame(['EVENT', id, ev])
          }
          this.frame(['EOSE', id])
        })
      }
      close() {
        this.readyState = 3
        window.subs = window.subs.filter(x => x.socket !== this)
      }
    }
  }
  const input = {
    seed: Buffer.from(device).toString('hex'), summary, older: [boundary, oldest, oldest],
    cached: {
      id: '1'.repeat(64), serverId, channelId: 'general', pubkey: owner, nickname: 'Alice',
      createdAt: then - 90, content: 'Old cache', isOwn: false, encrypted: true,
    },
    recent: [reaction, edit, { ...oldest, id: '0'.repeat(64) }, current, boundary, current],
  }
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `(${setup})(${JSON.stringify(input)})` })
  if (mobile) {
    await cdp('Emulation.setDeviceMetricsOverride', { width: 375, height: 740, deviceScaleFactor: 2, mobile: true })
    await cdp('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 })
  }
  base.hash = 'group/' + serverId + '/general'
  await cdp('Page.navigate', { url: base.href })
  const emit = async (...args) => assert.ok(await run(args => window.emit(args), args), 'Missing ' + args[0])
  await wait(() => window.active('v2-current-').length > 0)
  await emit('v2-current-', epoch)
  await wait(() => window.active('v2-shards-').length > 0)
  await emit('v2-shards-', shards[0])
  await sleep(150)
  assert.equal(await run(() => !!window.state()), false)
  await emit('v2-shards-', shards[1])
  await wait(() => window.state()?.members.length === 2 && window.active('srv-chat-').length)
  const filters = await run(() => window.active('srv-chat-')[0].filters)
  assert.equal(filters[0].since, undefined)
  assert.deepEqual(filters[0].kinds, [9])
  assert.deepEqual(filters[1].kinds, [20007])
  console.log('PASS recovered partial group and delayed key shard')
  await wait(() => window.saved('general').some(m => m.content === 'Corrected content' && m.reactions[0]?.count === 1))
  await wait(() => document.querySelector('.ag-stream-wrap')?.innerText.includes('History boundary'))
  const contents = () => run(() => window.saved('general').map(m => m.content))
  assert.deepEqual(await contents(), ['Old cache', 'History boundary', 'Corrected content'])
  await run(() => document.querySelector('.ag-load-earlier-btn').click())
  await wait(() => document.querySelector('.ag-stream-wrap')?.innerText.includes('Oldest stored message'))
  assert.deepEqual(await contents(), ['Old cache', 'Oldest stored message', 'History boundary', 'Corrected content'])
  assert.equal(await run(() => window.reads.find(s => s.id.startsWith('agnostr-srv-older-')).filters[0].until), then)
  console.log('PASS quiet group history, duplicates, edit and reaction before original, inclusive paging')
  const newcomer = generateSecretKey()
  const extra = member(getPublicKey(newcomer), 'Elena')
  const early = finalizeEvent(await buildV2ChatTemplate({
    ...channel, nickname: 'Elena', content: 'Arrived before enrollment', nowSec: now - 2,
  }), newcomer)
  await emit('srv-chat-', early)
  await sleep(100)
  assert.ok(!(await contents()).includes('Arrived before enrollment'))
  const joined = { ...state, rev: 2, updatedAt: now - 3, members: [...state.members, extra] }
  const rotated = generateEpochSecretV2()
  const departed = {
    ...state, epoch: 2, rev: 3, updatedAt: now - 2, epochStartedAt: now - 2,
    epochHistory: [...state.epochHistory, { epoch: 2, secretB64: rotated.secretB64, startedAt: now - 2 }],
  }
  assert.ok(validateStateTransition(state, joined, owner).ok)
  assert.ok(validateStateTransition(joined, departed, owner).ok)
  const join = sign((await bundle(joined)).epochTemplate)
  await emit('v2-current-', join)
  await wait(() => window.state()?.rev === 2)
  await wait(() => window.saved('general').some(m => m.content === 'Arrived before enrollment'))
  if (!mobile) await wait(() => document.querySelector('.ag-users-count')?.textContent === '3')
  await emit('v2-current-', sign((await bundle(departed, rotated.secretBytes)).epochTemplate))
  await wait(() => window.state()?.rev === 3)
  if (!mobile) await wait(() => document.querySelector('.ag-users-count')?.textContent === '2')
  await emit('v2-current-', sign((await bundle(joined)).epochTemplate))
  await sleep(200)
  assert.equal(await run(() => window.state()?.rev), 3)
  console.log('PASS member addition, removal and delayed stale revision')
  const previous = await run(() => {
    const subs = window.active('srv-chat-')
    for (const { socket, id } of subs) socket.frame(['CLOSED', id, 'temporary'])
    return window.reads.length
  })
  await wait(() => document.querySelector('.ag-stream-wrap [role="status"]')?.innerText.includes('Retry'))
  await run(() => document.querySelector('.ag-stream-wrap [role="status"] button').click())
  await wait(n => window.reads.slice(n).some(s => s.id.startsWith('agnostr-srv-chat-')), previous)
  Object.assign(channel, { epoch: 2, epochSecretB64: rotated.secretB64 })
  const live = await chat('Live after retry', now)
  await emit('srv-chat-', live)
  await wait(() => window.saved('general').some(m => m.content === 'Live after retry'))
  const other = await chat('Inactive channel', now, 'other')
  await emit('srv-bg-v-', other, other)
  await wait(() => window.saved('other').length === 1)
  assert.ok(!(await contents()).includes('Inactive channel'))
  await run(() => {
    window.holdHistory = true
    document.querySelector('.ag-load-earlier-btn').click()
  })
  await wait(() => window.active('srv-older-').length)
  await run(id => { location.hash = 'group/' + id + '/other' }, serverId)
  await wait(() => document.querySelector('.ag-stream-wrap')?.innerText.includes('Inactive channel'))
  assert.ok(!await run(() => document.querySelector('.ag-stream-wrap')?.innerText.includes('Live after retry')))
  await wait(() => window.active('srv-older-').length === 0)
  assert.deepEqual(await run(() => window.saved('other').map(m => m.content)), ['Inactive channel'])
  if (!mobile) {
    await run(() => document.querySelector('[aria-controls="ag-conversations"]').focus())
    for (const type of ['rawKeyDown', 'keyUp']) {
      await cdp('Input.dispatchKeyEvent', { type, key: 'Home', code: 'Home', windowsVirtualKeyCode: 36 })
    }
    await wait(() => document.getElementById('ag-conversations')?.offsetWidth === 64)
    assert.deepEqual(await run(() => Array.from(document.querySelectorAll('.ag-channel-initials'), el => el.innerText)),
      ['GE', 'OT'])
    await run(() => document.querySelector('.ag-srv-ch-row[title="#general"]').click())
    await wait(() => document.querySelector('.ag-srv-ch-row[aria-current="page"]')?.title === '#general')
  }
  console.log('PASS retry after CLOSED, inactive channel persistence and switch during pagination')
} finally {
  ws?.close()
  if (chrome.exitCode === null) {
    const closed = new Promise(resolve => chrome.once('exit', resolve))
    chrome.kill()
    await closed
  }
  rmSync(dir, { recursive: true, force: true, maxRetries: 2 })
}
