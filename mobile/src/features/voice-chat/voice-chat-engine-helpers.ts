import {
  VoiceChatRecorderCoordinator,
  type RecorderCoordinatorHost
} from './audio/voice-chat-recorder-coordinator'
import type { VoiceChatSessionChannel } from './session/voice-chat-session-bridge'
import type { VoiceChatSettings } from './types'
import type { QuickOrbHoldCoordinator } from './voice-chat-bg-service-helper'
import type { VoiceChatEngineDeps, VoiceChatEngineSnapshot } from './voice-chat-engine-types'
import { VoiceChatReplyCoordinator } from './voice-chat-reply-coordinator'

export function shouldHoldVoiceKeepAwake(
  disposed: boolean,
  snapshot: VoiceChatEngineSnapshot,
  settings: VoiceChatSettings
): boolean {
  return (
    !disposed &&
    snapshot.enabled &&
    (settings.captureMode === 'hands_free' ||
      snapshot.recorderPhase === 'capturing' ||
      snapshot.state === 'speaking')
  )
}

export function runQuickOrbHoldBegin(args: {
  quickOrbHold: QuickOrbHoldCoordinator
  isDisposed: () => boolean
  getSnapshot: () => VoiceChatEngineSnapshot
  isPlaybackBusy: () => boolean
  stopPlayback: () => void
  getChannel: () => VoiceChatSessionChannel | null
  recorder: VoiceChatRecorderCoordinator
  reply: VoiceChatReplyCoordinator
  enableForImmediateCapture: () => Promise<boolean>
}): Promise<boolean> {
  return args.quickOrbHold.begin({
    isDisposed: args.isDisposed,
    isEnabled: () => args.getSnapshot().enabled,
    hasSpeakingMessageOrPreview: () => {
      const s = args.getSnapshot()
      return Boolean(s.speakingMessageId || s.isPreviewing)
    },
    isSpeakingOrBusy: () => args.getSnapshot().state === 'speaking' || args.isPlaybackBusy(),
    stopSpecificMessage: () => args.reply.stopSpecificMessage(),
    bargeInReply: () => {
      args.reply.resetAll()
      args.getChannel()?.stopListeningForReply()
      args.stopPlayback()
    },
    enableForImmediateCapture: args.enableForImmediateCapture,
    beginHoldToTalk: () => args.recorder.beginHoldToTalk(),
    commitHoldToTalk: () => args.recorder.commitHoldToTalk(),
    cancelHoldToTalk: () => args.recorder.cancelHoldToTalk()
  })
}

export function createVoiceEngineCoordinators(args: {
  deps: VoiceChatEngineDeps
  getSnapshot: () => VoiceChatEngineSnapshot
  getSettings: () => VoiceChatSettings
  getChannel: () => VoiceChatSessionChannel | null
  isDisposed: () => boolean
  patch: (delta: Partial<VoiceChatEngineSnapshot>) => void
  patchSilent: (delta: Partial<VoiceChatEngineSnapshot>) => void
  failWith: (message: string) => void
}): {
  recorder: VoiceChatRecorderCoordinator
  reply: VoiceChatReplyCoordinator
} {
  let replyRef: VoiceChatReplyCoordinator | null = null
  const recorderHost: RecorderCoordinatorHost = {
    getSnapshot: args.getSnapshot,
    getSettings: args.getSettings,
    getDriver: () => args.deps.getNativeDriver(),
    getChannel: args.getChannel,
    getAppState: () => args.deps.getAppState(),
    isDisposed: args.isDisposed,
    isPlaybackBusy: () => args.deps.playbackQueue.isBusy(),
    stopPlayback: () => args.deps.playbackQueue.stopAll(),
    onBeforeAudioSend: () => {
      args.deps.playbackQueue.stopAll()
      replyRef?.resetForNewTurn()
    },
    onAudioSent: () => replyRef?.armReplyTimeout(),
    onClearPreviewAndReplyTimeout: () => {
      replyRef?.clearReplyTimeout()
      replyRef?.clearPreviewFlags()
    },
    onCancelReplyForBargeIn: () => {
      replyRef?.resetAll()
      args.getChannel()?.stopListeningForReply()
      args.deps.playbackQueue.stopAll()
    },
    patch: args.patch,
    patchSilent: args.patchSilent,
    failWith: args.failWith
  }
  const recorder = new VoiceChatRecorderCoordinator(recorderHost)
  const reply = new VoiceChatReplyCoordinator({
    isEnabled: () => args.getSnapshot().enabled,
    isDisposed: args.isDisposed,
    getState: () => args.getSnapshot().state,
    getErrorMessage: () => args.getSnapshot().errorMessage,
    isAudioFocusPaused: () => args.getSnapshot().audioFocusPaused !== 'none',
    isActivelyCapturing: () => {
      const s = args.getSnapshot()
      return s.recorderPhase === 'capturing' || s.state === 'sending'
    },
    isFinishingCapture: () => recorder.isFinishingCapture(),
    getEdgeVoice: () => args.getSettings().edgeVoice,
    getSpeakingMessageId: () => args.getSnapshot().speakingMessageId,
    getDriver: () => args.deps.getNativeDriver(),
    getChannel: args.getChannel,
    playbackQueue: args.deps.playbackQueue,
    patch: args.patch,
    scheduleListen: (ms, options) => recorder.scheduleListen(ms, options),
    cancelActiveRecordingForPreview: () => {
      recorder.cancelActiveCapture()
      reply.clearReplyTimeout()
      args.getChannel()?.stopListeningForReply()
    }
  })
  replyRef = reply
  return { recorder, reply }
}
