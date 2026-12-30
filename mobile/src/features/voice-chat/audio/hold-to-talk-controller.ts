export const HOLD_TO_TALK_MIN_DURATION_MS = 400
export const HOLD_TO_TALK_CANCEL_SLIDE_DP = 60

export type HoldToTalkPhase = 'idle' | 'recording' | 'cancelling'

export type HoldToTalkState = {
  phase: HoldToTalkPhase
  elapsedMs: number
  cancelArmed: boolean
}

export type HoldToTalkMoveResult = {
  state: HoldToTalkState
  phaseChanged: boolean
}

export type HoldToTalkReleaseResult =
  | { kind: 'noop' }
  | { kind: 'cancel' }
  | { kind: 'too_short'; elapsedMs: number }
  | { kind: 'send'; elapsedMs: number }

/**
 * Pure WeChat-style press-and-hold voice message state machine:
 * press to record, slide up >60dp to arm cancel, release >=400ms to send, <400ms to drop as too short.
 */
export class HoldToTalkStateMachine {
  private readonly minDurationMs: number
  private readonly cancelSlideDp: number
  private phase: HoldToTalkPhase = 'idle'
  private startedAtMs: number | null = null
  private cancelArmed = false

  constructor(options?: { minDurationMs?: number; cancelSlideDp?: number }) {
    this.minDurationMs = options?.minDurationMs ?? HOLD_TO_TALK_MIN_DURATION_MS
    this.cancelSlideDp = options?.cancelSlideDp ?? HOLD_TO_TALK_CANCEL_SLIDE_DP
  }

  getState(nowMs?: number): HoldToTalkState {
    const elapsedMs =
      this.startedAtMs !== null && nowMs !== undefined ? Math.max(0, nowMs - this.startedAtMs) : 0
    return {
      phase: this.phase,
      elapsedMs,
      cancelArmed: this.cancelArmed
    }
  }

  pressStart(nowMs: number): HoldToTalkState {
    this.phase = 'recording'
    this.startedAtMs = nowMs
    this.cancelArmed = false
    return { phase: 'recording', elapsedMs: 0, cancelArmed: false }
  }

  moveGesture(dy: number, nowMs: number): HoldToTalkMoveResult {
    if (this.phase === 'idle' || this.startedAtMs === null) {
      return {
        state: { phase: 'idle', elapsedMs: 0, cancelArmed: false },
        phaseChanged: false
      }
    }
    const nextCancelArmed = dy <= -this.cancelSlideDp
    const nextPhase: HoldToTalkPhase = nextCancelArmed ? 'cancelling' : 'recording'
    const phaseChanged = nextPhase !== this.phase
    this.cancelArmed = nextCancelArmed
    this.phase = nextPhase
    return {
      state: {
        phase: this.phase,
        elapsedMs: Math.max(0, nowMs - this.startedAtMs),
        cancelArmed: this.cancelArmed
      },
      phaseChanged
    }
  }

  release(nowMs: number): HoldToTalkReleaseResult {
    if (this.phase === 'idle' || this.startedAtMs === null) {
      this.reset()
      return { kind: 'noop' }
    }
    const elapsedMs = Math.max(0, nowMs - this.startedAtMs)
    const shouldCancel = this.cancelArmed || this.phase === 'cancelling'
    this.reset()
    if (shouldCancel) {
      return { kind: 'cancel' }
    }
    if (elapsedMs < this.minDurationMs) {
      return { kind: 'too_short', elapsedMs }
    }
    return { kind: 'send', elapsedMs }
  }

  abort(): HoldToTalkReleaseResult {
    if (this.phase === 'idle') {
      return { kind: 'noop' }
    }
    this.reset()
    return { kind: 'cancel' }
  }

  private reset(): void {
    this.phase = 'idle'
    this.startedAtMs = null
    this.cancelArmed = false
  }
}
