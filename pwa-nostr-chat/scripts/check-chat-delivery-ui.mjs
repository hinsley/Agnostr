// Run against a local production preview: node scripts/check-chat-delivery-ui.mjs http://127.0.0.1:4173/
// Disposable browser profile and local mock relay only.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateSecretKey, getPublicKey, finalizeEvent } from 'nostr-tools'
import { createGenesisGroupStateV2, buildV2ChatTemplate, getV2ChannelTag, parseV2ChatEvent } from '../src/lib/secureGroupV2.ts'

const base = new URL(process.argv.find(arg => /^https?:/.test(arg)) || 'http://127.0.0.1:4173/')
assert.equal(base.hostname, '127.0.0.1')
const tmp = mkdtempSync(join(tmpdir(),'agnostr-delivery-test-'))
const port = Number(process.env.CDP_PORT || 9531)
const chrome = spawn(process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
  '--headless','--disable-gpu','--no-first-run','--no-default-browser-check','--disable-background-networking',
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--no-proxy-server','--window-size=1200,960',
  '--remote-debugging-port='+port,'--user-data-dir='+tmp,'about:blank'],{stdio:'ignore'})
const sleep = ms => new Promise(r=>setTimeout(r,ms))
const peer = { mode:'local',secretKey:generateSecretKey() }
peer.pubkey = getPublicKey(peer.secretKey)
let ws
try {
  let target
  for (let i=0;i<100&&!target;i++) {
    try { target=(await (await fetch('http://127.0.0.1:'+port+'/json/list')).json()).find(x=>x.type==='page') } catch {}
    if (!target) await sleep(80)
  }
  assert.ok(target,'Chrome did not start')
  ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((ok,err)=>{ws.onopen=ok;ws.onerror=err})
  const pending = new Map(); let id=0
  ws.onmessage = e => { const d=JSON.parse(e.data); if(pending.has(d.id)){pending.get(d.id)(d);pending.delete(d.id)} }
  const cdp = (method,params={}) => new Promise((ok,err)=>{
    const n=++id; pending.set(n,d=>d.error?err(Error(d.error.message)):ok(d.result));ws.send(JSON.stringify({id:n,method,params}))
  })
  const run = async (fn,arg) => {
    const r=await cdp('Runtime.evaluate',{expression:'('+fn+')('+JSON.stringify(arg)+')',awaitPromise:true,returnByValue:true})
    if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description||r.exceptionDetails.text)
    return r.result.value
  }
  const wait = async (fn,arg) => {
    for(let i=0;i<100;i++) {const result=await run(fn,arg);if(result)return result;await sleep(100)}
    throw Error('Timeout: '+fn+' | '+await run(()=>document.body.innerText.slice(-1500)))
  }
  const grouped = process.argv.includes('--group')
  const kind = grouped ? 9 : 20000
  const local = generateSecretKey()
  const {state,epochSecretB64} = createGenesisGroupStateV2({
    id:'delivery-fixture', name:'Delivery fixture', founderPubkey:peer.pubkey,
  })
  state.members.push({pubkey:getPublicKey(local),roleId:'member',joinedEpoch:1,joinedAt:state.createdAt})
  const setup = ({localSecret, grouped, kind, founder, state, epochSecretB64}) => {
    const originalFetch = window.fetch
    window.fetch = (url, init) => {
      if (init?.method === 'PUT' && String(url).endsWith('/upload')) {
        sessionStorage.setItem('uploads', String(Number(sessionStorage.getItem('uploads')) + 1))
        return Promise.resolve(Response.json({ url: 'https://media.example.com/image.png' }))
      }
      return originalFetch(url, init)
    }
    window.sockets = []
    window.attempts = []
    window.acks = []
    window.recovery = sessionStorage.getItem('test-outbox-recovery') === '1'
    window.hold = !window.recovery
    window.WebSocket = class extends EventTarget {
      static OPEN=1; static CONNECTING=0; static CLOSED=3
      constructor(url) {
        super()
        this.url=url
        this.readyState=0
        this.reqs={}
        window.sockets.push(this)
        queueMicrotask(() => { this.readyState=1; this.dispatchEvent(new Event('open')) })
      }
      frame(frame) { this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify(frame)})) }
      send(raw) {
        const [cmd, event, ...filters] = JSON.parse(raw)
        if (cmd === 'REQ') {
          this.reqs[event]=filters
          queueMicrotask(() => this.frame(['EOSE', event]))
        }
        if (cmd === 'CLOSE') delete this.reqs[event]
        if (cmd !== 'EVENT') return
        if (event.kind === kind) window.attempts.push(event)
        if (event.kind === kind && window.hold && event.id === window.attempts[0].id) {
          window.acks.push({socket:this,event})
        } else queueMicrotask(() => this.frame(['OK',event.id,true,'']))
      }
      close() { this.readyState=3 }
    }
    if(sessionStorage.getItem('seeded')) return
    sessionStorage.setItem('seeded','1')
    localStorage.setItem('agnostr:v2:settings',JSON.stringify({bitchatEnabled:true}))
    localStorage.setItem('agnostr:v2:device_seed',localSecret)
    localStorage.setItem('agnostr:v2:active_geohash','9q')
    if (grouped) localStorage.setItem('agnostr:v2:servers',JSON.stringify([{
      id:'delivery-fixture',kind:'virtual',name:'Delivery fixture',description:'',icon:'D',accentColor:'#4caf50',
      encrypted:true,protocolVersion:2,v2State:state,v2Epoch:1,v2EpochSecretB64:epochSecretB64,founderPubkey:founder,relays:['wss://relay.example.com'],channels:[{id:'general',name:'general'}],
      moderators:[],bannedPubkeys:[],rev:1,joinedAt:Date.now(),lastActiveChannelId:'general',unreadCount:0,mentionCount:0,
    }]))
  }
  await cdp('Page.enable')
  await cdp('Page.addScriptToEvaluateOnNewDocument',{source:'('+setup+')('+JSON.stringify({
    localSecret:Buffer.from(local).toString('hex'), grouped, kind, founder:peer.pubkey, state, epochSecretB64,
  })+')'})
  if(process.argv.includes('--mobile')) {
    await cdp('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true})
    await cdp('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1})
  }
  base.hash=grouped?'group/delivery-fixture/general':'9q'
  await cdp('Page.navigate',{url:base.href})
  await wait(()=>!!document.querySelector('.ag-composer-bar textarea') ||
    [...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='Open Chat'))
  await run(()=>[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='Open Chat')?.click())
  await wait(()=>!!document.querySelector('.ag-composer-bar textarea'))
  if (grouped) {
    await wait(tag=>window.sockets.some(s=>Object.values(s.reqs).some(filters=>filters.some(f=>f['#t']?.includes(tag)))),
      getV2ChannelTag(epochSecretB64,'general'))
  }
  const enter = async content => {
    await run(text=>{
      const t=document.querySelector('.ag-composer-bar textarea')
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(t,text)
      t.dispatchEvent(new Event('input',{bubbles:true}))
    },content)
  }
  const send = async content => {
    await enter(content)
    await run(()=>document.querySelector('[aria-label="Send message"]').click())
  }
  await send('first outbound')
  const first=await wait(()=>window.attempts[0])
  await send('second outbound')
  assert.equal(await run(id=>window.attempts.some(e=>e.id!==id),first.id),false)
  // Insert a peer event between wire timestamps, not just between ACKs.
  while(Math.floor(Date.now()/1000)<=first.created_at) await sleep(30)
  const inbound=finalizeEvent(grouped ? await buildV2ChatTemplate({
    groupId:state.id,epoch:1,epochSecretB64,channelId:'general',content:'peer arrived while queued',nickname:'Fixture',
  }) : {kind,content:'peer arrived while queued',
    tags:[['g','9q'],['n','Fixture']],created_at:Math.floor(Date.now()/1000)},peer.secretKey)
  await run(event=>{
    for(const s of window.sockets)for(const [id,filters] of Object.entries(s.reqs))
      if(filters.some(f=>f.kinds?.includes(event.kind)&&(event.kind===9?f['#t']?.includes(event.tags.find(t=>t[0]==='t')[1]):f['#g']?.includes('9q'))))s.frame(['EVENT',id,event])
  },inbound)
  await wait(()=>document.querySelector('.ag-msg-row') && document.body.innerText.includes('peer arrived while queued'))
  while(Math.floor(Date.now()/1000)<=inbound.created_at) await sleep(30)
  await run(()=>{
    window.hold=false
    for(const {socket,event} of window.acks.splice(0))socket.frame(['OK',event.id,false,'blocked: test rejection'])
  })
  const second=await wait(id=>window.attempts.find(e=>e.id!==id),first.id)
  assert.ok(second.created_at>inbound.created_at)
  await wait(()=>!!document.querySelector('.ag-msg-row button[aria-label="Retry sending message"]') &&
    !!document.querySelector('.ag-toast button.ag-msg-retry'))
  const rowOrder=()=>run(()=>[...document.querySelectorAll('.ag-msg-row .ag-msg-rich')].map(r=>r.textContent.trim()))
  assert.deepEqual((await rowOrder()).filter(s=>/outbound|peer arrived/.test(s)),['peer arrived while queued','second outbound','first outbound'])
  await run(()=>document.querySelector('.ag-toast button.ag-msg-retry').click())
  await wait(()=>!document.querySelector('.ag-msg-row button[aria-label="Retry sending message"]') &&
    [...document.querySelectorAll('.ag-msg-row')].some(r=>r.textContent.includes('first outbound')&&r.querySelector('.ag-msg-delivery.sent')))
  assert.equal(await run(()=>document.querySelector('.ag-composer-bar textarea').value),'','the failed row must not create a second draft')
  const ids=await run(()=>[...new Set(window.attempts.map(e=>e.id))])
  assert.deepEqual(ids,[first.id,second.id])
  const outbound = await Promise.all([first,second].map(async ev => grouped ?
    (await parseV2ChatEvent(ev,{state,channelId:'general',ownPubkeys:new Set()}))?.content : ev.content))
  assert.deepEqual(outbound,['first outbound','second outbound'])
  assert.deepEqual((await rowOrder()).filter(s=>/outbound|peer arrived/.test(s)),['first outbound','peer arrived while queued','second outbound'])
  await enter('for later')
  await run(()=>document.querySelector('[aria-label="Outbox and schedule"]').click())
  await wait(()=>document.querySelector('.ag-outbox[open] button[type="submit"]') !== null)
  await run(()=>document.querySelector('.ag-outbox button[type="submit"]').click())
  await wait(()=>document.querySelector('.ag-outbox-btn span')?.textContent==='1')
  await run(()=>{
    window.attempts=[]
    window.hold=true
    sessionStorage.setItem('test-outbox-recovery','1')
  })
  await run(async () => {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 32
    const blob = await new Promise(resolve => canvas.toBlob(resolve))
    const data = new DataTransfer()
    data.items.add(new File([blob], 'fixture.png', { type: 'image/png' }))
    const input = document.querySelector('.ag-composer-inner input[type="file"][accept^="image/png"]')
    input.files = data.files
    input.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await wait(()=>!!document.querySelector('.ag-composer-img-name'))
  await send('lost ack before restart')
  const beforeRestart=await wait(()=>window.attempts[0])
  const uploads = await run(()=>Number(sessionStorage.getItem('uploads')))
  assert.ok(uploads > 0)
  if (grouped) {
    const parsed = await parseV2ChatEvent(beforeRestart,{state,channelId:'general',ownPubkeys:new Set()})
    assert.equal(parsed?.imageAttachment?.url,'https://media.example.com/image.png')
  } else {
    assert.ok(beforeRestart.tags.some(t=>t[0]==='imeta'))
  }
  if (process.argv.includes('--wipe')) {
    // Add an inactive test account with an opaque record that the active account cannot decrypt.
    await run(async owner=>{
      const profiles=JSON.parse(localStorage.getItem('agnostr:v3:profiles')||'[]')
      profiles.push({id:owner,pubkey:owner,nickname:'OutboxFixture'})
      localStorage.setItem('agnostr:v3:profiles',JSON.stringify(profiles))
      const key=await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt'])
      await new Promise((resolve,reject)=>{
        const req=indexedDB.open('agnostr-chat-outbox')
        req.onerror=()=>reject(req.error)
        req.onsuccess=()=>{
          const db=req.result
          const tx=db.transaction(['jobs','keys'],'readwrite')
          tx.objectStore('jobs').put({owner,id:'inactive'})
          tx.objectStore('keys').put(key,owner)
          tx.oncomplete=()=>{db.close();resolve()}
          tx.onabort=()=>reject(tx.error)
        }
      })
    },getPublicKey(generateSecretKey()))
  }
  await cdp('Page.reload',{ignoreCache:true})
  await sleep(200)
  const afterRestart=await wait(()=>window.recovery && window.attempts[0])
  assert.equal(await run(()=>Number(sessionStorage.getItem('uploads'))),uploads,'replay must not upload again')
  assert.deepEqual(afterRestart,beforeRestart,'reload must replay the same signature, ciphertext and event ID')
  await wait(()=>document.querySelector('.ag-outbox-btn span')?.textContent==='1')
  await run(()=>document.querySelector('[aria-label="Outbox and schedule"]').click())
  await wait(()=>document.querySelector('.ag-outbox li')?.textContent.includes('for later'))
  await run(()=>[...document.querySelectorAll('.ag-outbox li button')].find(b=>b.textContent==='Cancel').click())
  await wait(()=>!document.querySelector('.ag-outbox-btn span'))
  await run(()=>document.querySelector('[aria-label="Close outbox"]').click())
  assert.equal(await run(id=>window.attempts.some(e=>e.id!==id),beforeRestart.id),false)
  if (process.argv.includes('--wipe')) {
    const outboxSize = () => new Promise((resolve,reject) => {
      const req = indexedDB.open('agnostr-chat-outbox')
      req.onerror = () => reject(req.error)
      req.onsuccess = () => {
        const db = req.result
        const tx = db.transaction(['keys','jobs'])
        const keys = tx.objectStore('keys').count()
        const jobs = tx.objectStore('jobs').count()
        tx.oncomplete = () => {
          db.close()
          resolve([keys.result, jobs.result])
        }
      }
    })
    await enter('scheduled before wipe')
    await run(()=>document.querySelector('[aria-label="Outbox and schedule"]').click())
    await wait(()=>document.querySelector('.ag-outbox[open] button[type="submit"]') !== null)
    await run(()=>document.querySelector('.ag-outbox button[type="submit"]').click())
    await wait(()=>document.querySelector('.ag-outbox-btn span')?.textContent==='1')
    assert.deepEqual(await run(outboxSize),[2,2])
    await run(()=>document.querySelector('[aria-label="Settings"]').click())
    await wait(()=>!!document.querySelector('.ag-set-nav-list'))
    await run(()=>[...document.querySelectorAll('.ag-set-nav-list button')].find(b=>b.textContent.includes('Profile & Keys')).click())
    await wait(()=>!!document.querySelector('[aria-label^="Remove profile "]'))
    await run(()=>document.querySelector('[aria-label^="Remove profile "]').click())
    await wait(()=>!!document.querySelector('.ag-delete-profile-modal input[type=checkbox]'))
    await run(()=>document.querySelector('.ag-delete-profile-modal input[type=checkbox]').click())
    await run(()=>document.querySelector('.ag-delete-profile-modal .ag-rotate-confirm-danger-btn').click())
    await wait(()=>!document.querySelector('[aria-label^="Remove profile "]'))
    assert.deepEqual(await run(outboxSize),[1,1])
    assert.equal(await run(()=>document.querySelector('.ag-outbox-btn span')?.textContent),'1')
    console.log('Deleting an inactive test profile removed its saved jobs and key without disturbing the active profile.')
    await run(()=>[...document.querySelectorAll('.ag-set-nav-list button')].find(b=>b.textContent.includes('Network & App')).click())
    await wait(()=>!!document.querySelector('.ag-panic-btn'))
    await run(()=>document.querySelector('.ag-panic-btn').dispatchEvent(new KeyboardEvent('keydown',{bubbles:true,key:'Enter'})))
    await wait(old=>localStorage.getItem('agnostr:v2:device_seed')!==old,Buffer.from(local).toString('hex'))
    for(let i=0;i<20 && (await run(outboxSize)).some(Boolean);i++) await sleep(100)
    assert.deepEqual(await run(outboxSize),[0,0])
    console.log('Panic wipe removed both the pending job and encryption key from the disposable test profile.')
  }
  console.log('Chat delivery UI: chronological wire order, retry, signed photo replay after reload, scheduled cancellation.',process.argv.includes('--mobile')?'mobile':'desktop',grouped?'group':'Bitchat')
} finally {
  ws?.close()
  chrome.kill()
  await sleep(300)
  rmSync(tmp,{recursive:true,force:true})
}
