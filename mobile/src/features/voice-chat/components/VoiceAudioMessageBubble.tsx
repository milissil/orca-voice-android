import { memo, useEffect, useState, useSyncExternalStore } from 'react'
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native'
import Svg, { Path } from 'react-native-svg'
import type { RpcClient } from '../../../transport/rpc/rpc-client-contract'
import { useMobileColorScheme } from '../../../theme/use-mobile-color-scheme'
import type { ParsedRawAudioVoiceMessage } from '../audio/voice-audio-bubble-parser'
import { nativeVoiceAudioBubblePlayer } from '../audio/native-voice-audio-bubble-runtime'

type Props = {
  bubbleKey: string
  parsed: ParsedRawAudioVoiceMessage
  isUser: boolean
  client: RpcClient | null
  onLongPress?: () => void
}

function VoiceArcGlyph({
  color,
  activeArcs,
  flip
}: {
  color: string
  activeArcs: 1 | 2 | 3
  flip: boolean
}) {
  return (
    <View style={flip ? styles.flipX : undefined}>
      <Svg width={18} height={18} viewBox="0 0 24 24" fill="none">
        <Path
          d="M6.5 9.5a3.5 3.5 0 0 1 0 5"
          stroke={color}
          strokeWidth={2.2}
          strokeLinecap="round"
          opacity={activeArcs >= 1 ? 1 : 0.25}
        />
        <Path
          d="M10.5 6.8a7.2 7.2 0 0 1 0 10.4"
          stroke={color}
          strokeWidth={2.2}
          strokeLinecap="round"
          opacity={activeArcs >= 2 ? 1 : 0.25}
        />
        <Path
          d="M14.5 4.2a11 11 0 0 1 0 15.6"
          stroke={color}
          strokeWidth={2.2}
          strokeLinecap="round"
          opacity={activeArcs >= 3 ? 1 : 0.25}
        />
      </Svg>
    </View>
  )
}

/**
 * WeChat-style inline voice message bubble replacing the raw 6-line audio path at display time
 * without touching underlying `block.text` (preserving AI `read_file`, desktop GC, and long-press menu).
 */
export const VoiceAudioMessageBubble = memo(function VoiceAudioMessageBubble({
  bubbleKey,
  parsed,
  isUser,
  client,
  onLongPress
}: Props) {
  const scheme = useMobileColorScheme()
  const isDark = scheme === 'dark'
  const playerState = useSyncExternalStore(
    nativeVoiceAudioBubblePlayer.subscribe,
    nativeVoiceAudioBubblePlayer.getSnapshot,
    nativeVoiceAudioBubblePlayer.getSnapshot
  )

  const isActive = playerState.activeKey === bubbleKey
  const isLoading = isActive && playerState.status === 'loading'
  const isPlaying = isActive && playerState.status === 'playing'
  const errorText = playerState.errorKey === bubbleKey ? playerState.errorMessage : null

  const [arcStep, setArcStep] = useState<1 | 2 | 3>(3)

  useEffect(() => {
    if (!isPlaying) {
      setArcStep(3)
      return
    }
    let step = 1
    setArcStep(1)
    const timer = setInterval(() => {
      step = step >= 3 ? 1 : step + 1
      setArcStep(step as 1 | 2 | 3)
    }, 300)
    return () => clearInterval(timer)
  }, [isPlaying])

  const bgColor = isUser ? (isDark ? '#1A5E3A' : '#95EC69') : isDark ? '#2C2C2E' : '#F2F4F7'
  const activeBorder = isUser ? (isDark ? '#34D399' : '#07C160') : isDark ? '#6C8CFF' : '#2563EB'
  const primaryInk = isUser ? (isDark ? '#ECFDF5' : '#111827') : isDark ? '#F2F2F7' : '#111827'
  const metaInk = isUser
    ? isDark
      ? 'rgba(236, 253, 245, 0.72)'
      : 'rgba(17, 24, 39, 0.62)'
    : isDark
      ? '#AEAEB2'
      : '#6B7280'
  const errorInk = isDark ? '#FF6B6B' : '#DC2626'

  const label = parsed.durationLabel ?? '原声'

  return (
    <View style={[styles.wrap, isUser ? styles.alignEnd : styles.alignStart]}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${isPlaying ? '停止播放原声' : '播放原声'} ${label}`}
        onPress={() => {
          void nativeVoiceAudioBubblePlayer.toggle({
            key: bubbleKey,
            audioPath: parsed.audioPath,
            client
          })
        }}
        onLongPress={onLongPress}
        style={({ pressed }) => [
          styles.bubble,
          isUser ? styles.bubbleUserRow : styles.bubbleAssistantRow,
          {
            width: parsed.bubbleWidthDp,
            backgroundColor: bgColor,
            borderColor: isPlaying || isLoading ? activeBorder : 'transparent',
            opacity: pressed ? 0.8 : 1
          }
        ]}
      >
        {isLoading ? (
          <ActivityIndicator size="small" color={primaryInk} />
        ) : (
          <VoiceArcGlyph color={primaryInk} activeArcs={isPlaying ? arcStep : 3} flip={isUser} />
        )}
        <View style={[styles.metaRow, isUser ? styles.metaUser : styles.metaAssistant]}>
          <Text style={[styles.durationText, { color: primaryInk }]} numberOfLines={1}>
            {label}
          </Text>
          {parsed.sizeLabel ? (
            <Text style={[styles.sizeText, { color: metaInk }]} numberOfLines={1}>
              {parsed.sizeLabel}
            </Text>
          ) : null}
        </View>
      </Pressable>
      {errorText ? (
        <Text style={[styles.errorText, { color: errorInk }]} numberOfLines={3}>
          {errorText}
        </Text>
      ) : null}
    </View>
  )
})

const styles = StyleSheet.create({
  wrap: {
    gap: 4
  },
  alignEnd: {
    alignItems: 'flex-end'
  },
  alignStart: {
    alignItems: 'flex-start'
  },
  bubble: {
    minHeight: 38,
    maxWidth: '100%',
    borderRadius: 14,
    borderWidth: 1.5,
    paddingHorizontal: 11,
    paddingVertical: 7,
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8
  },
  bubbleUserRow: {
    flexDirection: 'row-reverse'
  },
  bubbleAssistantRow: {
    flexDirection: 'row'
  },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    gap: 5,
    flexShrink: 1
  },
  metaUser: {
    justifyContent: 'flex-start'
  },
  metaAssistant: {
    justifyContent: 'flex-end'
  },
  durationText: {
    fontSize: 14,
    fontWeight: '600',
    fontVariant: ['tabular-nums']
  },
  sizeText: {
    fontSize: 11,
    fontVariant: ['tabular-nums']
  },
  errorText: {
    fontSize: 11.5,
    lineHeight: 15,
    maxWidth: 240
  },
  flipX: {
    transform: [{ scaleX: -1 }]
  }
})
