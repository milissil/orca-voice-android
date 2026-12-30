import { useEffect, useMemo, useState } from 'react'
import type { ExecutionHostId } from '../../../../src/shared/execution-host/execution-host'
import { sharedAgentClient } from '../../bots/shared-agents/shared-agent-bot-read'
import { useOptionalHostProtocolGates } from '../../components/host-connection/host-protocol-gates-context'
import type { RpcClient } from '../../transport/rpc/rpc-client-contract'
import { useHostClient } from '../../transport/connection/host-client-hooks'
import { useWorkspaceServer } from '../../worktree/execution-hosts/workspace-server'
import { resolveVoiceChatRpcClient } from './session/session-target-selector'
import {
  createStructuredVoiceChatChannel,
  createTerminalVoiceChatChannel,
  pickVoiceChatTarget,
  subscribeWorktreeVoiceChatTargets
} from './session/voice-chat-session-bridge'
import type { VoiceChatSessionTarget } from './types'
import type { VoiceChatEngine } from './voice-chat-engine'

const NO_CAPABILITIES: readonly string[] = []

type SessionBindingArgs = {
  enabled: boolean
  hostId: string
  worktreeId?: string
  executionHost?: ExecutionHostId
  paneKey?: string
  environmentId?: string
  directSessionId?: string
  directSessionTitle?: string
  selectedTabId: string | null
  engine: VoiceChatEngine
}

export function useVoiceChatSessionBinding(args: SessionBindingArgs): {
  targets: readonly VoiceChatSessionTarget[]
  activeTarget: VoiceChatSessionTarget | null
  connected: boolean
  rpcClient: RpcClient | null
} {
  const {
    enabled,
    hostId,
    worktreeId,
    executionHost,
    paneKey,
    environmentId,
    directSessionId,
    directSessionTitle,
    selectedTabId,
    engine
  } = args

  const { client: desktopClient, state: desktopConnState } = useHostClient(hostId)
  const desktopGates = useOptionalHostProtocolGates()
  const { server } = useWorkspaceServer({
    client: desktopClient,
    connState: desktopConnState,
    desktopCapabilities: desktopGates?.hostCapabilities ?? NO_CAPABILITIES,
    desktopGates,
    executionHost
  })

  // Shared agent pages route via `sharedAgentClient(paired, environmentId)`; local/SSH workspaces fall back to `desktopClient`.
  const { client: rpcClient, connState } = useMemo(
    () =>
      resolveVoiceChatRpcClient({
        desktopClient,
        desktopConnState,
        server,
        environmentId,
        createSharedClient: sharedAgentClient
      }),
    [desktopClient, desktopConnState, server, environmentId]
  )
  const connected = rpcClient !== null && connState === 'connected'

  const [worktreeTabState, setWorktreeTabState] = useState<{
    worktreeId: string
    targets: VoiceChatSessionTarget[]
    activeTabId: string | null
  } | null>(null)

  const worktreeTargets =
    worktreeId && worktreeTabState?.worktreeId === worktreeId ? worktreeTabState.targets : []
  const activeTabId =
    worktreeId && worktreeTabState?.worktreeId === worktreeId ? worktreeTabState.activeTabId : null

  const targets: VoiceChatSessionTarget[] = useMemo(() => {
    if (directSessionId) {
      return [
        {
          kind: 'structured',
          tabId: directSessionId,
          title: directSessionTitle || '共享会话',
          sessionId: directSessionId,
          agent: 'agent'
        }
      ]
    }
    return worktreeTargets
  }, [directSessionId, directSessionTitle, worktreeTargets])

  const activeTarget = useMemo(
    () => pickVoiceChatTarget({ targets, activeTabId, selectedTabId, paneKey }),
    [targets, activeTabId, selectedTabId, paneKey]
  )

  useEffect(() => {
    if (directSessionId || !worktreeId || !rpcClient) {
      return
    }
    return subscribeWorktreeVoiceChatTargets({
      client: rpcClient,
      worktreeId,
      onUpdate: (snap) => {
        setWorktreeTabState({
          worktreeId,
          targets: snap.targets,
          activeTabId: snap.activeTabId
        })
      }
    })
  }, [directSessionId, worktreeId, rpcClient])

  const activeTargetKey = activeTarget
    ? activeTarget.kind === 'structured'
      ? `structured:${activeTarget.sessionId}`
      : `terminal:${activeTarget.terminalHandle}:${activeTarget.nativeSessionId ?? ''}`
    : null

  useEffect(() => {
    if (!enabled || !rpcClient || !activeTarget) {
      engine.setChannel(null)
      return
    }

    const replyCallbacks = {
      onAssistantText: (fullText: string) => engine.handleAssistantText(fullText),
      onTurnComplete: (finalText: string) => engine.handleTurnComplete(finalText),
      onLatestAssistantReply: (
        text: string,
        meta?: Parameters<VoiceChatEngine['handleLatestAssistantReply']>[1]
      ) => engine.handleLatestAssistantReply(text, meta),
      onTurnActivity: (activity: Parameters<VoiceChatEngine['handleTurnActivity']>[0]) =>
        engine.handleTurnActivity(activity),
      onInitialSnapshotProcessed: () => engine.handleInitialSnapshotProcessed(),
      onError: (msg: string) => engine.handleChannelError(msg)
    }

    const channel =
      activeTarget.kind === 'structured'
        ? createStructuredVoiceChatChannel({
            client: rpcClient,
            sessionId: activeTarget.sessionId,
            callbacks: replyCallbacks
          })
        : createTerminalVoiceChatChannel({
            client: rpcClient,
            terminalHandle: activeTarget.terminalHandle,
            agent: activeTarget.agent,
            nativeSessionId: activeTarget.nativeSessionId,
            transcriptPath: activeTarget.transcriptPath,
            callbacks: replyCallbacks
          })

    engine.setChannel(channel)
    return () => {
      channel.dispose()
      engine.setChannel(null)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed cleanly by stable activeTargetKey
  }, [enabled, rpcClient, activeTargetKey, engine])

  return { targets, activeTarget, connected, rpcClient }
}
