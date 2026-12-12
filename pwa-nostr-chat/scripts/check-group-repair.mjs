import assert from 'node:assert/strict'
import { test } from 'node:test'
import { generateSecretKey, getPublicKey, finalizeEvent, nip44, verifyEvent } from 'nostr-tools'
import {
  createGenesisGroupStateV2, buildV2ChatTemplate, buildV2DeleteMessageTemplate, generateEpochSecretV2, parseV2ChatEvent,
} from '../src/lib/secureGroupV2.ts'
import {
  applyGroupChanges, groupRepairScope, openRepairPacket, buildRepairRequest, buildRepairResponse, readRepairResponse,
  verifyRepairOriginal, KIND_GROUP_REPAIR,
} from '../src/lib/groupRepair.ts'
import { rememberGroupWire, loadGroupWires, clearGroupRepairProfile } from '../src/lib/groupRepairStore.ts'
import { startGroupRepair } from '../src/lib/groupRepairSession.ts'

const now = 1800000000
const channel = 'general'
const me = () => {
  const key = generateSecretKey()
  return { key, pk: getPublicKey(key) }
}
async function fixture() {
  const reader = me()
  const helper = me()
  const writer = me()
  const outsider = me()
  const { state, epochSecretB64 } = createGenesisGroupStateV2({
    id: 'a-private-group', name: 'Repair test', founderPubkey: writer.pk, nowSec: now - 500,
  })
  for (const { pk } of [reader, helper]) {
    state.members.push({ pubkey: pk, roleId: 'member', joinedAt: now - 300, joinedEpoch: 1 })
  }
  const scope = groupRepairScope(state)
  const opts = { groupId: state.id, epochSecretB64, epoch: 1, channelId: channel, nowSec: now - 30 }
  const message = async (text, key = writer.key) => finalizeEvent(await buildV2ChatTemplate({
    ...opts, content: text, nickname: 'Author',
  }), key)
  const parse = event => parseV2ChatEvent(event, { state, channelId: channel, ownPubkeys: new Set() })
  const event = await message('Missing from relay')
  const row = await parse(event)
  const probe = buildRepairRequest(scope, state, channel, [], [], reader.key, now)
  const ask = openRepairPacket(scope, state, probe.event, helper.pk, now)
  assert.equal(ask.id, probe.id)
  const answer = (extra = {}) => buildRepairResponse(scope, state, extra.ask ?? ask.packet,
    ask.id, reader.pk, helper.pk, extra.rows ?? [row], extra.events ?? [event], extra.mutations ?? [],
    extra.blocked ?? (() => false), helper.key, now)
  return { reader, helper, writer, outsider, state, scope, opts, message, parse, event, row, probe, ask, answer }
}

test('an encrypted request recovers only the missing original and keeps both member identities off the relay', async () => {
  const { reader, helper, writer, state, scope, event, probe, answer, message, parse, ask } = await fixture()
  const known = await message('Already here')
  const other = await parse(known)
  const withKnown = buildRepairRequest(scope, state, channel, [other], [], reader.key, now)
  const check = openRepairPacket(scope, state, withKnown.event, helper.pk, now)
  assert.deepEqual(check.packet.known, [known.id.slice(0, 20)])
  const reply = await answer({ ask: check.packet, rows: [await parse(event), other], events: [event, known] })
  assert.equal(reply.count, 1)
  for (const item of [probe.event, reply.event]) {
    assert.equal(item.kind, KIND_GROUP_REPAIR)
    assert.ok(verifyEvent(item))
    for (const sensitive of [reader.pk, helper.pk, writer.pk, channel, state.id, event.id, event.content]) {
      assert.equal(JSON.stringify(item).includes(sensitive), false)
    }
  }
  const opened = openRepairPacket(scope, state, reply.event, reader.pk, now)
  assert.equal(opened.packet.request, ask.id)
  assert.equal(opened.sender, helper.pk)
  assert.equal(readRepairResponse(opened.packet, helper.pk, writer.key), null)
  const data = readRepairResponse(opened.packet, helper.pk, reader.key)
  assert.deepEqual(data.events, [JSON.parse(JSON.stringify(event))])
  assert.equal(data.more, false)
  const verified = await verifyRepairOriginal(data.events[0], state, channel, [reader.pk, helper.pk], now)
  assert.equal(verified.wire.id, event.id)
  assert.equal(verified.parsed.content, 'Missing from relay')
  assert.equal(verified.parsed.pubkey, writer.pk)
})

test('the member signature, current revision, channel, membership and freshness are required inside the encrypted envelope', async () => {
  const { reader, helper, outsider, scope, probe, state } = await fixture()
  const valid = probe.event
  const open = (ev, group = state, at = now) => openRepairPacket(scope, group, ev, helper.pk, at)
  assert.equal(open(valid, state, now + 46), null)
  assert.equal(open(valid, state, now - 16), null)
  assert.equal(open(valid, { ...state, rev: state.rev + 1 }), null)
  assert.equal(open(valid, { ...state, bannedPubkeys: [reader.pk] }), null)
  assert.equal(open(valid, { ...state, bannedPubkeys: [helper.pk] }), null)
  assert.equal(open({ ...valid, content: 'x'.repeat(56000) }), null)
  const forged = JSON.parse(nip44.v2.decrypt(valid.content, scope.key))
  forged.content = forged.content.replace(channel, 'another')
  const content = nip44.v2.encrypt(JSON.stringify(forged), scope.key)
  const wrapped = finalizeEvent({ kind: valid.kind, created_at: valid.created_at, tags: valid.tags, content }, generateSecretKey())
  assert.equal(open(wrapped), null)
  for (const [key, target] of [[outsider.key, channel], [reader.key, 'missing']]) {
    assert.equal(open(buildRepairRequest(scope, state, target, [], [], key, now).event), null)
  }
  const rotated = { ...state, epoch: 2, epochHistory: [...state.epochHistory, {
    epoch: 2, secretB64: generateEpochSecretV2().secretB64, startedAt: now - 1,
  }] }
  assert.equal(openRepairPacket(groupRepairScope(rotated), rotated, valid, helper.pk, now), null)
})

test('rejects changed originals even when verification was cached, wrong epochs, muted authors, deleted messages and pre-join history', async () => {
  const { reader, helper, writer, outsider, state, event, message } = await fixture()
  const verify = (ev, group = state, ch = channel) => verifyRepairOriginal(ev, group, ch, [reader.pk, helper.pk], now)
  assert.ok(verifyEvent(event))
  assert.equal(await verify({ ...event, sig: 'f'.repeat(128) }), null)
  assert.equal(await verify({ ...event, content: event.content + 'x' }), null)
  assert.equal(await verify(event, state, 'elsewhere'), null)
  assert.equal(await verify(event, { ...state, deletedMessageIds: [event.id] }), null)
  assert.equal(await verify(event, { ...state, bannedPubkeys: [writer.pk] }), null)
  assert.equal(await verify(await message('not enrolled', outsider.key)), null)
  for (const patch of [{ joinedAt: now - 1 }, { joinedEpoch: 2 }]) {
    const members = state.members.map(m => m.pubkey === reader.pk ? { ...m, ...patch } : m)
    assert.equal(await verify(event, { ...state, members }), null)
  }
  const members = state.members.map(m => m.pubkey === reader.pk ? { ...m, roleId: 'muted' } : m)
  assert.equal(await verify(await message('muted', reader.key), { ...state, members }), null)
  const rotated = { ...state, epoch: 2, epochHistory: [...state.epochHistory, {
    epoch: 2, secretB64: generateEpochSecretV2().secretB64, startedAt: now - 10,
  }] }
  assert.ok(await verify(event, rotated))
  rotated.epochHistory[1].startedAt = now - 100
  assert.equal(await verify(event, rotated), null)
})

test('redactions take priority, unavailable and edited rows never leak, and responses are bounded', async () => {
  const { answer, event, row, opts, writer, message, parse, state, scope, reader, helper } = await fixture()
  assert.equal((await answer({ rows: [] })).count, 0)
  assert.equal((await answer({ rows: [{ ...row, content: 'Changed', editedAt: now }] })).count, 0)
  assert.equal((await answer({ blocked: pk => pk === writer.pk })).count, 0)
  const deletion = finalizeEvent(await buildV2DeleteMessageTemplate({
    ...opts, targetId: event.id, nowSec: now - 1,
  }), writer.key)
  const response = await answer({ mutations: [deletion] })
  const opened = openRepairPacket(scope, state, response.event, reader.pk, now)
  const { events } = readRepairResponse(opened.packet, helper.pk, reader.key)
  assert.deepEqual(events.map(ev => ev.id), [deletion.id])
  const change = await verifyRepairOriginal(events[0], state, channel, [helper.pk, reader.pk], now)
  assert.equal(change.parsed.op, 'delete')
  assert.equal(change.parsed.targetId, event.id)
  assert.equal(applyGroupChanges(state, row, [change.parsed], new Set()), null)
  assert.equal(applyGroupChanges(state, row, [change.parsed], new Set([writer.pk])), row)
  assert.equal(applyGroupChanges(state, row, [{ ...change.parsed, actorPubkey: reader.pk }], new Set()), row)
  assert.equal(applyGroupChanges(state, row, [{ ...change.parsed, epoch: 2 }], new Set()), row)
  const edit = { ...change.parsed, op: 'edit', text: 'New body' }
  assert.equal(applyGroupChanges(state, row, [edit], new Set()).content, 'New body')
  assert.equal(applyGroupChanges(state, row, [{ ...edit, actorPubkey: helper.pk }], new Set()), row)
  const batch = await Promise.all(Array.from({ length: 25 }, (_, i) => message('item ' + i)))
  const reply = await answer({ rows: await Promise.all(batch.map(parse)), events: batch })
  assert.equal(reply.count, 12)
  const packet = openRepairPacket(scope, state, reply.event, reader.pk, now)
  assert.equal(readRepairResponse(packet.packet, helper.pk, reader.key).more, true)
})

test('the offline cache is scoped to the account, server, and channel and ignores oversized media', async () => {
  const { helper, reader, event, state, message } = await fixture()
  const read = pk => loadGroupWires(pk, state.id, channel, 'message')
  rememberGroupWire(helper.pk, state.id, channel, event)
  rememberGroupWire(helper.pk, state.id, channel, event)
  rememberGroupWire(helper.pk, state.id, channel, await message('x'.repeat(9000)))
  assert.deepEqual((await read(helper.pk)).map(e => e.id), [event.id])
  assert.deepEqual(await read(reader.pk), [])
  await clearGroupRepairProfile(helper.pk, state.id, 'other')
  assert.equal((await read(helper.pk)).length, 1)
  await clearGroupRepairProfile(helper.pk)
  assert.deepEqual(await read(helper.pk), [])
})

async function until(predicate) {
  const started = performance.now()
  while (!predicate()) {
    assert.ok(performance.now() - started < 1500, 'expected a peer response')
    await new Promise(resolve => setImmediate(resolve))
  }
}

async function relayFixture(t) {
  const data = await fixture()
  const { reader, helper, event, row, state } = data
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: now * 1000 })
  globalThis.window = new EventTarget()
  globalThis.document = Object.assign(new EventTarget(), { hidden: false })
  const listeners = new Set()
  const deliver = wire => {
    for (const h of listeners) h.onEvent(wire, 'wss://only-live.test')
  }
  const published = []
  const received = []
  const notices = []
  let active = {
    server: state.id, channel,
    async receive(ev) { received.push(ev); return true },
  }
  let current = state
  const pool = {
    subscribe(id, relays, filters, handler) {
      assert.deepEqual(filters[0].kinds, [KIND_GROUP_REPAIR])
      assert.equal(filters[0].limit, 0)
      listeners.add(handler)
      handler.onEose(relays[0])
      return () => listeners.delete(handler)
    },
    async publish(relays, wire) {
      published.push(wire)
      deliver(wire)
      deliver(wire)
    },
    retrySubscription() {},
  }
  rememberGroupWire(helper.pk, state.id, channel, event)
  const start = ({ pk, key }) => startGroupRepair({
    me: pk, key, pool, groups: [{ state, relays: ['wss://only-live.test'] }], subId: pk,
    state: () => current,
    active: () => pk === reader.pk ? active : null,
    rows: () => pk === helper.pk ? [row] : [],
    report: text => notices.push(text),
    blocked: () => false,
  })
  const requester = start(reader)
  const responder = start(helper)
  t.after(async () => {
    requester.stop()
    responder.stop()
    await clearGroupRepairProfile(helper.pk)
    assert.equal(listeners.size, 0)
    delete globalThis.window
    delete globalThis.document
  })
  return {
    ...data, requester, responder, received, notices, deliver, published,
    closeChannel: () => { active = null },
    leave: () => { current = undefined },
  }
}

test('a connected inactive peer repairs history without relay storage, with duplicate delivery and replay suppressed', async t => {
  const { requester, received, published, notices, event, deliver } = await relayFixture(t)
  requester.check(true)
  await until(() => published.length === 1)
  t.mock.timers.tick(2300)
  await until(() => received.length)
  assert.deepEqual(received.map(e => e.id), [event.id])
  assert.equal(published.length, 2)
  for (const item of [...published]) {
    const { kind, content, tags, created_at } = item
    deliver(finalizeEvent({ kind, content, tags, created_at }, generateSecretKey()))
  }
  t.mock.timers.tick(5000)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(published.length, 2)
  assert.equal(received.length, 1)
  assert.equal(notices.at(-1), 'Recovered 1 missing message.')
})

test('a hidden app resumes automatically and drops a delayed response after the user switches channels', async t => {
  const { closeChannel, received, published } = await relayFixture(t)
  document.hidden = true
  document.dispatchEvent(new Event('visibilitychange'))
  t.mock.timers.tick(5000)
  assert.equal(published.length, 0)
  document.hidden = false
  document.dispatchEvent(new Event('visibilitychange'))
  t.mock.timers.tick(2100)
  await until(() => published.length === 1)
  closeChannel()
  t.mock.timers.tick(2300)
  await until(() => published.length === 2)
  assert.deepEqual(received, [])
})

test('a member leaving before the response cancels the pending transfer', async t => {
  const { leave, requester, received, published } = await relayFixture(t)
  requester.check(true)
  await until(() => published.length === 1)
  leave()
  t.mock.timers.tick(10000)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(published.length, 1)
  assert.deepEqual(received, [])
})

test('an interrupted probe retries when connectivity returns without waiting for the usual cooldown', async t => {
  const { published, requester } = await relayFixture(t)
  requester.check(true)
  await until(() => published.length === 1)
  document.hidden = true
  document.dispatchEvent(new Event('visibilitychange'))
  t.mock.timers.tick(10000)
  assert.equal(published.length, 1)
  document.hidden = false
  document.dispatchEvent(new Event('visibilitychange'))
  t.mock.timers.tick(2100)
  await until(() => published.length === 2)
  assert.notEqual(published[0].id, published[1].id)
})
