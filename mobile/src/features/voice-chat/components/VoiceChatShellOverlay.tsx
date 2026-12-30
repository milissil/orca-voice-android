import { useEffect, useState } from 'react'
import { Platform } from 'react-native'
import {
  resolveVoiceChatShellTarget,
  type VoiceChatShellRouteLike
} from '../session/voice-chat-route-target'
import { VoiceChatOverlay } from './VoiceChatOverlay'

const TOP_NOTICE_CLEARANCE_DP = 44

export type VoiceChatShellOverlayProps = {
  hostId: string
  route: VoiceChatShellRouteLike
  liveLocation: string | null
  noticeShown: boolean
}

/**
 * Single shell-level mount that tracks in-document chat navigation (Bot Main Chat, Bot Sub-Chats,
 * Workspace Chats, Shared Agent Chats) and renders nothing on Host List or non-chat screens.
 */
export function VoiceChatShellOverlay({
  hostId,
  route,
  liveLocation,
  noticeShown
}: VoiceChatShellOverlayProps) {
  const [rememberedOpen, setRememberedOpen] = useState<{ key: string; href: string } | null>(null)
  const openParam = route.params?.open ?? ''
  const scopeKey = `${hostId}\n${route.pathname}`

  useEffect(() => {
    if (openParam) {
      setRememberedOpen({ key: scopeKey, href: openParam })
    }
  }, [openParam, scopeKey])

  if (Platform.OS !== 'android') {
    return null
  }

  const rememberedOpenHref = rememberedOpen?.key === scopeKey ? rememberedOpen.href : null
  const target = resolveVoiceChatShellTarget({
    hostId,
    route,
    liveLocation,
    rememberedOpenHref
  })

  if (target === null) {
    return null
  }

  const topNoticeOffset = noticeShown ? TOP_NOTICE_CLEARANCE_DP : 0

  // Keep a single persistent VoiceChatOverlay instance across chat routes so navigating between
  // chats never unmounts VoiceChatEngine or kills an active background floating voice call.
  if (target.kind === 'shared') {
    return (
      <VoiceChatOverlay
        hostId={target.hostId}
        environmentId={target.environmentId}
        directSessionId={target.directSessionId}
        directSessionTitle={target.directSessionTitle}
        topNoticeOffset={topNoticeOffset}
      />
    )
  }

  return (
    <VoiceChatOverlay
      hostId={target.hostId}
      worktreeId={target.worktreeId}
      executionHost={target.executionHost}
      paneKey={target.paneKey}
      topNoticeOffset={topNoticeOffset}
    />
  )
}
