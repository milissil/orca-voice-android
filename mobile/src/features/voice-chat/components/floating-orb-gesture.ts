export const FLOATING_ORB_MOVE_SLOP_DP = 10
export const FLOATING_ORB_LONG_PRESS_MS = 280
export const FLOATING_ORB_CANCEL_SLIDE_DP = 60
export const FLOATING_ORB_MIN_RECORD_MS = 400

export type FloatingOrbGesturePhase =
  | 'idle'
  | 'pending'
  | 'dragging'
  | 'quick_recording'
  | 'quick_cancelling'

export type FloatingOrbMoveOutcome =
  | { kind: 'noop' }
  | { kind: 'drag_start'; dx: number; dy: number }
  | { kind: 'drag_move'; dx: number; dy: number }
  | {
      kind: 'quick_hold_move'
      phase: 'quick_recording' | 'quick_cancelling'
      phaseChanged: boolean
      elapsedMs: number
    }

export type FloatingOrbReleaseOutcome =
  | { kind: 'noop' }
  | { kind: 'tap_toggle_panel' }
  | { kind: 'drag_end'; dx: number; dy: number }
  | { kind: 'quick_hold_cancel' }
  | { kind: 'quick_hold_too_short'; elapsedMs: number }
  | { kind: 'quick_hold_commit'; elapsedMs: number }

/**
 * Pure 3-way gesture disambiguator for the collapsed floating voice orb:
 * - Short tap (<280ms & <=10dp move) -> expand/toggle voice panel
 * - Move (>10dp before 280ms) -> free screen drag + edge snap (never triggers recording)
 * - Long press (>=280ms & <=10dp move) -> in-place quick hold-to-talk (slide up >60dp cancels,
 *   release >=400ms commits & sends without opening panel)
 */
export class FloatingOrbGestureMachine {
  private readonly moveSlopDp: number
  private readonly cancelSlideDp: number
  private readonly minRecordMs: number
  private phase: FloatingOrbGesturePhase = 'idle'
  private holdStartedAtMs: number | null = null

  constructor(options?: { moveSlopDp?: number; cancelSlideDp?: number; minRecordMs?: number }) {
    this.moveSlopDp = options?.moveSlopDp ?? FLOATING_ORB_MOVE_SLOP_DP
    this.cancelSlideDp = options?.cancelSlideDp ?? FLOATING_ORB_CANCEL_SLIDE_DP
    this.minRecordMs = options?.minRecordMs ?? FLOATING_ORB_MIN_RECORD_MS
  }

  getPhase(): FloatingOrbGesturePhase {
    return this.phase
  }

  getHoldElapsedMs(nowMs: number): number {
    if (
      (this.phase !== 'quick_recording' && this.phase !== 'quick_cancelling') ||
      this.holdStartedAtMs === null
    ) {
      return 0
    }
    return Math.max(0, nowMs - this.holdStartedAtMs)
  }

  pressDown(): void {
    this.phase = 'pending'
    this.holdStartedAtMs = null
  }

  fireLongPressTimer(nowMs: number): { kind: 'quick_hold_start' } | { kind: 'noop' } {
    if (this.phase !== 'pending') {
      return { kind: 'noop' }
    }
    this.phase = 'quick_recording'
    this.holdStartedAtMs = nowMs
    return { kind: 'quick_hold_start' }
  }

  move(dx: number, dy: number, nowMs: number): FloatingOrbMoveOutcome {
    if (this.phase === 'pending') {
      if (Math.abs(dx) > this.moveSlopDp || Math.abs(dy) > this.moveSlopDp) {
        this.phase = 'dragging'
        return { kind: 'drag_start', dx, dy }
      }
      return { kind: 'noop' }
    }
    if (this.phase === 'dragging') {
      return { kind: 'drag_move', dx, dy }
    }
    if (this.phase === 'quick_recording' || this.phase === 'quick_cancelling') {
      const nextPhase: 'quick_recording' | 'quick_cancelling' =
        dy <= -this.cancelSlideDp ? 'quick_cancelling' : 'quick_recording'
      const phaseChanged = nextPhase !== this.phase
      this.phase = nextPhase
      return {
        kind: 'quick_hold_move',
        phase: nextPhase,
        phaseChanged,
        elapsedMs: this.getHoldElapsedMs(nowMs)
      }
    }
    return { kind: 'noop' }
  }

  release(dx: number, dy: number, nowMs: number): FloatingOrbReleaseOutcome {
    const prev = this.phase
    const startedAt = this.holdStartedAtMs
    this.reset()

    if (prev === 'pending') {
      return { kind: 'tap_toggle_panel' }
    }
    if (prev === 'dragging') {
      return { kind: 'drag_end', dx, dy }
    }
    if (prev === 'quick_cancelling') {
      return { kind: 'quick_hold_cancel' }
    }
    if (prev === 'quick_recording') {
      const elapsedMs = startedAt !== null ? Math.max(0, nowMs - startedAt) : 0
      if (elapsedMs < this.minRecordMs) {
        return { kind: 'quick_hold_too_short', elapsedMs }
      }
      return { kind: 'quick_hold_commit', elapsedMs }
    }
    return { kind: 'noop' }
  }

  abort(): FloatingOrbReleaseOutcome {
    const prev = this.phase
    this.reset()
    if (prev === 'quick_recording' || prev === 'quick_cancelling') {
      return { kind: 'quick_hold_cancel' }
    }
    if (prev === 'dragging') {
      return { kind: 'drag_end', dx: 0, dy: 0 }
    }
    return { kind: 'noop' }
  }

  reset(): void {
    this.phase = 'idle'
    this.holdStartedAtMs = null
  }
}
