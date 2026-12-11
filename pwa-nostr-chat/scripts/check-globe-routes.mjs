import assert from 'node:assert/strict'
import test from 'node:test'
import { formatAppRouteHash, parseAppRouteHash } from '../src/lib/appRoutes.ts'

test('geographic shares open the globe when Bitchat is off', () => {
  assert.deepEqual(parseAppRouteHash('#9q', false), { kind: 'globe', geoKey: '9q' })
  assert.deepEqual(parseAppRouteHash('#Mars%3AS000', false), { kind: 'globe', geoKey: 'mars:s000' })
  assert.equal(parseAppRouteHash('#topic:nostr', false), null)
  assert.equal(parseAppRouteHash('#mars:not/a/geohash', false), null)
  assert.equal(parseAppRouteHash('#notify=9q', false), null)
  assert.deepEqual(parseAppRouteHash('#groups', false), { kind: 'groups' })
})

test('explicit globe links browse without changing enabled room links', () => {
  const route = { kind: 'globe', geoKey: 'moon:u4pr' }
  assert.equal(formatAppRouteHash(route), '#globe/moon:u4pr')
  for (const enabled of [false, true]) {
    assert.deepEqual(parseAppRouteHash(formatAppRouteHash(route), enabled), route)
    assert.deepEqual(parseAppRouteHash('#globe', enabled), { kind: 'globe' })
    assert.deepEqual(parseAppRouteHash('#globe/mesh', enabled), { kind: 'mesh' })
    assert.equal(parseAppRouteHash('#globe/topic:nostr', enabled), null)
    assert.equal(parseAppRouteHash('#globe/invalid%zz', enabled), null)
  }
  assert.deepEqual(parseAppRouteHash('#9q', true), { kind: 'bitchat', channelKey: '9q' })
  assert.deepEqual(parseAppRouteHash('#topic:nostr', true), { kind: 'bitchat', channelKey: 'topic:nostr' })
})
