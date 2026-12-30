import type {
  VoiceAudioCacheLookupResult,
  VoiceAudioCacheWriteResult
} from '../../../../modules/orca-voice-chat/src/index'

export const VOICE_AUDIO_CACHE_MAX_ENTRIES = 30
export const VOICE_AUDIO_CACHE_MAX_BYTES = 30 * 1024 * 1024

export type VoiceAudioCacheFileMeta = {
  key: string
  uri: string
  bytes: number
  lastAccessedMs: number
}

export type VoiceAudioCacheEntry = {
  key: string
  uri: string
  bytes: number
}

export type VoiceAudioCacheStorage = {
  get(key: string): Promise<{ uri: string; bytes: number } | null>
  putBase64(
    key: string,
    base64: string,
    limits: { maxEntries: number; maxBytes: number }
  ): Promise<{ uri: string; bytes: number }>
  touch?(key: string, nowMs: number): Promise<void>
  list?(): Promise<VoiceAudioCacheFileMeta[]>
  remove?(key: string): Promise<void>
}

export type NativeVoiceAudioCacheDriver = {
  getVoiceAudioCacheEntry?(key: string): Promise<VoiceAudioCacheLookupResult>
  putVoiceAudioCacheBase64?(options: {
    key: string
    base64: string
    maxEntries?: number
    maxBytes?: number
  }): Promise<VoiceAudioCacheWriteResult>
}

const VALID_EXT_RE = /\.(m4a|wav|mp3|aac|ogg|opus)$/i

function fnv1a32Forward(input: string, seed: number): string {
  let hash = seed >>> 0
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

function fnv1a32Reverse(input: string, seed: number): string {
  let hash = seed >>> 0
  for (let i = input.length - 1; i >= 0; i -= 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

export function normalizeVoiceAudioPathKey(desktopPath: string): string {
  return desktopPath.trim().replace(/\\/g, '/')
}

/** Deterministic safe filename hashed from the desktop attachment path (preserves audio extension). */
export function hashVoiceAudioCacheKey(desktopPath: string): string {
  const normalized = normalizeVoiceAudioPathKey(desktopPath)
  const extMatch = VALID_EXT_RE.exec(normalized)
  const ext = extMatch?.[1]?.toLowerCase() ?? 'm4a'
  const h1 = fnv1a32Forward(normalized, 0x811c9dc5)
  const h2 = fnv1a32Reverse(normalized, 0x9e3779b1)
  return `va-${h1}${h2}.${ext}`
}

/** Bounded LRU cache (default 30 items / 30 MB) keyed by hashed desktop attachment path. */
export class VoiceAudioLruCache {
  private readonly storage: VoiceAudioCacheStorage
  private readonly maxEntries: number
  private readonly maxBytes: number
  private readonly now: () => number

  constructor(args: {
    storage: VoiceAudioCacheStorage
    maxEntries?: number
    maxBytes?: number
    now?: () => number
  }) {
    this.storage = args.storage
    this.maxEntries = args.maxEntries ?? VOICE_AUDIO_CACHE_MAX_ENTRIES
    this.maxBytes = args.maxBytes ?? VOICE_AUDIO_CACHE_MAX_BYTES
    this.now = args.now ?? (() => Date.now())
  }

  async get(desktopPath: string): Promise<VoiceAudioCacheEntry | null> {
    const key = hashVoiceAudioCacheKey(desktopPath)
    const found = await this.storage.get(key)
    if (!found || !found.uri || found.bytes <= 0) {
      return null
    }
    await this.storage.touch?.(key, this.now())
    return { key, uri: found.uri, bytes: found.bytes }
  }

  async put(desktopPath: string, base64: string): Promise<VoiceAudioCacheEntry> {
    const key = hashVoiceAudioCacheKey(desktopPath)
    const stored = await this.storage.putBase64(key, base64, {
      maxEntries: this.maxEntries,
      maxBytes: this.maxBytes
    })
    await this.storage.touch?.(key, this.now())
    await this.evictIfManaged(key)
    return { key, uri: stored.uri, bytes: stored.bytes }
  }

  private async evictIfManaged(keepKey: string): Promise<void> {
    if (!this.storage.list || !this.storage.remove) {
      return
    }
    const entries = await this.storage.list()
    if (entries.length <= 1) {
      return
    }
    const ordered = [...entries].sort((a, b) => a.lastAccessedMs - b.lastAccessedMs)
    let remainingCount = ordered.length
    let remainingBytes = ordered.reduce((sum, item) => sum + item.bytes, 0)
    for (const item of ordered) {
      if (remainingCount <= this.maxEntries && remainingBytes <= this.maxBytes) {
        break
      }
      if (item.key === keepKey) {
        continue
      }
      await this.storage.remove(item.key)
      remainingCount -= 1
      remainingBytes -= item.bytes
    }
  }
}

export function createNativeVoiceAudioCacheStorage(
  getDriver: () => NativeVoiceAudioCacheDriver | null
): VoiceAudioCacheStorage {
  return {
    async get(key) {
      const driver = getDriver()
      if (!driver?.getVoiceAudioCacheEntry) {
        return null
      }
      const res = await driver.getVoiceAudioCacheEntry(key)
      if (!res.hit) {
        return null
      }
      return { uri: res.uri, bytes: res.bytes }
    },
    async putBase64(key, base64, limits) {
      const driver = getDriver()
      if (!driver?.putVoiceAudioCacheBase64) {
        throw new Error('本地音频缓存模块不可用')
      }
      const res = await driver.putVoiceAudioCacheBase64({
        key,
        base64,
        maxEntries: limits.maxEntries,
        maxBytes: limits.maxBytes
      })
      if (!res.ok) {
        throw new Error(res.error || '写入本地音频缓存失败')
      }
      return { uri: res.uri, bytes: res.bytes }
    }
  }
}
