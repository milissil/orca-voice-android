import { StyleSheet, Text, View } from 'react-native'
import { AlertCircle, RotateCcw } from 'lucide-react-native'
import type { HoldToTalkPhase } from '../audio/hold-to-talk-controller'
import type { VoiceVisualPalette } from './voice-chat-visual-tokens'
import { VoiceWaveBars } from './VoiceWaveBars'

type WeChatVoiceHoldModalProps = {
  phase: HoldToTalkPhase
  elapsedMs: number
  rmsDb: number
  shortToastVisible: boolean
  palette: VoiceVisualPalette
}

/** Centered WeChat-style translucent recording indicator while holding to talk. */
export function WeChatVoiceHoldModal({
  phase,
  elapsedMs,
  rmsDb,
  shortToastVisible,
  palette
}: WeChatVoiceHoldModalProps) {
  if (phase === 'idle' && !shortToastVisible) {
    return null
  }

  if (phase === 'idle' && shortToastVisible) {
    return (
      <View pointerEvents="none" style={styles.overlayCenter}>
        <View style={[styles.shortToast, { backgroundColor: palette.holdModalBg }]}>
          <AlertCircle size={18} color="#FFFFFF" />
          <Text style={styles.shortToastText}>说话时间太短</Text>
        </View>
      </View>
    )
  }

  const cancelling = phase === 'cancelling'
  const secondsLabel = `${(elapsedMs / 1000).toFixed(1)}s`

  return (
    <View pointerEvents="none" style={styles.overlayCenter}>
      <View
        style={[
          styles.bubble,
          { backgroundColor: cancelling ? palette.holdModalCancelBg : palette.holdModalBg }
        ]}
      >
        <View style={styles.visualArea}>
          {cancelling ? (
            <View style={styles.cancelIconCircle}>
              <RotateCcw size={28} color="#FFFFFF" />
            </View>
          ) : (
            <VoiceWaveBars
              mode="reactive"
              rmsDb={rmsDb}
              color="#7CF0A8"
              barCount={7}
              maxHeight={38}
              barWidth={4.5}
              gap={5}
            />
          )}
        </View>

        <Text style={styles.timerText}>{cancelling ? '松手取消' : secondsLabel}</Text>
        <Text style={styles.hintText}>
          {cancelling ? '松开手指放弃本次发送' : '松开发送 · 上滑取消'}
        </Text>
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  overlayCenter: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 60,
    elevation: 20
  },
  bubble: {
    width: 176,
    paddingHorizontal: 18,
    paddingVertical: 20,
    borderRadius: 22,
    alignItems: 'center',
    gap: 10,
    shadowColor: '#000000',
    shadowOpacity: 0.28,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 6 },
    elevation: 14
  },
  visualArea: {
    height: 48,
    alignItems: 'center',
    justifyContent: 'center'
  },
  cancelIconCircle: {
    width: 46,
    height: 46,
    borderRadius: 23,
    backgroundColor: 'rgba(255, 255, 255, 0.2)',
    alignItems: 'center',
    justifyContent: 'center'
  },
  timerText: {
    fontSize: 17,
    fontWeight: '700',
    color: '#FFFFFF',
    fontVariant: ['tabular-nums']
  },
  hintText: {
    fontSize: 12,
    color: 'rgba(255, 255, 255, 0.86)',
    textAlign: 'center'
  },
  shortToast: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 11,
    borderRadius: 16,
    shadowColor: '#000000',
    shadowOpacity: 0.22,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 4 },
    elevation: 12
  },
  shortToastText: {
    fontSize: 13,
    fontWeight: '600',
    color: '#FFFFFF'
  }
})
