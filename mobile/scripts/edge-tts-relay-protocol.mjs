/**
 * Sec-MS-GEC v2 token & SSML helpers for `mobile/scripts/edge-tts-relay.mjs`.
 * Pure Node built-ins only (zero external packages).
 */
export const EDGE_TTS_TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4'
export const EDGE_TTS_CHROMIUM_FULL_VERSION = '143.0.3650.75'
export const EDGE_TTS_CHROMIUM_MAJOR = '143'
export const EDGE_TTS_SEC_MS_GEC_VERSION = `2-${EDGE_TTS_CHROMIUM_FULL_VERSION}`
export const EDGE_TTS_WSS_HOST = 'speech.platform.bing.com'
export const EDGE_TTS_WSS_PORT = 443
export const EDGE_TTS_WSS_PATH = `/consumer/speech/synthesize/readaloud/edge/v1?TrustedClientToken=${EDGE_TTS_TRUSTED_CLIENT_TOKEN}`
export const EDGE_TTS_OUTPUT_FORMAT = 'audio-24khz-48kbitrate-mono-mp3'
export const DEFAULT_EDGE_VOICE = 'zh-CN-XiaoyiNeural'

const WIN_EPOCH_SECONDS = 11644473600
const SHA256_INITIAL = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19
]
const SHA256_STATE = [
  0xfd9fbea2, 0x91243ce7, 0xbe499094, 0xcd2e1e0a, 0x6c006f49, 0x04bd35ab, 0xfeb0a7e4, 0x03effbd2
]
const SHA256_SCHEDULE = [
  0xeb24bf9e, 0x1558691f, 0xa0c09ee2, 0x0cfa32ba, 0xa622ee8c, 0xd1dd9491, 0xc0dd25a0, 0xf9e70ab6,
  0xf0c31573, 0x7058ce4e, 0x7188e606, 0x00e5ab33, 0xd258b060, 0x72766564
]
const SHA256_ROUND_CONSTANTS = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
]
const SHA256_ADJUSTMENT = 0xc9dc06a7
const SHA256_BLOCK_CONSTANTS = [
  ...SHA256_ROUND_CONSTANTS.slice(0, 14),
  SHA256_ADJUSTMENT,
  ...SHA256_ROUND_CONSTANTS.slice(15)
]
const SHA256_SIGMA0_ADJUSTMENT = 0x059c0b80
const SHA256_SIGMA1_ADJUSTMENT = 0x000b92c0
const CS64_COEFFICIENTS = [
  [0xe82e91b1, 0xb32700d0],
  [0x44de24c6, 0x88dff51d],
  [0x3beb65bc, 0x29514038],
  [0xc89c5933, 0xb328cbdf],
  [0x8d1ec211, 0xd405b4d5],
  [0x314ef5d5, 0x26e55f3c],
  [0xe92491b1, 0x607801c6],
  [0xf0a5b9d5, 0x82b2c1fb],
  [0x06064cf3, 0xfa51a3da],
  [0xda79fa60, 0x207cc464],
  [0xbed20560, 0x3c3c74f3],
  [0x89f9c9f8, 0xd2d14b61],
  [0x35fa38c6, 0xbb04a2c1],
  [0xcb49e3c6, 0xc5626167]
]
const CS64_FACTOR = 0x82893933
const CS64_ADJUSTMENT0 = 0xf2f90b1a
const CS64_ADJUSTMENT1 = 0x0b1a0000
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

const rotr = (x, n) => ((x >>> n) | (x << (32 - n))) >>> 0
const rol16 = (x) => ((x << 16) | (x >>> 16)) >>> 0
const sigma0 = (x) => (rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3)) >>> 0
const sigma1 = (x) => (rotr(x, 17) ^ rotr(x, 19) ^ (x >>> 10)) >>> 0
const bigSigma0 = (x) => (rotr(x, 2) ^ rotr(x, 13) ^ rotr(x, 22)) >>> 0
const bigSigma1 = (x) => (rotr(x, 6) ^ rotr(x, 11) ^ rotr(x, 25)) >>> 0

function sha256Rounds(state, words, firstRound = 0) {
  let [a, b, c, d, e, f, g, h] = state
  const constants = firstRound === 14 ? SHA256_BLOCK_CONSTANTS : SHA256_ROUND_CONSTANTS
  for (let i = firstRound; i < 64; i++) {
    const ch = (g ^ (e & (f ^ g))) >>> 0
    const t1 = (h + bigSigma1(e) + ch + constants[i] + words[i]) >>> 0
    const maj = ((a & b) | (c & (a | b))) >>> 0
    const t2 = (bigSigma0(a) + maj) >>> 0
    h = g
    g = f
    f = e
    e = (d + t1) >>> 0
    d = c
    c = b
    b = a
    a = (t1 + t2) >>> 0
  }
  return [a, b, c, d, e, f, g, h]
}

function expandSha256Schedule(words, firstWord = 16) {
  for (let i = firstWord; i < 64; i++) {
    words[i] = (sigma1(words[i - 2]) + words[i - 7] + sigma0(words[i - 15]) + words[i - 16]) >>> 0
  }
}

function sha256Init(prefix7) {
  const words = Array.from({ length: 64 }, () => 0)
  words[14] = ((prefix7[0] << 16) | (prefix7[1] << 8) | prefix7[2]) >>> 0
  words[15] = ((prefix7[3] << 24) | (prefix7[4] << 16) | (prefix7[5] << 8) | prefix7[6]) >>> 0
  for (let i = 16; i < 30; i++) {
    let v = SHA256_SCHEDULE[i - 16]
    if (i - 2 >= 14) {
      const s1 = sigma1(words[i - 2])
      v = (v + (i === 16 ? (s1 ^ SHA256_SIGMA1_ADJUSTMENT) >>> 0 : s1)) >>> 0
    }
    if (i - 7 >= 14) {
      v = (v + words[i - 7]) >>> 0
    }
    if (i - 15 >= 14) {
      const s0 = sigma0(words[i - 15])
      v = (v + (i === 29 ? (s0 ^ SHA256_SIGMA0_ADJUSTMENT) >>> 0 : s0)) >>> 0
    }
    words[i] = v >>> 0
  }
  words[30] =
    (sigma1(words[28]) +
      words[23] +
      sigma0(words[15]) +
      words[14] +
      SHA256_ADJUSTMENT -
      SHA256_ROUND_CONSTANTS[14]) >>>
    0
  expandSha256Schedule(words, 31)
  const working = sha256Rounds(SHA256_STATE, words, 14)
  return SHA256_INITIAL.map((x, idx) => (x + working[idx]) >>> 0)
}

function customSha256Digest(data) {
  const length = 57 + data.length
  const rest = data.subarray(7)
  const zeroPadLen = (55 - (length % 64) + 64) % 64
  const padded = Buffer.alloc(rest.length + 1 + zeroPadLen + 8)
  rest.copy(padded, 0)
  padded[rest.length] = 0x80
  const bitLen = length * 8
  padded.writeUInt32BE(Math.floor(bitLen / 0x100000000) >>> 0, rest.length + 1 + zeroPadLen)
  padded.writeUInt32BE(bitLen >>> 0, rest.length + 1 + zeroPadLen + 4)

  let state = sha256Init(data.subarray(0, 7))
  for (let offset = 0; offset < padded.length; offset += 64) {
    const words = Array.from({ length: 64 }, () => 0)
    for (let i = 0; i < 16; i++) {
      words[i] = padded.readUInt32BE(offset + i * 4)
    }
    expandSha256Schedule(words, 16)
    const working = sha256Rounds(state, words, 0)
    state = state.map((x, idx) => (x + working[idx]) >>> 0)
  }
  const out = Buffer.alloc(32)
  for (let i = 0; i < 8; i++) {
    out.writeUInt32BE(state[i], i * 4)
  }
  return out
}

function cs64DigestHex(data, digest) {
  const keyA = (digest.readUInt32LE(0) | 1) >>> 0
  const keyB = (digest.readUInt32LE(4) | 1) >>> 0
  const factors = [Math.imul(keyA, CS64_FACTOR) >>> 0, Math.imul(keyB, CS64_FACTOR) >>> 0]
  const terms = CS64_COEFFICIENTS.map(([coeff], idx) => Math.imul(coeff, factors[idx % 2]) >>> 0)
  const offsets = CS64_COEFFICIENTS.map(([, off]) => off >>> 0)

  const prefixed = Buffer.concat([Buffer.from([0]), data])
  const pad = (4 - (prefixed.length % 4)) % 4
  const padded = pad ? Buffer.concat([prefixed, Buffer.alloc(pad)]) : prefixed
  const words = []
  for (let i = 0; i < padded.length; i += 4) {
    words.push(padded.readUInt32LE(i))
  }
  if (words.length % 2 === 1) {
    words.push(0)
  }

  for (let idx = 0; idx < words.length; idx++) {
    const w = words[idx]
    let term = Math.imul(w, idx % 2 === 0 ? keyA : keyB) >>> 0
    let offset = Math.imul(rol16(w), idx % 2 === 0 ? 0xef0569fb : 0xc31713db) >>> 0
    if (idx === 0) {
      term = (term + (Math.imul(CS64_ADJUSTMENT0, factors[0]) >>> 0)) >>> 0
      offset = (offset + CS64_ADJUSTMENT1) >>> 0
    }
    terms.push(term)
    offsets.push(offset)
  }

  let swapAcc = 0
  let swapLast = 0
  let state = 0
  let acc = 0
  for (let idx = 0; idx < terms.length; idx += 2) {
    const x = terms[idx]
    const y = terms[idx + 1]
    let t = rol16((offsets[idx] + x) >>> 0)
    let q = Math.imul(t, 0x76f50f34) >>> 0
    swapAcc = (swapAcc + ((Math.imul(rol16(q), 0xc3efea97) + q) >>> 0)) >>> 0

    t = rol16((offsets[idx + 1] + y) >>> 0)
    q = Math.imul(t, 0x1881ce3c) >>> 0
    swapLast = (Math.imul(rol16(q), 0x35bd1ec9) + q) >>> 0
    swapAcc = (swapAcc + swapLast) >>> 0

    state = (Math.imul(state, keyA) + x) >>> 0
    state = Math.imul(rol16(state), 0xcf98b111) >>> 0
    state = Math.imul(rol16(state), 0x87085b9f) >>> 0
    state = Math.imul(rol16(state), 0x12ceb96d) >>> 0
    state = Math.imul(rol16(state), 0x257e1d83) >>> 0
    acc = (acc + state) >>> 0

    t = (Math.imul(state, keyB) + y) >>> 0
    t = Math.imul(rol16(t), 0xa27416f5) >>> 0
    t = Math.imul(rol16(t), 0xd38396ff) >>> 0
    state = Math.imul(rol16(Math.imul(rol16(t), 0x7c932b89) >>> 0), 0xbfa49f69) >>> 0
    acc = (acc + state) >>> 0
  }

  const out = Buffer.alloc(8)
  out.writeUInt32LE((swapLast ^ state) >>> 0, 0)
  out.writeUInt32LE((swapAcc ^ acc) >>> 0, 4)
  return out.toString('hex').toUpperCase()
}

export function generateSecMsGecV2(unixSeconds) {
  let rounded = Math.floor(unixSeconds) + WIN_EPOCH_SECONDS
  rounded -= rounded % 300
  const payload = Buffer.from(`${rounded}0000000${EDGE_TTS_TRUSTED_CLIENT_TOKEN}`, 'ascii')
  const digest = customSha256Digest(payload)
  const cs64 = cs64DigestHex(payload, digest)
  return `${cs64}-${digest.toString('hex').toUpperCase()}`
}

export function formatEdgeTimestamp(date) {
  const day = DAYS[date.getUTCDay()]
  const month = MONTHS[date.getUTCMonth()]
  const dd = String(date.getUTCDate()).padStart(2, '0')
  const yyyy = String(date.getUTCFullYear()).padStart(4, '0')
  const hh = String(date.getUTCHours()).padStart(2, '0')
  const mm = String(date.getUTCMinutes()).padStart(2, '0')
  const ss = String(date.getUTCSeconds()).padStart(2, '0')
  return `${day} ${month} ${dd} ${yyyy} ${hh}:${mm}:${ss} GMT+0000 (Coordinated Universal Time)`
}

export function formatProsodyRate(rate) {
  const num = Number(rate)
  const clamped = Math.min(2, Math.max(0.5, Number.isFinite(num) ? num : 1))
  const pct = Math.round((clamped - 1) * 100)
  return pct >= 0 ? `+${pct}%` : `${pct}%`
}

export function escapeSsmlText(text) {
  let out = ''
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (
      (code >= 0x00 && code <= 0x08) ||
      (code >= 0x0b && code <= 0x0c) ||
      (code >= 0x0e && code <= 0x1f)
    ) {
      out += ' '
      continue
    }
    const ch = text[i]
    if (ch === '&') {
      out += '&amp;'
    } else if (ch === '<') {
      out += '&lt;'
    } else if (ch === '>') {
      out += '&gt;'
    } else if (ch === '"') {
      out += '&quot;'
    } else if (ch === "'") {
      out += '&apos;'
    } else {
      out += ch
    }
  }
  return out.trim()
}
