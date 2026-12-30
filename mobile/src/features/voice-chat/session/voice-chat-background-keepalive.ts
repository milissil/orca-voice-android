import { recordSocketDeadlineAppState } from '../../../transport/connection/socket-deadline-clock'
import type { RpcClient } from '../../../transport/rpc/rpc-client-contract'
import { logVoiceDiag } from '../diagnostics/voice-chat-diagnostics'

const BACKGROUND_NUDGE_DELAY_MS = 120
const BACKGROUND_HEARTBEAT_MS = 18_000
const RECONNECT_NUDGE_COOLDOWN_MS = 3_000

export type BackgroundRpcKeepaliveDeps = {
  getClient: () => RpcClient | null
  getAppState: () => string
  recordAppState?: (state: string) => void
  now?: () => number
}

/**
 * Keeps Orca's official RpcClient alive while an Android Foreground Service background voice call
 * is active, without editing any file under `mobile/src/transport/`:
 * - Prevents `RpcClientReconnectSchedule` from parking reconnect timers while `isAppInBackground()`.
 * - Cancels `MobileRelayBackgroundGrace`'s 30s background suspend timer via `notifyForeground('focus')`.
 * - Restores the real `AppState` to `socket-deadline-clock` as soon as the call hangs up.
 */
export class BackgroundRpcKeepaliveController {
  private readonly deps: BackgroundRpcKeepaliveDeps
  private readonly recordAppState: (state: string) => void
  private readonly now: () => number

  private active = false
  private disposed = false
  private deferTimer: ReturnType<typeof setTimeout> | null = null
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private unsubClient: (() => void) | null = null
  private subscribedClient: RpcClient | null = null
  private lastNudgeAt = 0

  constructor(deps: BackgroundRpcKeepaliveDeps) {
    this.deps = deps
    this.recordAppState = deps.recordAppState ?? recordSocketDeadlineAppState
    this.now = deps.now ?? Date.now
  }

  setActive(next: boolean): void {
    if (this.disposed || this.active === next) {
      return
    }
    this.active = next
    if (next) {
      this.bindClientWatcher()
      this.startHeartbeat()
      if (this.deps.getAppState() === 'background') {
        this.scheduleBackgroundKeepaliveNudge()
      }
      return
    }
    this.clearTimers()
    this.unbindClientWatcher()
    // Restore actual background state so Orca resumes normal battery-saving dormancy.
    if (this.deps.getAppState() === 'background') {
      this.recordAppState('background')
    }
  }

  refreshClient(): void {
    if (this.active && !this.disposed) {
      this.bindClientWatcher()
    }
  }

  onAppStateChange(nextAppState: string): void {
    if (!this.active || this.disposed) {
      return
    }
    if (nextAppState === 'background') {
      this.scheduleBackgroundKeepaliveNudge()
    } else if (nextAppState === 'active') {
      this.clearDeferTimer()
    }
  }

  dispose(): void {
    this.disposed = true
    const wasActive = this.active
    this.active = false
    this.clearTimers()
    this.unbindClientWatcher()
    if (wasActive && this.deps.getAppState() === 'background') {
      this.recordAppState('background')
    }
  }

  private scheduleBackgroundKeepaliveNudge(): void {
    this.clearDeferTimer()
    // Run right after official `connection-revival-triggers` & `host-logical-client` AppState hooks.
    this.deferTimer = setTimeout(() => {
      this.deferTimer = null
      if (!this.active || this.disposed) {
        return
      }
      this.keepClientAwake('bg_enter')
    }, BACKGROUND_NUDGE_DELAY_MS)
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      return
    }
    this.heartbeatTimer = setInterval(() => {
      if (!this.active || this.disposed || this.deps.getAppState() !== 'background') {
        return
      }
      this.recordAppState('active')
      const client = this.deps.getClient()
      const state = client?.getState()
      if (state === 'reconnecting' || state === 'disconnected') {
        this.keepClientAwake('bg_heartbeat_redial')
      }
    }, BACKGROUND_HEARTBEAT_MS)
  }

  private bindClientWatcher(): void {
    const client = this.deps.getClient()
    if (client === this.subscribedClient) {
      return
    }
    this.unbindClientWatcher()
    if (!client) {
      return
    }
    this.subscribedClient = client
    this.unsubClient = client.onStateChange((connState) => {
      if (!this.active || this.disposed || this.deps.getAppState() !== 'background') {
        return
      }
      if (connState === 'reconnecting' || connState === 'disconnected') {
        this.keepClientAwake(`bg_state_${connState}`)
      }
    })
  }

  private unbindClientWatcher(): void {
    this.unsubClient?.()
    this.unsubClient = null
    this.subscribedClient = null
  }

  private keepClientAwake(reason: string): void {
    this.recordAppState('active')
    const client = this.deps.getClient()
    if (!client) {
      return
    }
    const now = this.now()
    if (now - this.lastNudgeAt < RECONNECT_NUDGE_COOLDOWN_MS && reason !== 'bg_enter') {
      return
    }
    this.lastNudgeAt = now
    logVoiceDiag('rpc.bg.keepalive', `${reason} state=${client.getState()}`)
    try {
      client.notifyForeground('focus')
    } catch {
      // Never throw out of keepalive timer.
    }
  }

  private clearDeferTimer(): void {
    if (this.deferTimer !== null) {
      clearTimeout(this.deferTimer)
      this.deferTimer = null
    }
  }

  private clearTimers(): void {
    this.clearDeferTimer()
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
  }
}
