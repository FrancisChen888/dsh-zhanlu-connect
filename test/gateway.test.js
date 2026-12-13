/**
 * 网关客户端单元测试（网络错误归类与探测）。
 *
 * @module dsh-zhanlu-connect/test/gateway
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { ZhanluGatewayClient, summarize } from '../src/gateway.js'

test('probe: undici cause 包装的网络失败归类为不可达并给出内网指引', async () => {
  const fetchImpl = () => {
    const error = new TypeError('fetch failed')
    error.cause = { code: 'ENOTFOUND' }
    throw error
  }
  const client = new ZhanluGatewayClient({
    baseURL: 'http://rdcloud.example/aigateway',
    resolveApiKey: async () => 'sk-test',
    probeTimeoutMs: 200,
    retries: 0,
    fetchImpl,
  })
  const probe = await client.probe()
  assert.equal(probe.reachable, false)
  assert.equal(probe.unreachable, true)
  assert.ok(probe.reason.includes('内网服务'), '不可达原因应包含内网指引而不是原始 fetch failed')
})

test('probe: 顶层 code 的网络失败同样归类为不可达', async () => {
  const fetchImpl = () => {
    const error = new Error('connect ECONNREFUSED 1.2.3.4:80')
    error.code = 'ECONNREFUSED'
    throw error
  }
  const client = new ZhanluGatewayClient({
    baseURL: 'http://rdcloud.example/aigateway',
    resolveApiKey: async () => 'sk-test',
    probeTimeoutMs: 200,
    retries: 0,
    fetchImpl,
  })
  const probe = await client.probe()
  assert.equal(probe.reachable, false)
  assert.equal(probe.unreachable, true)
})

test('probe: HTTP 4xx 不算不可达（重试无意义）', async () => {
  const fetchImpl = async () => ({ ok: false, status: 403, text: async () => 'forbidden', json: async () => ({}) })
  const client = new ZhanluGatewayClient({
    baseURL: 'http://rdcloud.example/aigateway',
    resolveApiKey: async () => 'sk-test',
    probeTimeoutMs: 200,
    retries: 0,
    fetchImpl,
  })
  const probe = await client.probe()
  assert.equal(probe.reachable, false)
  assert.equal(probe.unreachable, false, 'HTTP 失败不标记 unreachable')
  assert.ok(probe.reason.includes('403'))
})

test('listModelIds: 返回网关原始 id（去重由 toModelInfos 负责）', async () => {
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ data: [{ id: 'zhanlu/a' }, { id: 'zhanlu/b' }, {}, { id: 'zhanlu/a' }] }),
  })
  const client = new ZhanluGatewayClient({
    baseURL: 'http://x/y',
    resolveApiKey: async () => 'sk-test',
    fetchImpl,
  })
  assert.deepEqual(await client.listModelIds(), ['zhanlu/a', 'zhanlu/b', 'zhanlu/a'])
})

test('summarize: 响应体压成一行短摘要', () => {
  assert.equal(summarize(''), '')
  assert.equal(summarize('line1\nline2  x'.repeat(50)).length <= 210, true)
})

// ---- 2026-12-13 实测：移动云 aigateway 整段 502（nginx 反代活着、上游死了） ----

const BAD_GATEWAY_HTML = '<html> <head><title>502 Bad Gateway</title></head> <body><center><h1>502 Bad Gateway</h1></center><hr><center>nginx/1.26.3</center></body> </html>'

test('目录请求: 502 按上游故障重试一次，且错误信息不夹带 HTML', async () => {
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    return new Response(BAD_GATEWAY_HTML, { status: 502, headers: { server: 'nginx/1.26.3' } })
  }
  const client = new ZhanluGatewayClient({
    baseURL: 'https://ecloud.example/api/query/aigateway',
    resolveApiKey: async () => 'sk-test',
    retries: 1,
    breakerThreshold: 99,
    fetchImpl,
  })
  await assert.rejects(
    () => client.listModelIds(),
    (error) => error.upstreamDown === true
      && error.status === 502
      && !error.message.includes('<html>')
      && error.message.includes('nginx'),
  )
  assert.equal(calls, 2, '502 属于可重试故障，应追加一次尝试')
})

test('熔断: 连续上游故障后冷却期内直接失败，不再发请求', async () => {
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    return new Response('', { status: 503 })
  }
  const client = new ZhanluGatewayClient({
    baseURL: 'https://ecloud.example/api/query/aigateway',
    resolveApiKey: async () => 'sk-test',
    retries: 0,
    breakerThreshold: 3,
    breakerCooldownMs: 60_000,
    fetchImpl,
  })
  for (let i = 0; i < 3; i += 1) {
    await assert.rejects(() => client.listModelIds(), (error) => error.upstreamDown === true)
  }
  assert.equal(calls, 3)
  assert.equal(client.breakerOpen, true)
  await assert.rejects(
    () => client.listModelIds(),
    (error) => error.upstreamDown === true && error.retryAfterMs > 0 && error.message.includes('上游不可用'),
  )
  assert.equal(calls, 3, '熔断期内不能再打网关')
})

test('401 属于凭据错误：不重试、不触发熔断', async () => {
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    return new Response(JSON.stringify({ error: { message: 'Virtual Key expected' } }), { status: 401 })
  }
  const client = new ZhanluGatewayClient({
    baseURL: 'https://ecloud.example/api/query/aigateway',
    resolveApiKey: async () => 'session-token',
    retries: 2,
    fetchImpl,
  })
  await assert.rejects(() => client.listModelIds(), (error) => error.status === 401 && error.upstreamDown !== true)
  assert.equal(calls, 1, '凭据类错误重试没有意义')
  assert.equal(client.breakerOpen, false)
})
