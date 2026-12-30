import { isSilentNoReplyToken, type LatestAssistantReplyMeta } from './structured-reply-tracker'

export type SessionSwitchTransition = {
  switchedBetweenSessions: boolean
  nextSessionId: string | null
}

/**
 * Tracks per-session spoken assistant itemId watermarks (`lastSpokenItemIdBySession`) so:
 * - Cold start seeds the baseline without reading yesterday's old history aloud.
 * - Switching active session A -> B auto-speaks B's single latest unread non-NO_REPLY reply once.
 * - Switching back to already-spoken A or B never repeats; pure NO_REPLY is ignored completely.
 */
export class SessionSwitchSpeechTracker {
  private readonly lastSpokenItemIdBySession = new Map<string, string>()
  private lastBoundSessionId: string | null = null
  private pendingSwitchSpeakSessionId: string | null = null

  recordChannelSwitch(args: {
    prevSessionId: string | null
    nextSessionId: string | null
    enabled: boolean
  }): SessionSwitchTransition {
    const effectivePrev = args.prevSessionId ?? this.lastBoundSessionId
    const next = args.nextSessionId
    const switchedBetweenSessions =
      effectivePrev !== null && next !== null && effectivePrev !== next

    if (next !== null) {
      if (args.enabled && switchedBetweenSessions) {
        this.pendingSwitchSpeakSessionId = next
      } else if (this.lastBoundSessionId === null) {
        this.pendingSwitchSpeakSessionId = null
      }
      this.lastBoundSessionId = next
    }
    return { switchedBetweenSessions, nextSessionId: next }
  }

  onEnable(currentSessionId: string | null): void {
    this.pendingSwitchSpeakSessionId = null
    if (currentSessionId) {
      this.lastBoundSessionId = currentSessionId
    }
  }

  onStop(): void {
    this.lastBoundSessionId = null
    this.pendingSwitchSpeakSessionId = null
  }

  clearPendingForSession(sessionId: string | null): void {
    if (sessionId && this.pendingSwitchSpeakSessionId === sessionId) {
      this.pendingSwitchSpeakSessionId = null
    }
  }

  clearPending(): void {
    this.pendingSwitchSpeakSessionId = null
  }

  /**
   * Processes a latest assistant reply notification and returns true iff this reply is the
   * unread latest reply of a newly switched-to session that should be auto-spoken once.
   */
  observeAssistantReply(args: {
    sessionId: string | null
    text: string
    meta?: LatestAssistantReplyMeta
    canAutoSpeakNow: boolean
    enabled: boolean
  }): boolean {
    const clean = args.text.trim()
    if (!clean || isSilentNoReplyToken(clean)) {
      return false
    }
    const sessionId = args.sessionId
    const itemId = args.meta?.itemId?.trim() || null
    if (!sessionId || !itemId) {
      return false
    }
    if (args.meta?.isInitialSnapshot) {
      const shouldCheckUnreadSwitch = this.pendingSwitchSpeakSessionId === sessionId
      const prevSpokenId = this.lastSpokenItemIdBySession.get(sessionId)
      this.pendingSwitchSpeakSessionId = null
      if (shouldCheckUnreadSwitch && args.canAutoSpeakNow && prevSpokenId !== itemId) {
        this.lastSpokenItemIdBySession.set(sessionId, itemId)
        return true
      }
      if (!prevSpokenId) {
        this.lastSpokenItemIdBySession.set(sessionId, itemId)
      }
      return false
    }
    if (args.enabled) {
      this.lastSpokenItemIdBySession.set(sessionId, itemId)
    }
    return false
  }

  dispose(): void {
    this.lastBoundSessionId = null
    this.pendingSwitchSpeakSessionId = null
    this.lastSpokenItemIdBySession.clear()
  }
}
