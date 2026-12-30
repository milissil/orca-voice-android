import { structuredSessionIdFromNotificationPane } from '../../../../../src/shared/agent-session/view/structured-session-notification-pane'
import type { AgentStatusEntry } from '../../../../../src/shared/agent-status/contracts/agent-status-types'
import type {
  RuntimeMobileSessionAgentTab,
  RuntimeMobileSessionTerminalTab
} from '../../../../../src/shared/remote-runtime/session-graph/runtime-mobile-session-tab-contracts'
import { parsePaneKey } from '../../../../../src/shared/workspace-layout/stable-pane-id'
import type { ConnectionState } from '../../../transport/connection/connection-state'
import type { RpcClient } from '../../../transport/rpc/rpc-client-contract'
import type { VoiceChatSessionTarget } from '../types'

type RawAgentTab = Partial<RuntimeMobileSessionAgentTab> & { type?: unknown }
type RawTerminalTab = Partial<RuntimeMobileSessionTerminalTab> & {
  type?: unknown
  terminal?: unknown
}
type RawTab = RawAgentTab | RawTerminalTab

type RawTabsSnapshot = {
  tabs?: unknown
  activeTabId?: unknown
}

export type SessionTargetsSnapshot = {
  targets: VoiceChatSessionTarget[]
  activeTabId: string | null
}

function readAgentStatus(raw: unknown): AgentStatusEntry | null {
  return raw && typeof raw === 'object' ? (raw as AgentStatusEntry) : null
}

export function extractSessionTargetsFromTabsPayload(payload: unknown): SessionTargetsSnapshot {
  if (!payload || typeof payload !== 'object') {
    return { targets: [], activeTabId: null }
  }
  const snap = payload as RawTabsSnapshot
  let activeTabId = typeof snap.activeTabId === 'string' ? snap.activeTabId : null
  const rawTabs = Array.isArray(snap.tabs) ? snap.tabs : []
  const targets: VoiceChatSessionTarget[] = []

  for (const item of rawTabs) {
    if (!item || typeof item !== 'object') {
      continue
    }
    const tab = item as RawTab
    const tabId = typeof tab.id === 'string' ? tab.id : null
    if (!tabId) {
      continue
    }
    // Official `session.tabs` snapshots mark the active tab via per-tab `isActive: true`.
    if (activeTabId === null && tab.isActive === true) {
      activeTabId = tabId
    }
    const title =
      typeof tab.title === 'string' && tab.title.trim().length > 0 ? tab.title.trim() : '会话'

    // Official structured chat tabs use `type: 'agent-session'`.
    if (tab.type === 'agent-session') {
      const agentTab = tab as RawAgentTab
      if (typeof agentTab.sessionId === 'string' && agentTab.sessionId.length > 0) {
        targets.push({
          kind: 'structured',
          tabId,
          title,
          sessionId: agentTab.sessionId,
          agent: typeof agentTab.agent === 'string' ? agentTab.agent : 'agent'
        })
      }
      continue
    }

    if (tab.type === 'terminal') {
      const termTab = tab as RawTerminalTab
      if (typeof termTab.terminal !== 'string' || termTab.terminal.length === 0) {
        continue
      }
      const status = readAgentStatus(termTab.agentStatus)
      const detectedAgent =
        typeof status?.agentType === 'string' && status.agentType.length > 0
          ? status.agentType
          : null
      const launchAgent =
        typeof termTab.launchAgent === 'string' && termTab.launchAgent.length > 0
          ? termTab.launchAgent
          : null
      const providerSession = status?.providerSession
      const nativeSessionId =
        typeof providerSession?.id === 'string' && providerSession.id.length > 0
          ? providerSession.id
          : null
      const transcriptPath =
        typeof providerSession?.transcriptPath === 'string' &&
        providerSession.transcriptPath.length > 0
          ? providerSession.transcriptPath
          : null

      targets.push({
        kind: 'terminal',
        tabId,
        title,
        ...(typeof termTab.parentTabId === 'string' ? { parentTabId: termTab.parentTabId } : {}),
        ...(typeof termTab.leafId === 'string' ? { leafId: termTab.leafId } : {}),
        terminalHandle: termTab.terminal,
        agent: detectedAgent ?? launchAgent,
        nativeSessionId,
        transcriptPath
      })
    }
  }

  return { targets, activeTabId }
}

/** Synthesizes a Bot / structured session target from a canonical `chatPaneKey` before tabs hydrate. */
export function fallbackTargetFromPaneKey(paneKey?: string): VoiceChatSessionTarget | null {
  if (!paneKey) {
    return null
  }
  const sessionId = structuredSessionIdFromNotificationPane(paneKey)
  if (!sessionId) {
    return null
  }
  return {
    kind: 'structured',
    tabId: paneKey,
    title: '主聊天',
    sessionId,
    agent: 'agent'
  }
}

export function pickVoiceChatTarget(input: {
  targets: readonly VoiceChatSessionTarget[]
  activeTabId: string | null
  selectedTabId: string | null
  paneKey?: string
}): VoiceChatSessionTarget | null {
  const { targets, activeTabId, selectedTabId, paneKey } = input
  if (targets.length === 0) {
    return fallbackTargetFromPaneKey(paneKey)
  }
  if (selectedTabId) {
    const picked = targets.find((t) => t.tabId === selectedTabId)
    if (picked) {
      return picked
    }
  }
  if (activeTabId) {
    const active = targets.find((t) => t.tabId === activeTabId)
    if (active) {
      return active
    }
  }
  if (paneKey) {
    const sessionId = structuredSessionIdFromNotificationPane(paneKey)
    if (sessionId) {
      const bySession = targets.find((t) => t.kind === 'structured' && t.sessionId === sessionId)
      if (bySession) {
        return bySession
      }
    }
    const parsedPane = parsePaneKey(paneKey)
    const byPane = targets.find((t) => {
      if (t.tabId === paneKey) {
        return true
      }
      if (t.kind === 'structured') {
        return (
          (parsedPane !== null && t.tabId === parsedPane.tabId) || paneKey.includes(t.sessionId)
        )
      }
      return (
        parsedPane !== null &&
        (t.parentTabId ?? t.tabId) === parsedPane.tabId &&
        (!t.leafId || t.leafId === parsedPane.leafId)
      )
    })
    if (byPane) {
      return byPane
    }
  }
  return targets.find((t) => t.kind === 'structured') ?? targets[0] ?? null
}

/**
 * Resolves the effective RPC client matching official `useWorkspaceClient` + `sharedAgentClient`:
 * - Shared agent chat (`environmentId`): route through `createSharedClient(desktopClient, environmentId)`.
 * - Paired runtime server (`server !== null`): use `server.client` / `server.state`.
 * - Desktop / `local` / `ssh:...` (`server === null`): fall back to `desktopClient`.
 */
export function resolveVoiceChatRpcClient(input: {
  desktopClient: RpcClient | null
  desktopConnState: ConnectionState
  server: { client: RpcClient | null; state: ConnectionState } | null
  environmentId?: string
  createSharedClient: (client: RpcClient, environmentId: string) => RpcClient
}): { client: RpcClient | null; connState: ConnectionState } {
  const { desktopClient, desktopConnState, server, environmentId, createSharedClient } = input
  if (environmentId) {
    return {
      client: desktopClient ? createSharedClient(desktopClient, environmentId) : null,
      connState: desktopConnState
    }
  }
  if (server !== null) {
    return {
      client: server.client,
      connState: server.state
    }
  }
  return {
    client: desktopClient,
    connState: desktopConnState
  }
}

/**
 * Mirrors Kotlin `VoiceAudioPlayer.resolveAudioFilePath` contract for file URI validation:
 * accepts `file:///...`, JVM `file:/...`, and raw absolute paths.
 */
export function resolveAudioFilePathFromUri(uriString: string): string | null {
  const trimmed = uriString.trim()
  if (!trimmed) {
    return null
  }
  if (trimmed.startsWith('file:')) {
    try {
      const parsed = new URL(trimmed)
      return decodeURIComponent(parsed.pathname)
    } catch {
      const stripped = trimmed.replace(/^file:\/+/, '/')
      return stripped.length > 1 ? stripped : null
    }
  }
  return trimmed
}
