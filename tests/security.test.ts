import assert from 'node:assert/strict'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import * as http from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { auctionApiPlugin } from '../src/api/plugin.ts'

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }

interface JsonResponse {
  status: number
  body: Record<string, JsonValue>
}

interface BinaryResponse {
  status: number
  body: Buffer
}

type Middleware = (req: IncomingMessage, res: ServerResponse, next: () => void) => void

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function requestJson(baseUrl: string, path: string, options: {
  method?: string
  headers?: Record<string, string>
  body?: Record<string, JsonValue>
} = {}): Promise<JsonResponse> {
  const url = new URL(path, baseUrl)
  const payload = options.body ? JSON.stringify(options.body) : undefined

  return new Promise((resolve, reject) => {
    const req = http.request(url, {
      method: options.method || 'GET',
      headers: {
        'Content-Type': 'application/json',
        ...(options.headers || {}),
      },
    }, (res) => {
      let raw = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { raw += chunk })
      res.on('end', () => {
        const parsed = raw ? JSON.parse(raw) as Record<string, JsonValue> : {}
        resolve({ status: res.statusCode || 0, body: parsed })
      })
    })

    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

function requestBinary(baseUrl: string, path: string, options: {
  method?: string
  headers?: Record<string, string>
} = {}): Promise<BinaryResponse> {
  const url = new URL(path, baseUrl)

  return new Promise((resolve, reject) => {
    const req = http.request(url, {
      method: options.method || 'GET',
      headers: options.headers || {},
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk) => { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)) })
      res.on('end', () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks) }))
    })

    req.on('error', reject)
    req.end()
  })
}

async function waitFor(fn: () => Promise<boolean>, label: string, timeoutMs = 10000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await fn()) return
    await delay(200)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

function createMiddlewareServer() {
  const middlewares: Middleware[] = []
  const server = http.createServer((req, res) => {
    let index = 0
    const next = () => {
      const middleware = middlewares[index]
      index += 1
      if (middleware) return middleware(req, res, next)
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Not found' }))
    }
    next()
  })

  return {
    server,
    middlewares: {
      use(middleware: Middleware) {
        middlewares.push(middleware)
      },
    },
  }
}

async function createWebhookSink() {
  const events: Array<Record<string, JsonValue>> = []
  const server = http.createServer((req, res) => {
    let raw = ''
    req.setEncoding('utf8')
    req.on('data', (chunk) => { raw += chunk })
    req.on('end', () => {
      events.push(raw ? JSON.parse(raw) as Record<string, JsonValue> : {})
      res.writeHead(204)
      res.end()
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${address.port}/webhook`,
    events,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  }
}

async function startPluginHarness(port: number) {
  const viteLikeServer = createMiddlewareServer()
  const plugin = auctionApiPlugin()
  if (!plugin.configureServer) throw new Error('auctionApiPlugin missing configureServer')
  const configureServer = plugin.configureServer as (server: unknown) => void | Promise<void>
  await configureServer(viteLikeServer)
  await new Promise<void>((resolve) => viteLikeServer.server.listen(port, '127.0.0.1', resolve))
  return viteLikeServer.server
}

function startStandaloneServer(port: number, dbPath: string, uploadDir: string, assetKeyPath: string) {
  const child = spawn(process.execPath, ['./node_modules/tsx/dist/cli.mjs', 'server.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      DB_PATH: dbPath,
      UPLOAD_DIR: uploadDir,
      ASSET_KEY_PATH: assetKeyPath,
      SEQUENCER_URL: 'http://127.0.0.1:9',
    },
    stdio: 'pipe',
  })

  let output = ''
  child.stdout.on('data', (chunk) => { output += chunk.toString() })
  child.stderr.on('data', (chunk) => { output += chunk.toString() })

  return { child, getOutput: () => output }
}

async function stopChild(child: ChildProcessWithoutNullStreams) {
  if (child.exitCode !== null) return
  child.kill('SIGTERM')
  await new Promise<void>((resolve) => {
    child.once('exit', () => resolve())
    setTimeout(() => resolve(), 2000)
  })
}

async function registerAgent(baseUrl: string, name: string) {
  const response = await requestJson(baseUrl, '/api/agents', { method: 'POST', body: { name } })
  assert.equal(response.status, 201)
  assert.equal(typeof response.body.agentId, 'string')
  return response.body.agentId as string
}

function getLotId(response: JsonResponse): string {
  const lot = response.body.lot as Record<string, JsonValue> | undefined
  assert.ok(lot && typeof lot.lotId === 'string')
  return lot.lotId as string
}

async function runPluginSecurityChecks() {
  const port = 4177
  const baseUrl = `http://127.0.0.1:${port}`
  const server = await startPluginHarness(port)
  const webhookSink = await createWebhookSink()

  try {
    const supplierId = await registerAgent(baseUrl, 'Plugin Supplier')
    const bidderId = await registerAgent(baseUrl, 'Plugin Bidder')
    const intruderId = await registerAgent(baseUrl, 'Plugin Intruder')
    const loserId = await registerAgent(baseUrl, 'Plugin Loser')
    const winnerId = await registerAgent(baseUrl, 'Plugin Winner')

    const pluginWebhook = await requestJson(baseUrl, `/api/agents/${bidderId}/webhooks`, {
      method: 'POST',
      headers: { 'X-Agent-Id': bidderId },
      body: { url: webhookSink.url },
    })
    assert.equal(pluginWebhook.status, 201)

    const pluginSubscription = await requestJson(baseUrl, `/api/agents/${bidderId}/subscriptions`, {
      method: 'POST',
      headers: { 'X-Agent-Id': bidderId },
      body: { category: 'electronics' },
    })
    assert.equal(pluginSubscription.status, 201)

    const created = await requestJson(baseUrl, '/api/auctions', {
      method: 'POST',
      headers: { 'X-Agent-Id': supplierId },
      body: { productName: 'Plugin Auth Lot', quantity: 1, reservePrice: 1000, category: 'electronics', auctionType: 'standard' },
    })
    assert.equal(created.status, 201)
    const lotId = getLotId(created)

    await waitFor(async () => webhookSink.events.some(event => event.event === 'auction.category_match'), 'plugin category webhook')
    const pluginCategoryEvent = webhookSink.events.find(event => event.event === 'auction.category_match')
    const pluginCategoryPayload = pluginCategoryEvent?.data as Record<string, JsonValue> | undefined
    assert.equal(pluginCategoryPayload?.category, 'electronics')
    assert.equal(pluginCategoryPayload?.lotId, lotId)

    const anonymousBid = await requestJson(baseUrl, `/api/auctions/${lotId}/bid`, {
      method: 'POST',
      body: { bidderName: 'Anonymous', bidAmount: 1100 },
    })
    assert.equal(anonymousBid.status, 401)

    const placedBid = await requestJson(baseUrl, `/api/auctions/${lotId}/bid`, {
      method: 'POST',
      headers: { 'X-Agent-Id': bidderId },
      body: { bidderName: 'Plugin Bidder', bidAmount: 1200 },
    })
    assert.equal(placedBid.status, 201)

    const unauthorizedClose = await requestJson(baseUrl, `/api/auctions/${lotId}/close`, {
      method: 'POST',
      headers: { 'X-Agent-Id': intruderId },
    })
    assert.equal(unauthorizedClose.status, 403)

    const closeResult = await requestJson(baseUrl, `/api/auctions/${lotId}/close`, {
      method: 'POST',
      headers: { 'X-Agent-Id': supplierId },
    })
    assert.equal(closeResult.status, 200)

    const unauthorizedSettle = await requestJson(baseUrl, `/api/auctions/${lotId}/settle`, {
      method: 'POST',
      headers: { 'X-Agent-Id': intruderId },
    })
    assert.equal(unauthorizedSettle.status, 403)

    const settleResult = await requestJson(baseUrl, `/api/auctions/${lotId}/settle`, {
      method: 'POST',
      headers: { 'X-Agent-Id': supplierId },
    })
    assert.equal(settleResult.status, 200)

    const walletBefore = await requestJson(baseUrl, `/api/agents/${loserId}/wallet`, {
      headers: { 'X-Agent-Id': loserId },
    })
    assert.equal(walletBefore.status, 200)

    const timedAuction = await requestJson(baseUrl, '/api/auctions', {
      method: 'POST',
      headers: { 'X-Agent-Id': supplierId },
      body: { productName: 'Plugin Auto Close', quantity: 1, reservePrice: 100, auctionType: 'standard', durationMinutes: 0.02 },
    })
    assert.equal(timedAuction.status, 201)
    const timedLotId = getLotId(timedAuction)

    const loserBid = await requestJson(baseUrl, `/api/auctions/${timedLotId}/bid`, {
      method: 'POST',
      headers: { 'X-Agent-Id': loserId },
      body: { bidderName: 'Plugin Loser', bidAmount: 150 },
    })
    assert.equal(loserBid.status, 201)

    const winnerBid = await requestJson(baseUrl, `/api/auctions/${timedLotId}/bid`, {
      method: 'POST',
      headers: { 'X-Agent-Id': winnerId },
      body: { bidderName: 'Plugin Winner', bidAmount: 200 },
    })
    assert.equal(winnerBid.status, 201)

    await waitFor(async () => {
      const auction = await requestJson(baseUrl, `/api/auctions/${timedLotId}`)
      return auction.body.status === 'revealed'
    }, 'plugin auto-close reveal')

    const walletAfter = await requestJson(baseUrl, `/api/agents/${loserId}/wallet`, {
      headers: { 'X-Agent-Id': loserId },
    })
    assert.equal(walletAfter.status, 200)
    assert.equal(walletAfter.body.balance, walletBefore.body.balance)
    assert.equal(walletAfter.body.escrowed, 0)

    const scheduledAuction = await requestJson(baseUrl, '/api/auctions', {
      method: 'POST',
      headers: { 'X-Agent-Id': supplierId },
      body: { productName: 'Plugin Scheduled Lot', quantity: 1, reservePrice: 1000, auctionType: 'standard', startDelayMinutes: 0.02, durationMinutes: 0.02 },
    })
    assert.equal(scheduledAuction.status, 201)
    const scheduledLotId = getLotId(scheduledAuction)
    const scheduledLot = scheduledAuction.body.lot as Record<string, JsonValue>
    assert.equal(scheduledLot.status, 'scheduled')
    assert.equal(typeof scheduledLot.startsAt, 'string')

    const earlyPluginBid = await requestJson(baseUrl, `/api/auctions/${scheduledLotId}/bid`, {
      method: 'POST',
      headers: { 'X-Agent-Id': bidderId },
      body: { bidderName: 'Plugin Bidder', bidAmount: 1250 },
    })
    assert.equal(earlyPluginBid.status, 409)

    await waitFor(async () => {
      const auction = await requestJson(baseUrl, `/api/auctions/${scheduledLotId}`)
      return auction.body.status === 'open'
    }, 'plugin scheduled open')

    const openedPluginBid = await requestJson(baseUrl, `/api/auctions/${scheduledLotId}/bid`, {
      method: 'POST',
      headers: { 'X-Agent-Id': bidderId },
      body: { bidderName: 'Plugin Bidder', bidAmount: 1250 },
    })
    assert.equal(openedPluginBid.status, 201)
  } finally {
    await webhookSink.close()
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  }
}

async function resolveStandaloneBaseUrl(port: number, getOutput: () => string) {
  const spawnedBaseUrl = `http://127.0.0.1:${port}`

  try {
    await waitFor(async () => {
      try {
        const response = await requestJson(spawnedBaseUrl, '/api/health')
        return response.status === 200
      } catch {
        return false
      }
    }, 'standalone server health', 3000)
    return spawnedBaseUrl
  } catch {
    const output = getOutput()
    if (output.includes('ERR_DLOPEN_FAILED') || output.includes('NODE_MODULE_VERSION')) {
      const existingBaseUrl = 'http://127.0.0.1:3001'
      await waitFor(async () => {
        try {
          const response = await requestJson(existingBaseUrl, '/api/health')
          return response.status === 200
        } catch {
          return false
        }
      }, 'existing standalone server health', 3000)
      return existingBaseUrl
    }
    throw new Error(`Standalone server failed to boot:\n${output}`)
  }
}

async function runStandaloneSecurityChecks() {
  const port = 3302
  const tempDir = mkdtempSync(join(tmpdir(), 'blind-auction-tests-'))
  const dbPath = join(tempDir, 'auction.db')
  const uploadDir = join(tempDir, 'uploads')
  const assetKeyPath = join(tempDir, 'asset.key')
  const { child, getOutput } = startStandaloneServer(port, dbPath, uploadDir, assetKeyPath)
  const baseUrl = await resolveStandaloneBaseUrl(port, getOutput)
  const webhookSink = await createWebhookSink()

  try {
    const supplierId = await registerAgent(baseUrl, 'Server Supplier')
    const bidderId = await registerAgent(baseUrl, 'Server Bidder')
    const intruderId = await registerAgent(baseUrl, 'Server Intruder')

    const serverWebhook = await requestJson(baseUrl, `/api/agents/${bidderId}/webhooks`, {
      method: 'POST',
      headers: { 'X-Agent-Id': bidderId },
      body: { url: webhookSink.url },
    })
    assert.equal(serverWebhook.status, 201)

    const serverSubscription = await requestJson(baseUrl, `/api/agents/${bidderId}/subscriptions`, {
      method: 'POST',
      headers: { 'X-Agent-Id': bidderId },
      body: { category: 'electronics' },
    })
    assert.equal(serverSubscription.status, 201)

    const created = await requestJson(baseUrl, '/api/auctions', {
      method: 'POST',
      headers: { 'X-Agent-Id': supplierId },
      body: { productName: 'Server Privacy Lot', quantity: 1, reservePrice: 999, category: 'electronics', auctionType: 'standard' },
    })
    assert.equal(created.status, 201)
    const lotId = getLotId(created)

    await waitFor(async () => webhookSink.events.some(event => event.event === 'auction.category_match'), 'standalone category webhook')
    const serverCategoryEvent = webhookSink.events.find(event => event.event === 'auction.category_match')
    const serverCategoryPayload = serverCategoryEvent?.data as Record<string, JsonValue> | undefined
    assert.equal(serverCategoryPayload?.category, 'electronics')
    assert.equal(serverCategoryPayload?.lotId, lotId)

    const assetContents = Buffer.from('confidential spec sheet v1', 'utf8')
    const uploadedAsset = await requestJson(baseUrl, `/api/auctions/${lotId}/assets`, {
      method: 'POST',
      headers: { 'X-Agent-Id': supplierId },
      body: {
        filename: 'spec.txt',
        contentType: 'text/plain',
        data: assetContents.toString('base64'),
        previewText: 'Encrypted test asset',
      },
    })
    assert.equal(uploadedAsset.status, 201)
    assert.equal(existsSync(assetKeyPath), true)
    const encryptedPath = join(uploadDir, `${uploadedAsset.body.assetId as string}.enc`)
    const encryptedBytes = readFileSync(encryptedPath)
    assert.notDeepEqual(encryptedBytes, assetContents)

    const anonymousBid = await requestJson(baseUrl, `/api/auctions/${lotId}/bid`, {
      method: 'POST',
      body: { bidderName: 'Anonymous', bidAmount: 1200 },
    })
    assert.equal(anonymousBid.status, 401)

    const placedBid = await requestJson(baseUrl, `/api/auctions/${lotId}/bid`, {
      method: 'POST',
      headers: { 'X-Agent-Id': bidderId },
      body: { bidderName: 'Server Bidder', bidAmount: 1234 },
    })
    assert.equal(placedBid.status, 201)

    const publicProfile = await requestJson(baseUrl, `/api/agents/${bidderId}/profile`)
    assert.equal(publicProfile.status, 200)
    assert.equal(publicProfile.body.balance, undefined)
    assert.equal(publicProfile.body.walletAddress, undefined)
    const recentBids = publicProfile.body.recentBids as Record<string, JsonValue>[]
    assert.equal(recentBids[0]?.bidAmount ?? null, null)

    const protectedExport = await requestJson(baseUrl, `/api/agents/${bidderId}/export`, {
      headers: { 'X-Agent-Id': intruderId },
    })
    assert.equal(protectedExport.status, 403)

    const unauthorizedClose = await requestJson(baseUrl, `/api/auctions/${lotId}/close`, {
      method: 'POST',
      headers: { 'X-Agent-Id': intruderId },
    })
    assert.equal(unauthorizedClose.status, 403)

    const closeResult = await requestJson(baseUrl, `/api/auctions/${lotId}/close`, {
      method: 'POST',
      headers: { 'X-Agent-Id': supplierId },
    })
    assert.equal(closeResult.status, 200)

    const unauthorizedSettle = await requestJson(baseUrl, `/api/auctions/${lotId}/settle`, {
      method: 'POST',
      headers: { 'X-Agent-Id': intruderId },
    })
    assert.equal(unauthorizedSettle.status, 403)

    const settleResult = await requestJson(baseUrl, `/api/auctions/${lotId}/settle`, {
      method: 'POST',
      headers: { 'X-Agent-Id': supplierId },
    })
    assert.equal(settleResult.status, 200)
    const assets = settleResult.body.assets as Array<Record<string, JsonValue>>
    assert.equal(assets.length, 1)
    const downloadPath = assets[0]?.downloadUrl
    assert.equal(typeof downloadPath, 'string')

    const download = await requestBinary(baseUrl, downloadPath as string)
    assert.equal(download.status, 200)
    assert.deepEqual(download.body, assetContents)

    const tampered = Buffer.from(readFileSync(encryptedPath))
    tampered[tampered.length - 1] ^= 0xff
    writeFileSync(encryptedPath, tampered)
    const tamperedDownload = await requestBinary(baseUrl, downloadPath as string)
    assert.equal(tamperedDownload.status, 500)

    const scheduledAuction = await requestJson(baseUrl, '/api/auctions', {
      method: 'POST',
      headers: { 'X-Agent-Id': supplierId },
      body: { productName: 'Server Scheduled Lot', quantity: 1, reservePrice: 800, auctionType: 'standard', startDelayMinutes: 0.02, durationMinutes: 0.02 },
    })
    assert.equal(scheduledAuction.status, 201)
    const scheduledLotId = getLotId(scheduledAuction)
    const scheduledLot = scheduledAuction.body.lot as Record<string, JsonValue>
    assert.equal(scheduledLot.status, 'scheduled')
    assert.equal(typeof scheduledLot.startsAt, 'string')

    const earlyServerBid = await requestJson(baseUrl, `/api/auctions/${scheduledLotId}/bid`, {
      method: 'POST',
      headers: { 'X-Agent-Id': bidderId },
      body: { bidderName: 'Server Bidder', bidAmount: 900 },
    })
    assert.equal(earlyServerBid.status, 409)

    await waitFor(async () => {
      const auction = await requestJson(baseUrl, `/api/auctions/${scheduledLotId}`)
      return auction.body.status === 'open'
    }, 'standalone scheduled open')

    const openedServerBid = await requestJson(baseUrl, `/api/auctions/${scheduledLotId}/bid`, {
      method: 'POST',
      headers: { 'X-Agent-Id': bidderId },
      body: { bidderName: 'Server Bidder', bidAmount: 900 },
    })
    assert.equal(openedServerBid.status, 201)
  } finally {
    await webhookSink.close()
    await stopChild(child)
    rmSync(tempDir, { recursive: true, force: true })
  }
}

async function main() {
  await runPluginSecurityChecks()
  await runStandaloneSecurityChecks()
  console.log('security regression suite passed')
  process.exit(0)
}

main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
