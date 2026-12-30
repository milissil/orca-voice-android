export const RAW_AUDIO_MESSAGE_REGEX =
  /^听原声(?:\s*·\s*([\d.]+s))?(?:\s*·\s*([\d.]+\s*[KMG]?B))?[:：]\s*\n(.+\.(?:m4a|wav|mp3|aac|ogg|opus))$/i

export type RawAudioExtension = 'm4a' | 'wav' | 'mp3' | 'aac' | 'ogg' | 'opus'

export type ParsedRawAudioVoiceMessage = {
  durationLabel: string | null
  durationSeconds: number | null
  sizeLabel: string | null
  audioPath: string
  extension: RawAudioExtension
  bubbleWidthDp: number
}

export const VOICE_BUBBLE_MIN_WIDTH_DP = 110
export const VOICE_BUBBLE_MAX_WIDTH_DP = 220
const VOICE_BUBBLE_DEFAULT_WIDTH_DP = 132
const VOICE_BUBBLE_MIN_DURATION_SEC = 1
const VOICE_BUBBLE_MAX_DURATION_SEC = 60

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/** Linearly maps voice duration (1s..60s) into WeChat-style bubble width (110..220dp). */
export function computeVoiceBubbleWidthDp(durationSeconds: number | null): number {
  if (durationSeconds === null || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return VOICE_BUBBLE_DEFAULT_WIDTH_DP
  }
  const clampedSec = clamp(
    durationSeconds,
    VOICE_BUBBLE_MIN_DURATION_SEC,
    VOICE_BUBBLE_MAX_DURATION_SEC
  )
  const ratio =
    (clampedSec - VOICE_BUBBLE_MIN_DURATION_SEC) /
    (VOICE_BUBBLE_MAX_DURATION_SEC - VOICE_BUBBLE_MIN_DURATION_SEC)
  return clamp(
    Math.round(
      VOICE_BUBBLE_MIN_WIDTH_DP + ratio * (VOICE_BUBBLE_MAX_WIDTH_DP - VOICE_BUBBLE_MIN_WIDTH_DP)
    ),
    VOICE_BUBBLE_MIN_WIDTH_DP,
    VOICE_BUBBLE_MAX_WIDTH_DP
  )
}

function extractAudioExtension(audioPath: string): RawAudioExtension {
  const match = /\.(m4a|wav|mp3|aac|ogg|opus)$/i.exec(audioPath)
  return (match?.[1]?.toLowerCase() as RawAudioExtension | undefined) ?? 'm4a'
}

/** Parses display metadata from a raw-audio voice prompt without mutating underlying text. */
export function parseRawAudioVoiceMessage(text: string): ParsedRawAudioVoiceMessage | null {
  const trimmed = text.trim()
  if (!trimmed || !trimmed.startsWith('听原声')) {
    return null
  }
  const match = RAW_AUDIO_MESSAGE_REGEX.exec(trimmed)
  if (!match) {
    return null
  }
  const rawPath = (match[3] ?? '').trim()
  if (!rawPath || rawPath.includes('\n') || rawPath.includes('\r')) {
    return null
  }
  const durationLabel = match[1]?.trim() || null
  const parsedSec = durationLabel ? Number.parseFloat(durationLabel.slice(0, -1)) : Number.NaN
  const durationSeconds = Number.isFinite(parsedSec) && parsedSec > 0 ? parsedSec : null
  const sizeLabel = match[2]?.replace(/\s+/g, ' ').trim() || null
  return {
    durationLabel,
    durationSeconds,
    sizeLabel,
    audioPath: rawPath,
    extension: extractAudioExtension(rawPath),
    bubbleWidthDp: computeVoiceBubbleWidthDp(durationSeconds)
  }
}
