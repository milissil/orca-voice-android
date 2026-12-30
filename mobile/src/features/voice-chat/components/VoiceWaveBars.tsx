import { useEffect, useRef } from 'react'
import { Animated, StyleSheet, View } from 'react-native'
import { normalizeRecorderDbToMeterRatio } from '../audio/voice-vad'

type VoiceWaveBarsProps = {
  /** 'reactive' follows live rmsDb; 'speaking' & 'thinking' run smooth organic loops; 'idle' stays flat. */
  mode: 'reactive' | 'speaking' | 'thinking' | 'idle'
  rmsDb?: number
  paused?: boolean
  color: string
  barCount?: number
  maxHeight?: number
  barWidth?: number
  gap?: number
}

const BAR_WEIGHTS = [0.45, 0.78, 1, 0.86, 0.62, 0.92, 0.5]
const REACTIVE_THROTTLE_MS = 100

/** Native-driver (`scaleY`) animated waveform bars so JS thread & ScrollView stay 60fps. */
export function VoiceWaveBars({
  mode,
  rmsDb = -60,
  paused = false,
  color,
  barCount = 5,
  maxHeight = 24,
  barWidth = 3.5,
  gap = 3.5
}: VoiceWaveBarsProps) {
  const animsRef = useRef<Animated.Value[]>([])
  const lastReactiveTickRef = useRef(0)
  if (animsRef.current.length !== barCount) {
    animsRef.current = Array.from({ length: barCount }, () => new Animated.Value(0.22))
  }
  const anims = animsRef.current

  // Only manage loop / idle transitions when `mode` or `paused` changes (never restart loops on rmsDb ticks).
  useEffect(() => {
    if (paused || mode === 'idle') {
      anims.forEach((v) => {
        v.stopAnimation()
        v.setValue(0.2)
      })
      return
    }
    if (mode === 'reactive') {
      return
    }

    const duration = mode === 'speaking' ? 280 : 520
    const low = mode === 'speaking' ? 0.28 : 0.22
    const high = mode === 'speaking' ? 0.96 : 0.56
    const loops = anims.map((v, idx) => {
      const stagger = idx * 85
      return Animated.loop(
        Animated.sequence([
          Animated.delay(stagger),
          Animated.timing(v, {
            toValue: high * (BAR_WEIGHTS[idx % BAR_WEIGHTS.length] ?? 0.8),
            duration,
            useNativeDriver: true
          }),
          Animated.timing(v, { toValue: low, duration, useNativeDriver: true })
        ])
      )
    })
    loops.forEach((loop) => loop.start())
    return () => {
      loops.forEach((loop) => loop.stop())
    }
  }, [anims, mode, paused])

  // Drive reactive height updates exclusively when `mode === 'reactive'` and visible.
  useEffect(() => {
    if (paused || mode !== 'reactive') {
      return
    }
    const now = Date.now()
    if (now - lastReactiveTickRef.current < REACTIVE_THROTTLE_MS) {
      return
    }
    lastReactiveTickRef.current = now
    const ratio = normalizeRecorderDbToMeterRatio(rmsDb)
    anims.forEach((v, idx) => {
      const weight = BAR_WEIGHTS[idx % BAR_WEIGHTS.length] ?? 0.7
      const jitter = idx % 2 === 0 ? 1 : 0.88
      const target = Math.min(1, Math.max(0.2, ratio * weight * jitter))
      Animated.timing(v, { toValue: target, duration: 95, useNativeDriver: true }).start()
    })
  }, [anims, mode, paused, rmsDb])

  return (
    <View style={[styles.row, { height: maxHeight, gap }]}>
      {anims.map((val, idx) => (
        <Animated.View
          key={idx}
          style={{
            width: barWidth,
            height: maxHeight,
            borderRadius: barWidth / 2,
            backgroundColor: color,
            transform: [{ scaleY: val }]
          }}
        />
      ))}
    </View>
  )
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center'
  }
})
