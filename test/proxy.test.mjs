import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-websearch-proxy-test-'))
import {
  createProviderHandler,
  normalizeProxyUrl,
  proxyFetchFor,
  resetProxyTransport,
  transportForProxy,
} from '../index.mjs'

test('accepts http, https and socks proxy URLs', () => {
  assert.equal(normalizeProxyUrl(''), '')
  assert.equal(normalizeProxyUrl('   '), '')
  assert.equal(normalizeProxyUrl('http://127.0.0.1:3128'), 'http://127.0.0.1:3128/')
  assert.equal(normalizeProxyUrl(' https://proxy.example:8443 '), 'https://proxy.example:8443/')
  assert.equal(normalizeProxyUrl('socks5://user:pass@127.0.0.1:1080'), 'socks5://user:pass@127.0.0.1:1080')
  assert.equal(normalizeProxyUrl('socks://127.0.0.1:1080'), 'socks://127.0.0.1:1080')
  // socks5h resolves names at the proxy, which is what undici's socks5 already does.
  assert.equal(normalizeProxyUrl('socks5h://127.0.0.1:1080'), 'socks5://127.0.0.1:1080')
})

test('rejects a malformed or unsupported proxy URL', () => {
  for (const bad of ['socks4://127.0.0.1:1080', 'ftp://127.0.0.1:21', '127.0.0.1:1080', 'http://']) {
    assert.throws(() => normalizeProxyUrl(bad), error => error.code === 'proxy-invalid', bad)
  }
})

test('routes requests through the proxy dispatcher', async () => {
  resetProxyTransport()
  const calls = []
  let agentUrl
  const fakeUndici = {
    ProxyAgent: class {
      constructor(url) { agentUrl = url }
      destroy() { return Promise.resolve() }
    },
    fetch: async (input, init) => {
      calls.push([input, init])
      return new Response('ok', { status: 200 })
    },
  }
  const fetchFn = proxyFetchFor('http://127.0.0.1:3128', { loadUndici: async () => fakeUndici })
  const response = await fetchFn('https://api.example.com/search', { method: 'POST', body: '{}' })
  assert.equal(await response.text(), 'ok')
  assert.equal(agentUrl, 'http://127.0.0.1:3128/')
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], 'https://api.example.com/search')
  assert.equal(calls[0][1].method, 'POST')
  assert.ok(calls[0][1].dispatcher, 'a dispatcher is attached')
  // Same URL reuses the cached transport; the agent is not built twice.
  const again = proxyFetchFor('http://127.0.0.1:3128', { loadUndici: async () => fakeUndici })
  assert.equal(again, fetchFn)
  resetProxyTransport()
})

test('transportForProxy is absent when the proxy is off', async () => {
  assert.equal(transportForProxy({ useProxy: false, proxyUrl: 'http://127.0.0.1:3128' }), undefined)
  assert.equal(transportForProxy({ useProxy: true, proxyUrl: '' }), undefined)
  assert.equal(transportForProxy(undefined), undefined)
  const broken = transportForProxy({ useProxy: true, proxyUrl: 'socks4://127.0.0.1:1080' })
  await assert.rejects(broken.fetchFn('http://example.com'), error => error.code === 'WEB_PROVIDER_ERROR')
})

function fakeSettings(initial = {}) {
  const state = { providers: [], useProxy: false, proxyUrl: '', ...initial }
  return {
    state,
    describe: () => [{
      ns: 'dsh-websearch',
      value: {
        providers: state.providers.map(provider => ({ ...provider })),
        useProxy: state.useProxy,
        proxyUrl: state.proxyUrl,
      },
    }],
    update: async (_ns, patch) => { Object.assign(state, patch) },
  }
}

function callHandler(handler, {
  method = 'POST',
  url = '/__ws/providers',
  body = {},
  headers = { 'content-type': 'application/json' },
} = {}) {
  const response = { status: 0, payload: null, writeHead(code) { this.status = code }, end(text) { this.payload = JSON.parse(text) } }
  const request = {
    method,
    url,
    headers,
    async *[Symbol.asyncIterator]() {
      if (method === 'POST') yield Buffer.from(JSON.stringify(body))
    },
  }
  return handler(request, response).then(() => response)
}

test('the handler stores the proxy and reports it in state', async () => {
  const settings = fakeSettings()
  const handler = createProviderHandler(settings)
  const saved = await callHandler(handler, { body: { action: 'proxy', useProxy: true, proxyUrl: ' socks5h://127.0.0.1:1080 ' } })
  assert.equal(saved.status, 200)
  assert.equal(settings.state.useProxy, true)
  assert.equal(settings.state.proxyUrl, 'socks5://127.0.0.1:1080')
  assert.equal(saved.payload.useProxy, true)
  assert.equal(saved.payload.proxyUrl, 'socks5://127.0.0.1:1080')

  const state = await callHandler(handler, { method: 'GET', url: '/__ws/state' })
  assert.equal(state.status, 200)
  assert.equal(state.payload.useProxy, true)
  assert.equal(state.payload.proxyUrl, 'socks5://127.0.0.1:1080')
})

test('the handler rejects enabling a proxy without a URL', async () => {
  const settings = fakeSettings()
  const handler = createProviderHandler(settings)
  const response = await callHandler(handler, { body: { action: 'proxy', useProxy: true, proxyUrl: '' } })
  assert.equal(response.status, 400)
  assert.equal(response.payload.code, 'proxy-url-required')
  assert.equal(settings.state.useProxy, false)
})

test('the handler rejects an unsupported proxy URL', async () => {
  const settings = fakeSettings()
  const handler = createProviderHandler(settings)
  const response = await callHandler(handler, { body: { action: 'proxy', useProxy: true, proxyUrl: 'socks4://127.0.0.1:1080' } })
  assert.equal(response.status, 400)
  assert.equal(response.payload.code, 'proxy-invalid')
  assert.equal(settings.state.proxyUrl, '')
})
