import type { AgentSessionSubscribeEvent } from '../../../../../src/shared/agent-session/agent-session-wire'
import { isRootAgentJournalItem } from '../../../../../src/shared/agent-session/journal/agent-session-journal-producer'
import type { AgentJournalRenderItem } from '../../../../../src/shared/agent-session/journal/agent-session-journal-types'

export type LatestAssistantReplyMeta = {
  itemId: string
  isInitialSnapshot: boolean
  itemCompleted: boolean
}

export type TurnActivityHeartbeat = {
  turnRunning: boolean
  hasRunningTools: boolean
}

export type StructuredReplyTrackerCallbacks = {
  onAssistantText: (fullText: string) => void
  onTurnComplete: (finalText: string) => void
  onLatestAssistantReply?: (text: string, meta?: LatestAssistantReplyMeta) => void
  onTurnActivity?: (activity: TurnActivityHeartbeat) => void
  onInitialSnapshotProcessed?: () => void
}

export const REPLY_SETTLE_TIMEOUT_MS = 3800
const HISTORY_SKEW_GUARD_MS = 2000

/** Returns true for the 8-character silent sentinel `NO_REPLY` (ignoring whitespace/case). */
export function isSilentNoReplyToken(text: string): boolean {
  return text.trim().toUpperCase() === 'NO_REPLY'
}

export function extractTextFromStructuredItem(item: AgentJournalRenderItem): string {
  if (item.body.kind !== 'message' || item.body.role !== 'assistant') {
    return ''
  }
  const parts: string[] = []
  for (const block of item.body.blocks) {
    if (block.type !== 'text') {
      continue
    }
    if (
      block.failure ||
      block.orcaStop ||
      block.compaction ||
      block.forkedFrom ||
      block.harnessSwitch
    ) {
      continue
    }
    if (
      typeof block.text === 'string' &&
      block.text.length > 0 &&
      !isSilentNoReplyToken(block.text)
    ) {
      parts.push(block.text)
    }
  }
  const joined = parts.join('\n')
  return isSilentNoReplyToken(joined) ? '' : joined
}

/**
 * Pure state machine tracking root-agent replies across `agentSession.subscribe` frames.
 * - Filters subagent rows via official `isRootAgentJournalItem` (`agentId === undefined`).
 * - Tracks `latestKnownTurnId` / `latestKnownTurnState` across turns and prevents premature 3.8s cutoff while `running`.
 * - Guards against late initial `snapshot` or reconnect `reset` replaying pre-send history.
 * - Supports explicit `stopListening()` on barge-in / timeout so stale turns never preempt the mic.
 */
export class StructuredReplyTracker {
  private runtimeFence: number | null = null
  private readonly fenceWaiters = new Set<(fence: number | null) => void>()
  private readonly itemsById = new Map<string, AgentJournalRenderItem>()
  private awaitingReply = false
  private sendStartedAtMs: number | null = null
  private baselineIds = new Set<string>()
  private baselineLengths = new Map<string, number>()
  private baselineMaxSequence = 0
  private hostClockOffsetMs: number | null = null
  private latestKnownTurnId: string | null = null
  private latestKnownTurnState: string | null = null
  private hostPublishesLatestTurn = false
  private turnIdBeforeSend: string | null = null
  private suppressedTurnId: string | null = null
  private suppressedItemIds = new Set<string>()
  private hasInitialSnapshot = false
  private sawNewTurn = false
  private lastReplyText = ''
  private lastKnownAssistantReplyKey = ''
  private settleTimer: ReturnType<typeof setTimeout> | null = null
  private disposed = false

  constructor(
    private readonly callbacks: StructuredReplyTrackerCallbacks,
    private readonly now: () => number = () => Date.now()
  ) {}

  getRuntimeFence(): number | null {
    return this.runtimeFence
  }

  waitForRuntimeFence(timeoutMs = 4_000): Promise<number | null> {
    if (this.runtimeFence !== null || this.disposed) {
      return Promise.resolve(this.runtimeFence)
    }
    return new Promise((resolve) => {
      let settled = false
      const onFence = (fence: number | null): void => {
        if (settled) {
          return
        }
        settled = true
        clearTimeout(timer)
        this.fenceWaiters.delete(onFence)
        resolve(fence)
      }
      const timer = setTimeout(() => {
        onFence(this.runtimeFence)
      }, timeoutMs)
      this.fenceWaiters.add(onFence)
    })
  }

  private setRuntimeFence(fence: number | null): void {
    this.runtimeFence = fence
    if (fence !== null && this.fenceWaiters.size > 0) {
      for (const waiter of this.fenceWaiters) {
        waiter(fence)
      }
    }
  }

  isAwaitingReply(): boolean {
    return this.awaitingReply
  }

  beginListening(): void {
    this.clearSettleTimer()
    this.captureBaselineFromCurrentItems()
    this.sendStartedAtMs = this.now()
    this.turnIdBeforeSend = this.latestKnownTurnId
    this.suppressedTurnId = null
    this.suppressedItemIds.clear()
    this.sawNewTurn = false
    this.lastReplyText = ''
    this.awaitingReply = true
  }

  stopListening(): void {
    this.awaitingReply = false
    this.clearSettleTimer()
    this.captureBaselineFromCurrentItems()
    this.turnIdBeforeSend = this.latestKnownTurnId
    this.suppressedTurnId = this.latestKnownTurnId
    this.suppressedItemIds = new Set(this.itemsById.keys())
    this.sawNewTurn = false
    this.lastReplyText = ''
  }

  dispose(): void {
    this.disposed = true
    this.awaitingReply = false
    this.clearSettleTimer()
    for (const waiter of this.fenceWaiters) {
      waiter(null)
    }
    this.fenceWaiters.clear()
  }

  applyEvent(event: AgentSessionSubscribeEvent): void {
    if (this.disposed || event.type === 'end') {
      return
    }

    const isInitialSnapshot =
      (event.type === 'snapshot' || event.type === 'reset') && !this.hasInitialSnapshot

    if (event.type === 'snapshot' || event.type === 'reset') {
      const nextFence =
        typeof event.fence === 'number' ? event.fence : (event.page.fence ?? this.runtimeFence)
      this.setRuntimeFence(nextFence)
      this.itemsById.clear()

      // Estimate host-vs-phone clock skew from historical items when available, and fall back to sequence watermark.
      let maxObservedInPage = 0
      for (const item of event.page.items) {
        if (item.observedAt > maxObservedInPage) {
          maxObservedInPage = item.observedAt
        }
      }
      if (!this.hasInitialSnapshot && !this.awaitingReply && maxObservedInPage > 0) {
        this.hostClockOffsetMs = maxObservedInPage - this.now()
      }
      const adjustedSendStart =
        this.sendStartedAtMs !== null ? this.sendStartedAtMs + (this.hostClockOffsetMs ?? 0) : null

      for (const item of event.page.items) {
        this.itemsById.set(item.itemId, item)
        const isOldBySequence =
          this.baselineMaxSequence > 0 && item.sequence <= this.baselineMaxSequence
        const isOldByAdjustedClock =
          adjustedSendStart !== null && item.observedAt < adjustedSendStart - HISTORY_SKEW_GUARD_MS
        // Late initial snapshot or reconnect reset: absorb historical items without relying on raw unsynced phone clocks.
        if (this.awaitingReply && (isOldBySequence || isOldByAdjustedClock)) {
          this.baselineIds.add(item.itemId)
          if (item.body.kind === 'message' && item.body.role === 'assistant') {
            this.baselineLengths.set(item.itemId, extractTextFromStructuredItem(item).length)
          }
        }
      }
      if (event.page.latestTurn !== undefined) {
        this.hostPublishesLatestTurn = true
        this.latestKnownTurnId = event.page.latestTurn?.itemId ?? null
        this.latestKnownTurnState = event.page.latestTurn?.turn.state ?? null
        if (!this.awaitingReply) {
          this.turnIdBeforeSend = this.latestKnownTurnId
        } else if (
          this.turnIdBeforeSend === null &&
          event.page.latestTurn !== null &&
          adjustedSendStart !== null &&
          event.page.latestTurn.observedAt < adjustedSendStart - HISTORY_SKEW_GUARD_MS
        ) {
          // Historical latestTurn landed after beginListening; anchor before-send turn id to it.
          this.turnIdBeforeSend = event.page.latestTurn.itemId
        }
      }
      if (!this.awaitingReply) {
        this.captureBaselineFromCurrentItems()
      }
      this.hasInitialSnapshot = true
    } else if (event.type === 'batch') {
      if (typeof event.fence === 'number') {
        this.setRuntimeFence(event.fence)
      }
      for (const removedId of event.batch.removedItemIds) {
        this.itemsById.delete(removedId)
      }
      for (const item of event.batch.items) {
        this.itemsById.set(item.itemId, item)
      }
      if (event.latestTurn !== undefined) {
        this.hostPublishesLatestTurn = true
        this.latestKnownTurnId = event.latestTurn?.itemId ?? null
        this.latestKnownTurnState = event.latestTurn?.turn.state ?? null
      }
    }

    this.notifyLatestAssistantReply(isInitialSnapshot)
    if (isInitialSnapshot) {
      this.callbacks.onInitialSnapshotProcessed?.()
    }

    if (!this.awaitingReply) {
      // Auto-arm for brand-new live assistant replies arriving while voice mode is active (even collapsed),
      // while strictly ignoring historical snapshots and barge-in suppressed turns.
      const canAutoArm =
        event.type === 'batch' &&
        this.hasInitialSnapshot &&
        this.hasUnsuppressedNewAssistantReply(event.latestTurn?.itemId ?? null)
      if (!canAutoArm) {
        if (event.type === 'batch' && event.latestTurn !== undefined) {
          this.turnIdBeforeSend = this.latestKnownTurnId
        }
        return
      }
      this.awaitingReply = true
      this.sendStartedAtMs = this.now()
      this.sawNewTurn = false
      this.lastReplyText = ''
    }

    const latestTurn = event.type === 'batch' ? event.latestTurn : event.page.latestTurn
    if (latestTurn && latestTurn.itemId !== this.turnIdBeforeSend) {
      const adjustedSendStart =
        this.sendStartedAtMs !== null ? this.sendStartedAtMs + (this.hostClockOffsetMs ?? 0) : null
      const isHistorical =
        event.type !== 'batch' &&
        adjustedSendStart !== null &&
        latestTurn.observedAt < adjustedSendStart - HISTORY_SKEW_GUARD_MS
      if (!isHistorical) {
        this.sawNewTurn = true
      }
    }

    const { text, hasRunningTools, allMessagesCompleted } = this.computeNewAssistantReply()
    const turnExplicitlyRunning =
      this.hostPublishesLatestTurn && this.latestKnownTurnState === 'running'

    if (
      event.type === 'batch' &&
      (turnExplicitlyRunning || hasRunningTools || event.batch.items.length > 0)
    ) {
      this.callbacks.onTurnActivity?.({
        turnRunning: turnExplicitlyRunning,
        hasRunningTools
      })
    }

    if (text.length > 0 && !isSilentNoReplyToken(text) && text !== this.lastReplyText) {
      this.lastReplyText = text
      this.callbacks.onAssistantText(text)
    }

    const turnEnded =
      this.sawNewTurn &&
      latestTurn !== undefined &&
      latestTurn !== null &&
      latestTurn.itemId !== this.turnIdBeforeSend &&
      (latestTurn.turn.state === 'completed' || latestTurn.turn.state === 'interrupted')

    // Complete cleanly even on tool-only / empty-text turns so we never stall 65s in waiting_reply.
    if (turnEnded && !hasRunningTools) {
      this.completeTurn(text)
      return
    }

    // Never prematurely settle while the host explicitly reports the turn is still running.
    if (turnExplicitlyRunning) {
      this.clearSettleTimer()
      return
    }

    if (
      !this.hostPublishesLatestTurn &&
      allMessagesCompleted &&
      !hasRunningTools &&
      text.length > 0
    ) {
      this.scheduleSettleCheck(text)
    } else {
      this.clearSettleTimer()
    }
  }

  private notifyLatestAssistantReply(isInitialSnapshot: boolean): void {
    if (!this.callbacks.onLatestAssistantReply) {
      return
    }
    const ordered = [...this.itemsById.values()].sort((a, b) => {
      if (a.sequence !== b.sequence) {
        return a.sequence - b.sequence
      }
      return (a.sequenceIndex ?? 0) - (b.sequenceIndex ?? 0)
    })
    for (let i = ordered.length - 1; i >= 0; i -= 1) {
      const item = ordered[i]
      if (!item || !isRootAgentJournalItem(item)) {
        continue
      }
      if (item.body.kind !== 'message' || item.body.role !== 'assistant') {
        continue
      }
      const text = extractTextFromStructuredItem(item).trim()
      if (text.length > 0 && !isSilentNoReplyToken(text)) {
        const itemCompleted =
          item.body.state === 'completed' ||
          item.body.completedAt !== undefined ||
          item.body.state !== 'running'
        const key = `${item.itemId}\0${text}`
        if (isInitialSnapshot || key !== this.lastKnownAssistantReplyKey) {
          this.lastKnownAssistantReplyKey = key
          this.callbacks.onLatestAssistantReply(text, {
            itemId: item.itemId,
            isInitialSnapshot,
            itemCompleted
          })
        }
        return
      }
    }
  }

  private hasUnsuppressedNewAssistantReply(batchTurnId: string | null): boolean {
    if (this.suppressedTurnId !== null && batchTurnId === this.suppressedTurnId) {
      return false
    }
    for (const item of this.itemsById.values()) {
      if (!isRootAgentJournalItem(item)) {
        continue
      }
      if (item.body.kind !== 'message' || item.body.role !== 'assistant') {
        continue
      }
      if (this.suppressedItemIds.has(item.itemId)) {
        continue
      }
      if (this.baselineIds.has(item.itemId)) {
        continue
      }
      if (extractTextFromStructuredItem(item).trim().length > 0) {
        return true
      }
    }
    return false
  }

  private captureBaselineFromCurrentItems(): void {
    this.baselineIds = new Set(this.itemsById.keys())
    this.baselineLengths = new Map()
    for (const [id, item] of this.itemsById.entries()) {
      if (item.sequence > this.baselineMaxSequence) {
        this.baselineMaxSequence = item.sequence
      }
      if (item.body.kind === 'message' && item.body.role === 'assistant') {
        this.baselineLengths.set(id, extractTextFromStructuredItem(item).length)
      }
    }
  }

  private computeNewAssistantReply(): {
    text: string
    hasRunningTools: boolean
    allMessagesCompleted: boolean
  } {
    const ordered = [...this.itemsById.values()].sort((a, b) => {
      if (a.sequence !== b.sequence) {
        return a.sequence - b.sequence
      }
      return (a.sequenceIndex ?? 0) - (b.sequenceIndex ?? 0)
    })

    const parts: string[] = []
    let hasNewAssistantMessage = false
    let allMessagesCompleted = true
    let hasRunningTools = false

    for (const item of ordered) {
      // Ignore subagent / child-agent output so only the main conversation agent is spoken.
      if (!isRootAgentJournalItem(item)) {
        continue
      }
      if (item.body.kind === 'tool-call' && !this.baselineIds.has(item.itemId)) {
        if (item.body.state === 'running') {
          hasRunningTools = true
        }
        continue
      }
      if (item.body.kind !== 'message' || item.body.role !== 'assistant') {
        continue
      }
      const text = extractTextFromStructuredItem(item)
      const prevLen = this.baselineLengths.get(item.itemId)
      const isNew = !this.baselineIds.has(item.itemId)
      const grew = prevLen !== undefined && text.length > prevLen
      if (!isNew && !grew) {
        continue
      }
      if (text.trim().length > 0) {
        hasNewAssistantMessage = true
        parts.push(isNew ? text : text.slice(prevLen ?? 0))
        if (item.body.state !== 'completed' && item.body.completedAt === undefined) {
          allMessagesCompleted = false
        }
      }
    }

    return {
      text: parts.join('\n').trim(),
      hasRunningTools,
      allMessagesCompleted: hasNewAssistantMessage && allMessagesCompleted
    }
  }

  private completeTurn(finalText: string): void {
    if (!this.awaitingReply || this.disposed) {
      return
    }
    this.awaitingReply = false
    this.clearSettleTimer()
    this.captureBaselineFromCurrentItems()
    this.turnIdBeforeSend = this.latestKnownTurnId
    this.sawNewTurn = false
    this.callbacks.onTurnComplete(finalText)
  }

  private clearSettleTimer(): void {
    if (this.settleTimer !== null) {
      clearTimeout(this.settleTimer)
      this.settleTimer = null
    }
  }

  private scheduleSettleCheck(text: string): void {
    this.clearSettleTimer()
    if (!this.awaitingReply || text.length === 0) {
      return
    }
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null
      if (!this.awaitingReply || this.disposed) {
        return
      }
      if (this.hostPublishesLatestTurn && this.latestKnownTurnState === 'running') {
        return
      }
      const snapshot = this.computeNewAssistantReply()
      if (!snapshot.hasRunningTools && snapshot.text.length > 0) {
        this.completeTurn(snapshot.text)
      }
    }, REPLY_SETTLE_TIMEOUT_MS)
  }
}
