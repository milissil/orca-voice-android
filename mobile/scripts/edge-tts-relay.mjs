#!/usr/bin/env node
/**
 * Zero-dependency Node 24 LAN Edge-TTS relay for Orca Android Voice Chat.
 * Listens on 0.0.0.0:1235 so unproxied phones on the same LAN can synthesize
 * Microsoft Edge neural voices (default zh-CN-XiaoyiNeural) through the desktop's network/proxy.
 *
 * Usage:
 *   node mobile/scripts/edge-tts-relay.mjs
 *
 * Endpoints:
 *   GET  /health
 *   POST /tts   JSON { "text": "...", "voice": "zh-CN-XiaoyiNeural", "rate": 1.0 } -> audio/mpeg
 *   GET  /tts?text=...&voice=...&rate=1.0 -> audio/mpeg
 */
import crypto from 'node:crypto'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import tls from 'node:tls'
import { URL } from 'node:url'
import {
  DEFAULT_EDGE_VOICE,
  EDGE_TTS_CHROMIUM_MAJOR,
  EDGE_TTS_OUTPUT_FORMAT,
  EDGE_TTS_SEC_MS_GEC_VERSION,
  EDGE_TTS_WSS_HOST,
  EDGE_TTS_WSS_PATH,
  EDGE_TTS_WSS_PORT,
  escapeSsmlText,
  formatEdgeTimestamp,
  formatProsodyRate,
  generateSecMsGecV2
} from './edge-tts-relay-protocol.mjs'

const DEFAULT_PORT = 1235
const DEFAULT_HOST = '0.0.0.0'
const MAX_TEXT_CHARS = 4000
const MAX_BODY_BYTES = 32 * 1024
const WS_TIMEOUT_MS = 18_000

function encodeWsFrame(opcode, payloadBuf) {
  const maskKey = crypto.randomBytes(4)
  const len = payloadBuf.length
  let header
  if (len < 126) {
    header = Buffer.alloc(6)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 0x80 | len
    maskKey.copy(header, 2)
  } else if (len < 65536) {
    header = Buffer.alloc(8)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 0x80 | 126
    header.writeUInt16BE(len, 2)
    maskKey.copy(header, 4)
  } else {
    header = Buffer.alloc(14)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 0x80 | 127
    header.writeBigUInt64BE(BigInt(len), 2)
    maskKey.copy(header, 10)
  }
  const masked = Buffer.allocUnsafe(len)
  for (let i = 0; i < len; i++) {
    masked[i] = payloadBuf[i] ^ maskKey[i & 3]
  }
  return Buffer.concat([header, masked])
}

const CONNECT_TIMEOUT_MS = 8_000

function openTlsSocket(targetHost, targetPort, signal) {
  const proxyRaw =
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    process.env.ALL_PROXY ||
    ''
  if (proxyRaw && /^https?:\/\//i.test(proxyRaw)) {
    return new Promise((resolve, reject) => {
      let settled = false
      const proxyUrl = new URL(proxyRaw)
      const proxyPort = Number(proxyUrl.port) || (proxyUrl.protocol === 'https:' ? 443 : 80)
      const rawSock = net.connect(proxyPort, proxyUrl.hostname)
      let tlsSock = null
      const finish = (err, sock) => {
        if (settled) {
          return
        }
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        if (err) {
          tlsSock?.destroy()
          rawSock.destroy()
          reject(err)
        } else {
          resolve(sock)
        }
      }
      const onAbort = () => finish(new Error('client_aborted'))
      signal?.addEventListener('abort', onAbort, { once: true })
      const timer = setTimeout(
        () => finish(Object.assign(new Error('proxy_connect_timeout'), { statusCode: 504 })),
        CONNECT_TIMEOUT_MS
      )
      const onErr = (err) => finish(err)
      rawSock.once('error', onErr)
      rawSock.once('connect', () => {
        const auth =
          proxyUrl.username || proxyUrl.password
            ? `Proxy-Authorization: Basic ${Buffer.from(`${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`).toString('base64')}\r\n`
            : ''
        rawSock.write(
          `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n${auth}\r\n`
        )
        let buf = Buffer.alloc(0)
        const onData = (chunk) => {
          buf = Buffer.concat([buf, chunk])
          const sep = buf.indexOf('\r\n\r\n')
          if (sep === -1) {
            return
          }
          rawSock.off('data', onData)
          rawSock.off('error', onErr)
          const head = buf.subarray(0, sep).toString('latin1')
          if (!/^HTTP\/1\.[01]\s+200\b/i.test(head)) {
            finish(new Error(`proxy_connect_failed: ${head.split('\r\n')[0]}`))
            return
          }
          tlsSock = tls.connect({ socket: rawSock, servername: targetHost })
          tlsSock.once('secureConnect', () => finish(null, tlsSock))
          tlsSock.once('error', (e) => finish(e))
        }
        rawSock.on('data', onData)
      })
    })
  }
  return new Promise((resolve, reject) => {
    let settled = false
    const tlsSock = tls.connect({ host: targetHost, port: targetPort, servername: targetHost })
    const finish = (err, sock) => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (err) {
        tlsSock.destroy()
        reject(err)
      } else {
        resolve(sock)
      }
    }
    const onAbort = () => finish(new Error('client_aborted'))
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(
      () => finish(Object.assign(new Error('tls_connect_timeout'), { statusCode: 504 })),
      CONNECT_TIMEOUT_MS
    )
    tlsSock.once('secureConnect', () => finish(null, tlsSock))
    tlsSock.once('error', (e) => finish(e))
  })
}

let clockSkewSeconds = 0

async function synthesizeEdgeMp3Once({ text, voice, rate, pitch, skewSec, signal }) {
  const adjustedMs = Date.now() + skewSec * 1000
  const connectionId = crypto.randomBytes(16).toString('hex')
  const requestId = crypto.randomBytes(16).toString('hex')
  const muid = crypto.randomBytes(16).toString('hex').toUpperCase()
  const secMsGec = generateSecMsGecV2(adjustedMs / 1000)
  const timestamp = formatEdgeTimestamp(new Date(adjustedMs))
  const rateStr = formatProsodyRate(rate)
  const rawPitch = typeof pitch === 'string' ? pitch.trim() : ''
  const pitchStr = /^[+-]?\d{1,3}Hz$/i.test(rawPitch) ? rawPitch : '+0Hz'
  const escaped = escapeSsmlText(text)
  const safeVoice = /^[a-zA-Z0-9-]+$/.test(voice) ? voice : DEFAULT_EDGE_VOICE

  const path =
    `${EDGE_TTS_WSS_PATH}&ConnectionId=${connectionId}` +
    `&Sec-MS-GEC=${secMsGec}&Sec-MS-GEC-Version=${EDGE_TTS_SEC_MS_GEC_VERSION}`

  const wsKey = crypto.randomBytes(16).toString('base64')
  const upgradeReq =
    `GET ${path} HTTP/1.1\r\n` +
    `Host: ${EDGE_TTS_WSS_HOST}\r\n` +
    `Upgrade: websocket\r\n` +
    `Connection: Upgrade\r\n` +
    `Sec-WebSocket-Key: ${wsKey}\r\n` +
    `Sec-WebSocket-Version: 13\r\n` +
    `Pragma: no-cache\r\n` +
    `Cache-Control: no-cache\r\n` +
    `Origin: chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold\r\n` +
    `User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${EDGE_TTS_CHROMIUM_MAJOR}.0.0.0 Safari/537.36 Edg/${EDGE_TTS_CHROMIUM_MAJOR}.0.0.0\r\n` +
    `Accept-Language: en-US,en;q=0.9\r\n` +
    `Cookie: muid=${muid};\r\n\r\n`

  const configMessage =
    `X-Timestamp:${timestamp}\r\n` +
    `Content-Type:application/json; charset=utf-8\r\n` +
    `Path:speech.config\r\n\r\n` +
    `{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},"outputFormat":"${EDGE_TTS_OUTPUT_FORMAT}"}}}}\r\n`

  const ssmlMessage =
    `X-RequestId:${requestId}\r\n` +
    `Content-Type:application/ssml+xml\r\n` +
    `X-Timestamp:${timestamp}Z\r\n` +
    `Path:ssml\r\n\r\n` +
    `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'>` +
    `<voice name='${safeVoice}'><prosody pitch='${pitchStr}' rate='${rateStr}' volume='+0%'>${escaped}</prosody></voice></speak>`

  const socket = await openTlsSocket(EDGE_TTS_WSS_HOST, EDGE_TTS_WSS_PORT, signal)

  return new Promise((resolve, reject) => {
    let settled = false
    let upgraded = false
    let recvBuf = Buffer.alloc(0)
    let fragOpcode = 0
    let fragParts = []
    const audioChunks = []

    const finish = (err, value) => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      try {
        socket.destroy()
      } catch {
        // ignore close errors
      }
      if (err) {
        reject(err)
      } else {
        resolve(value)
      }
    }

    const onAbort = () => finish(new Error('client_aborted'))
    signal?.addEventListener('abort', onAbort, { once: true })

    const timer = setTimeout(() => {
      finish(Object.assign(new Error(`edge_ws_timeout(${WS_TIMEOUT_MS}ms)`), { statusCode: 504 }))
    }, WS_TIMEOUT_MS)

    const handleFrame = (opcode, payload) => {
      if (opcode === 0x08) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000
        const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : ''
        if (audioChunks.length > 0 && code === 1000) {
          finish(null, Buffer.concat(audioChunks))
        } else {
          finish(
            Object.assign(new Error(`edge_ws_close(${code}): ${reason || 'closed'}`), {
              statusCode: 502
            })
          )
        }
        return
      }
      if (opcode === 0x09) {
        socket.write(encodeWsFrame(0x0a, payload))
        return
      }
      if (opcode === 0x01) {
        const textMsg = payload.toString('utf8')
        if (textMsg.includes('Path:turn.end')) {
          if (audioChunks.length === 0) {
            finish(Object.assign(new Error('edge_no_audio_received'), { statusCode: 502 }))
          } else {
            try {
              socket.write(encodeWsFrame(0x08, Buffer.from([0x03, 0xe8])))
            } catch {
              // ignore socket write after close
            }
            finish(null, Buffer.concat(audioChunks))
          }
        }
        return
      }
      if (opcode === 0x02) {
        if (payload.length < 2) {
          return
        }
        const headerLen = payload.readUInt16BE(0)
        const audioOffset = 2 + headerLen
        if (audioOffset >= payload.length) {
          return
        }
        const headerText = payload.subarray(2, audioOffset).toString('utf8')
        if (headerText.includes('Path:audio')) {
          audioChunks.push(Buffer.from(payload.subarray(audioOffset)))
        }
      }
    }

    const drainFrames = () => {
      while (recvBuf.length >= 2) {
        const b0 = recvBuf[0]
        const b1 = recvBuf[1]
        const fin = (b0 & 0x80) !== 0
        const opcode = b0 & 0x0f
        const masked = (b1 & 0x80) !== 0
        let payloadLen = b1 & 0x7f
        let offset = 2
        if (payloadLen === 126) {
          if (recvBuf.length < 4) {
            return
          }
          payloadLen = recvBuf.readUInt16BE(2)
          offset = 4
        } else if (payloadLen === 127) {
          if (recvBuf.length < 10) {
            return
          }
          payloadLen = Number(recvBuf.readBigUInt64BE(2))
          offset = 10
        }
        const maskLen = masked ? 4 : 0
        if (recvBuf.length < offset + maskLen + payloadLen) {
          return
        }
        let payload = recvBuf.subarray(offset + maskLen, offset + maskLen + payloadLen)
        if (masked) {
          const mask = recvBuf.subarray(offset, offset + 4)
          payload = Buffer.from(payload)
          for (let i = 0; i < payload.length; i++) {
            payload[i] ^= mask[i & 3]
          }
        }
        recvBuf = recvBuf.subarray(offset + maskLen + payloadLen)

        if (opcode >= 0x08) {
          handleFrame(opcode, payload)
        } else if (opcode !== 0) {
          if (fin) {
            handleFrame(opcode, payload)
          } else {
            fragOpcode = opcode
            fragParts = [payload]
          }
        } else {
          fragParts.push(payload)
          if (fin) {
            const full = Buffer.concat(fragParts)
            const op = fragOpcode
            fragOpcode = 0
            fragParts = []
            handleFrame(op, full)
          }
        }
      }
    }

    socket.on('data', (chunk) => {
      recvBuf = Buffer.concat([recvBuf, chunk])
      if (!upgraded) {
        const sep = recvBuf.indexOf('\r\n\r\n')
        if (sep === -1) {
          return
        }
        const head = recvBuf.subarray(0, sep).toString('latin1')
        recvBuf = recvBuf.subarray(sep + 4)
        const lines = head.split('\r\n')
        const statusMatch = /^HTTP\/1\.[01]\s+(\d+)\s*(.*)$/i.exec(lines[0] || '')
        const statusCode = statusMatch ? Number(statusMatch[1]) : 0
        if (statusCode !== 101) {
          const dateLine = lines.find((l) => /^date:/i.test(l))
          const serverDate = dateLine ? dateLine.slice(5).trim() : null
          finish(
            Object.assign(
              new Error(`edge_http_${statusCode}: ${statusMatch?.[2] || 'upgrade_failed'}`),
              { statusCode, serverDate }
            )
          )
          return
        }
        upgraded = true
        socket.write(encodeWsFrame(0x01, Buffer.from(configMessage, 'utf8')))
        socket.write(encodeWsFrame(0x01, Buffer.from(ssmlMessage, 'utf8')))
      }
      drainFrames()
    })

    socket.on('error', (err) => finish(err))
    socket.on('end', () => {
      if (!settled) {
        if (audioChunks.length > 0) {
          finish(null, Buffer.concat(audioChunks))
        } else {
          finish(new Error('edge_socket_eof_before_audio'))
        }
      }
    })

    socket.write(upgradeReq)
  })
}

async function synthesizeEdgeMp3(params) {
  try {
    return await synthesizeEdgeMp3Once({ ...params, skewSec: clockSkewSeconds })
  } catch (err) {
    if (err && err.statusCode === 403 && err.serverDate) {
      const serverMs = Date.parse(err.serverDate)
      if (Number.isFinite(serverMs)) {
        const nextSkew = (serverMs - Date.now()) / 1000
        if (Math.abs(nextSkew - clockSkewSeconds) > 5) {
          clockSkewSeconds = nextSkew
          return synthesizeEdgeMp3Once({ ...params, skewSec: clockSkewSeconds })
        }
      }
    }
    throw err
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('body_too_large'), { statusCode: 413 }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim()
        resolve(raw ? JSON.parse(raw) : {})
      } catch {
        reject(Object.assign(new Error('invalid_json'), { statusCode: 400 }))
      }
    })
    req.on('error', reject)
  })
}

function parseArgs(argv) {
  let port = Number(process.env.EDGE_TTS_RELAY_PORT) || DEFAULT_PORT
  let host = process.env.EDGE_TTS_RELAY_HOST || DEFAULT_HOST
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--port' && argv[i + 1]) {
      port = Number(argv[++i]) || port
    } else if (argv[i] === '--host' && argv[i + 1]) {
      host = argv[++i]
    }
  }
  return { port, host }
}

function listLanIpv4Addresses() {
  const out = []
  for (const entries of Object.values(os.networkInterfaces())) {
    if (!entries) {
      continue
    }
    for (const entry of entries) {
      if (entry.family === 'IPv4' && !entry.internal && !entry.address.startsWith('198.18.')) {
        out.push(entry.address)
      }
    }
  }
  return out
}

const { port, host } = parseArgs(process.argv.slice(2))

const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
  if (req.method === 'OPTIONS') {
    res.writeHead(204)
    res.end()
    return
  }

  const reqUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`)
  if (reqUrl.pathname === '/health' && req.method === 'GET') {
    const payload = JSON.stringify({
      ok: true,
      service: 'orca-edge-tts-relay',
      port,
      defaultVoice: DEFAULT_EDGE_VOICE
    })
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(payload)
    return
  }

  if (reqUrl.pathname === '/tts' && (req.method === 'POST' || req.method === 'GET')) {
    try {
      let text = ''
      let voice = DEFAULT_EDGE_VOICE
      let rate = 1
      let pitch = '+0Hz'
      if (req.method === 'POST') {
        const body = await readJsonBody(req)
        text = typeof body.text === 'string' ? body.text.trim() : ''
        if (typeof body.voice === 'string' && body.voice.trim()) {
          voice = body.voice.trim()
        }
        if (body.rate !== undefined) {
          rate = Number(body.rate)
        }
        if (typeof body.pitch === 'string' && body.pitch.trim()) {
          pitch = body.pitch.trim()
        }
      } else {
        text = (reqUrl.searchParams.get('text') || '').trim()
        const qVoice = (reqUrl.searchParams.get('voice') || '').trim()
        if (qVoice) {
          voice = qVoice
        }
        if (reqUrl.searchParams.has('rate')) {
          rate = Number(reqUrl.searchParams.get('rate'))
        }
        const qPitch = (reqUrl.searchParams.get('pitch') || '').trim()
        if (qPitch) {
          pitch = qPitch
        }
      }

      if (!text) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'missing_text' }))
        return
      }
      if (text.length > MAX_TEXT_CHARS) {
        text = text.slice(0, MAX_TEXT_CHARS)
      }

      const started = Date.now()
      const abortCtrl = new AbortController()
      req.on('close', () => {
        if (!res.writableEnded) {
          abortCtrl.abort()
        }
      })
      const mp3 = await synthesizeEdgeMp3({ text, voice, rate, pitch, signal: abortCtrl.signal })
      res.writeHead(200, {
        'Content-Type': 'audio/mpeg',
        'Content-Length': String(mp3.length),
        'Cache-Control': 'no-store'
      })
      res.end(mp3)
      console.log(
        `[edge-tts-relay] OK ${mp3.length}B ${Date.now() - started}ms voice=${voice} len=${text.length}`
      )
    } catch (err) {
      const status =
        typeof err?.statusCode === 'number' && err.statusCode >= 400 ? err.statusCode : 502
      const message = err instanceof Error ? err.message : String(err)
      console.error(`[edge-tts-relay] ERR ${status}: ${message}`)
      if (!res.headersSent) {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: message }))
      }
    }
    return
  }

  res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify({ ok: false, error: 'not_found' }))
})

server.listen(port, host, () => {
  const ips = listLanIpv4Addresses()
  console.log(
    `[edge-tts-relay] listening on http://${host}:${port} (default=${DEFAULT_EDGE_VOICE})`
  )
  for (const ip of ips) {
    console.log(`[edge-tts-relay] LAN endpoint: http://${ip}:${port}/tts`)
  }
})

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    server.close(() => process.exit(0))
  })
}
