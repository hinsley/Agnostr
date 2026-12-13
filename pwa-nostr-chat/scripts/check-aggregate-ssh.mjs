import assert from 'node:assert/strict'
import { test } from 'node:test'
import { finalizeEvent, generateSecretKey, getPublicKey, nip44 } from 'nostr-tools'
import { buildAggregateSignalTemplate, parseAggregateSignalEvent } from '../src/lib/aggregateProtocol.ts'
import { SshAccessRequests, enrollmentCommand, parseSshAccess } from '../src/lib/aggregateSsh.ts'

function identity() {
  const secretKey = generateSecretKey()
  return { mode: 'local', secretKey, pubkey: getPublicKey(secretKey) }
}

const host = identity()
const owner = identity()
const other = identity()
const device = identity()
const snapshot = {
  type: 'ssh-access', v: 1, requestId: 'f'.repeat(32), challenge: 'a'.repeat(32),
  fingerprint: 'SHA256:' + 'A'.repeat(43), ts: Date.now(), active: null, error: null, clients: [],
}

test('owner can approve from a separate Aggregate instance and only the selected host can confirm', async () => {
  const secondComputer = { ...owner, secretKey: Uint8Array.from(owner.secretKey) }
  let request
  const approvals = new SshAccessRequests(pk => pk === host.pubkey, async (pk, message) => {
    request = message
    const template = await buildAggregateSignalTemplate({
      senderMaterial: secondComputer, targetPubkey: pk, payload: message,
    })
    const signed = finalizeEvent(template, secondComputer.secretKey)
    const key = nip44.v2.utils.getConversationKey(host.secretKey, signed.pubkey)
    assert.deepEqual(JSON.parse(nip44.v2.decrypt(signed.content, key)), message)
    const payload = { ...snapshot, requestId: message.requestId, clients: [{ name: 'Laptop', pubkey: device.pubkey }] }
    const answer = finalizeEvent(await buildAggregateSignalTemplate({
      senderMaterial: host, targetPubkey: owner.pubkey, payload,
    }), host.secretKey)
    assert.equal(await parseAggregateSignalEvent(answer, other), null)
    const parsed = await parseAggregateSignalEvent(answer, secondComputer)
    approvals.receive(other.pubkey, { ...payload, error: 'wrong host' })
    approvals.receive(host.pubkey, { ...payload, requestId: '0'.repeat(32), error: 'wrong request' })
    approvals.receive(parsed.senderPubkey, parsed.payload)
    return true
  })
  const result = await approvals.request(host.pubkey, {
    action: 'approve', challenge: snapshot.challenge, name: 'Laptop', code: '010203040506',
  })
  assert.equal(request.type, 'ssh-manage')
  assert.equal(result.error, null)
  assert.equal(result.clients[0].pubkey, device.pubkey)
  await assert.rejects(approvals.request(other.pubkey, { action: 'list' }), /saved computer/)
})

test('access results reject stale, malformed and unsafe command inputs', () => {
  assert.deepEqual(parseSshAccess(snapshot), snapshot)
  for (const fields of [
    { ts: Date.now() - 31000 }, { v: 2 }, { clients: [null] }, { challenge: null },
    { fingerprint: 'SHA256:foo && command' }, { active: 'not-a-public-key' }, { requestId: '' },
  ]) assert.equal(parseSshAccess({ ...snapshot, ...fields }), null)
  for (const alias of ['*', 'abc def', 'abc\nother', '--abc', 'x.y', 'x;y', '$(whoami)']) {
    assert.equal(enrollmentCommand(host.pubkey, snapshot.fingerprint, alias), '')
  }
  assert.equal(enrollmentCommand(host.pubkey, snapshot.fingerprint, 'office-pc'),
    'aggregate-host ssh-enroll --host ' + host.pubkey + ' --fingerprint ' + snapshot.fingerprint + ' --alias office-pc')
})

test('signing failure and switching accounts cancel outstanding authorizations', async () => {
  const failed = new SshAccessRequests(() => true, async () => false)
  await assert.rejects(failed.request(host.pubkey, { action: 'list' }), /sign or send/)
  const active = new SshAccessRequests(() => true, async () => true)
  const pending = active.request(host.pubkey, { action: 'list' })
  active.close()
  await assert.rejects(pending, /Account changed/)
})
