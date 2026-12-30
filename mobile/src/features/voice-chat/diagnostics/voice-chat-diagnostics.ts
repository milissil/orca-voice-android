export type VoiceDiagEntry = {
  at: string
  stage: string
  detail: string
}

const MAX_DIAG_ENTRIES = 30
const diagRing: VoiceDiagEntry[] = []

function formatTime(date: Date): string {
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  const ss = String(date.getSeconds()).padStart(2, '0')
  const ms = String(date.getMilliseconds()).padStart(3, '0')
  return `${hh}:${mm}:${ss}.${ms}`
}

export function logVoiceDiag(stage: string, detail: string, now: Date = new Date()): void {
  const cleanDetail = detail.replace(/\s+/g, ' ').trim().slice(0, 260)
  diagRing.push({ at: formatTime(now), stage, detail: cleanDetail })
  if (diagRing.length > MAX_DIAG_ENTRIES) {
    diagRing.splice(0, diagRing.length - MAX_DIAG_ENTRIES)
  }
}

export function getVoiceDiagEntries(): readonly VoiceDiagEntry[] {
  return [...diagRing]
}

export function clearVoiceDiag(): void {
  diagRing.length = 0
}

export function formatVoiceDiagLog(
  header?: Record<string, string | number | boolean | null>
): string {
  const lines: string[] = ['=== Orca Voice Diagnostics ===']
  if (header) {
    for (const [key, value] of Object.entries(header)) {
      lines.push(`${key}: ${String(value)}`)
    }
  }
  if (diagRing.length === 0) {
    lines.push('(no events recorded yet)')
  } else {
    for (const entry of diagRing) {
      lines.push(`[${entry.at}] [${entry.stage}] ${entry.detail}`)
    }
  }
  return lines.join('\n')
}

export const SYSTEM_TTS_MISSING_FRIENDLY_TEXT =
  '手机未安装系统离线语音引擎，平时请用免费的 Edge 拟真语音（走电脑插件）；若需离线播报可先在手机安装讯飞语音引擎或 MultiTTS'

/** Translates cryptic ROM/system errors into actionable Chinese guidance while raw codes stay in diag logs. */
export function formatFriendlyVoiceError(raw: string | null | undefined): string | null {
  if (!raw) {
    return null
  }
  if (raw.includes('system_tts_no_engine_installed')) {
    return SYSTEM_TTS_MISSING_FRIENDLY_TEXT
  }
  return raw
}

export function formatStructuredSendErrorDetail(args: {
  result:
    | { status: 'accepted' }
    | { status: 'refused'; code: string; message: string; failure: unknown }
    | { status: 'failed'; message: string; sharedHostCode?: string }
    | { status: 'unknown' }
  fence: number | null
  deliveryError: string | null
}): string {
  const { result, fence, deliveryError } = args
  if (result.status === 'refused') {
    const failure = result.failure as { details?: { reason?: unknown } } | null
    const reason = typeof failure?.details?.reason === 'string' ? `/${failure.details.reason}` : ''
    return `[agentSession.send] ${result.code}${reason} (fence=${String(fence)}): ${result.message}`
  }
  if (result.status === 'failed') {
    const extra = result.sharedHostCode ? `/${result.sharedHostCode}` : ''
    return `[agentSession.send] failed${extra} (fence=${String(fence)}): ${result.message}`
  }
  if (result.status === 'unknown') {
    return `[agentSession.send] unconfirmed/timeout (fence=${String(fence)})`
  }
  return `[agentSession.send] ${deliveryError ?? 'rejected'}`
}
