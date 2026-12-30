import type { PlaybackResult } from '../../../../modules/orca-voice-chat/src/index'
import { logVoiceDiag } from '../diagnostics/voice-chat-diagnostics'
import type { TtsAudioAsset, TtsProvider } from '../types'

export type VoiceAudioPlaybackDriver = {
  playAudioFile(uri: string, deleteAfterPlay: boolean): Promise<PlaybackResult>
  stopAudio(): void
  isSystemTtsAvailable?(): Promise<boolean>
  speakSystemTts(options: {
    text: string
    locale: string
    rate: number
    utteranceId: string
  }): Promise<PlaybackResult>
  stopSystemTts(): void
  cancelAllFetches(): void
  deleteAudioFile?(uri: string): void
}

export type TtsPlaybackConfig = {
  primaryProvider: TtsProvider
  fallbackProvider: TtsProvider | null
  voice: string
  locale: string
  rate: number
  autoFallback: boolean
}

type QueueEntry = {
  id: string
  epoch: number
  text: string
  prefetchPromise: Promise<TtsAudioAsset | null> | null
  usedFallback: boolean
  fallbackReason?: string
}

export type TtsPlaybackQueueCallbacks = {
  onSpeakingSentence?: (sentence: string, providerId: string, usedFallback: boolean) => void
  onFallback?: (reason: string) => void
  onIdle?: () => void
  onError?: (error: string) => void
}

const PREFETCH_AHEAD = 2

export class TtsPlaybackQueue {
  private readonly queue: QueueEntry[] = []
  private epoch = 0
  private seq = 0
  private playing = false
  private disposed = false

  constructor(
    private readonly getConfig: () => TtsPlaybackConfig,
    private readonly callbacks: TtsPlaybackQueueCallbacks,
    private readonly driver: VoiceAudioPlaybackDriver
  ) {}

  enqueue(sentences: readonly string[]): void {
    if (this.disposed) {
      return
    }
    const valid = sentences.map((s) => s.trim()).filter((s) => s.length > 0)
    if (valid.length === 0) {
      return
    }
    const currentEpoch = this.epoch
    for (const text of valid) {
      this.seq += 1
      this.queue.push({
        id: `tts-${currentEpoch}-${this.seq}`,
        epoch: currentEpoch,
        text,
        prefetchPromise: null,
        usedFallback: false
      })
    }
    this.schedulePrefetches()
    if (!this.playing) {
      void this.drainLoop(currentEpoch)
    }
  }

  isBusy(): boolean {
    return this.playing || this.queue.length > 0
  }

  stopAll(): void {
    this.epoch += 1
    this.queue.length = 0
    this.playing = false
    this.driver.cancelAllFetches()
    this.driver.stopAudio()
    this.driver.stopSystemTts()
  }

  dispose(): void {
    this.disposed = true
    this.stopAll()
  }

  private schedulePrefetches(): void {
    const limit = Math.min(PREFETCH_AHEAD, this.queue.length)
    for (let i = 0; i < limit; i++) {
      const entry = this.queue[i]!
      if (!entry.prefetchPromise) {
        entry.prefetchPromise = this.synthesizeWithFallback(entry)
      }
    }
  }

  private async synthesizeWithFallback(entry: QueueEntry): Promise<TtsAudioAsset | null> {
    const config = this.getConfig()
    const request = {
      text: entry.text,
      voice: config.voice,
      locale: config.locale,
      rate: config.rate,
      requestId: entry.id,
      timeoutMs: 14_000
    }
    try {
      const asset = await config.primaryProvider.synthesize(request)
      if (this.disposed || entry.epoch !== this.epoch) {
        if (asset.kind === 'file' && asset.deleteAfterPlay) {
          this.driver.deleteAudioFile?.(asset.uri)
        }
        return null
      }
      return asset
    } catch (err) {
      if (this.disposed || entry.epoch !== this.epoch) {
        return null
      }
      const message = err instanceof Error ? err.message : String(err)
      if (
        config.autoFallback &&
        config.fallbackProvider &&
        config.fallbackProvider.id !== config.primaryProvider.id
      ) {
        entry.usedFallback = true
        entry.fallbackReason = message
        try {
          return await config.fallbackProvider.synthesize(request)
        } catch (fallbackErr) {
          const fbMsg = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)
          this.callbacks.onError?.(`语音合成失败 (${message}; 降级失败: ${fbMsg})`)
          return null
        }
      }
      this.callbacks.onError?.(`语音合成失败: ${message}`)
      return null
    }
  }

  private async speakViaSystemTts(
    text: string,
    locale: string,
    rate: number,
    utteranceId: string
  ): Promise<PlaybackResult> {
    // Call speakSystemTts directly so rich native init/engine diagnostics are never replaced by a boolean check.
    const res = await this.driver.speakSystemTts({ text, locale, rate, utteranceId })
    if (res.completed) {
      logVoiceDiag('tts.sys.ok', `locale=${locale}`)
    } else if (!res.interrupted) {
      logVoiceDiag('tts.sys.err', res.error ?? 'system_tts_failed')
    }
    return res
  }

  private async drainLoop(runEpoch: number): Promise<void> {
    if (this.playing) {
      return
    }
    this.playing = true
    try {
      while (!this.disposed && runEpoch === this.epoch && this.queue.length > 0) {
        this.schedulePrefetches()
        const current = this.queue[0]!
        const asset = await (current.prefetchPromise ?? this.synthesizeWithFallback(current))
        if (this.disposed || runEpoch !== this.epoch) {
          return
        }
        this.queue.shift()
        this.schedulePrefetches()

        if (!asset) {
          continue
        }
        if (current.usedFallback && current.fallbackReason) {
          this.callbacks.onFallback?.(current.fallbackReason)
        }
        this.callbacks.onSpeakingSentence?.(current.text, asset.providerId, current.usedFallback)

        let playResult: PlaybackResult
        if (asset.kind === 'file') {
          playResult = await this.driver.playAudioFile(asset.uri, asset.deleteAfterPlay)
        } else {
          playResult = await this.speakViaSystemTts(
            asset.text,
            asset.locale,
            asset.rate,
            current.id
          )
        }

        if (this.disposed || runEpoch !== this.epoch || playResult.interrupted) {
          return
        }
        if (!playResult.completed) {
          const config = this.getConfig()
          if (asset.kind === 'file') {
            logVoiceDiag('audio.play.err', playResult.error ?? 'playback_error')
          }
          if (asset.kind === 'file' && config.autoFallback && config.fallbackProvider) {
            const primaryErr = playResult.error ?? 'audio_playback_failed'
            this.callbacks.onFallback?.(`[播放器] ${primaryErr}`)
            const fbResult = await this.speakViaSystemTts(
              current.text,
              config.locale,
              config.rate,
              `${current.id}-fb`
            )
            if (this.disposed || runEpoch !== this.epoch || fbResult.interrupted) {
              return
            }
            if (!fbResult.completed) {
              this.callbacks.onError?.(
                `[播放] ${primaryErr} | [系统TTS] ${fbResult.error ?? 'unknown'}`
              )
            }
          } else if (current.usedFallback && current.fallbackReason) {
            this.callbacks.onError?.(
              `[EdgeTTS] ${current.fallbackReason} | [系统TTS] ${playResult.error ?? 'unknown'}`
            )
          } else {
            this.callbacks.onError?.(
              `[${asset.kind === 'system-tts' ? '系统TTS' : '播报'}] ${playResult.error ?? '语音播报失败'}`
            )
          }
        }
      }
    } finally {
      if (runEpoch === this.epoch) {
        this.playing = false
        if (!this.disposed && this.queue.length === 0) {
          this.callbacks.onIdle?.()
        }
      }
    }
  }
}
