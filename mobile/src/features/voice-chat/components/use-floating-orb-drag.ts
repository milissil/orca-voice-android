import { useCallback, useEffect, useMemo, useRef } from 'react'
import { Animated, PanResponder } from 'react-native'
import * as Haptics from 'expo-haptics'
import type { HoldToTalkPhase } from '../audio/hold-to-talk-controller'
import {
  clampFloatingPoint,
  snapFloatingToEdge,
  type FloatingSafeBounds,
  type VoiceOverlayLayoutPrefs
} from './floating-dock-geometry'
import { FLOATING_ORB_LONG_PRESS_MS, FloatingOrbGestureMachine } from './floating-orb-gesture'

export type FloatingOrbHoldOverlayState = {
  phase: HoldToTalkPhase
  elapsedMs: number
  shortToastVisible: boolean
}

type UseFloatingOrbResponderArgs = {
  dockPos: Animated.ValueXY
  dockCurrentRef: React.MutableRefObject<{ x: number; y: number }>
  isSpringingRef: React.MutableRefObject<boolean>
  floatingBoundsRef: React.MutableRefObject<FloatingSafeBounds>
  layoutPrefsRef: React.MutableRefObject<VoiceOverlayLayoutPrefs>
  persistLayout: (next: VoiceOverlayLayoutPrefs) => void
  onHoldOverlayChange: (next: FloatingOrbHoldOverlayState) => void
  onShortTap: () => void
  onQuickHoldStart: () => void
  onQuickHoldCommit: () => void
  onQuickHoldCancel: () => void
}

/**
 * Unified 3-way PanResponder for the collapsed floating orb:
 * short tap -> open panel, drag (>10dp before 280ms) -> free move & spring edge snap,
 * long press (>=280ms within moveSlop) -> in-place quick hold-to-talk with slide-up cancel.
 */
export function useFloatingOrbPanResponder(args: UseFloatingOrbResponderArgs) {
  const {
    dockPos,
    dockCurrentRef,
    isSpringingRef,
    floatingBoundsRef,
    layoutPrefsRef,
    persistLayout,
    onHoldOverlayChange,
    onShortTap,
    onQuickHoldStart,
    onQuickHoldCommit,
    onQuickHoldCancel
  } = args

  const dockDragStartRef = useRef({ x: 0, y: 0 })
  const orbGestureRef = useRef(new FloatingOrbGestureMachine())
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const holdTickRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const shortToastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const latestRef = useRef({
    persistLayout,
    onHoldOverlayChange,
    onShortTap,
    onQuickHoldStart,
    onQuickHoldCommit,
    onQuickHoldCancel
  })
  latestRef.current = {
    persistLayout,
    onHoldOverlayChange,
    onShortTap,
    onQuickHoldStart,
    onQuickHoldCommit,
    onQuickHoldCancel
  }

  const clearTimers = useCallback(() => {
    if (longPressTimerRef.current !== null) {
      clearTimeout(longPressTimerRef.current)
      longPressTimerRef.current = null
    }
    if (holdTickRef.current !== null) {
      clearInterval(holdTickRef.current)
      holdTickRef.current = null
    }
  }, [])

  useEffect(() => {
    return () => {
      clearTimers()
      if (shortToastTimerRef.current !== null) {
        clearTimeout(shortToastTimerRef.current)
      }
    }
  }, [clearTimers])

  return useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: () => true,
        onPanResponderTerminationRequest: () => false,
        onPanResponderGrant: () => {
          clearTimers()
          isSpringingRef.current = false
          dockPos.stopAnimation()
          dockDragStartRef.current = { ...dockCurrentRef.current }
          orbGestureRef.current.pressDown()
          longPressTimerRef.current = setTimeout(() => {
            longPressTimerRef.current = null
            if (orbGestureRef.current.fireLongPressTimer(Date.now()).kind !== 'quick_hold_start') {
              return
            }
            void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {})
            latestRef.current.onQuickHoldStart()
            latestRef.current.onHoldOverlayChange({
              phase: 'recording',
              elapsedMs: 0,
              shortToastVisible: false
            })
            holdTickRef.current = setInterval(() => {
              const p = orbGestureRef.current.getPhase()
              if (p === 'quick_recording' || p === 'quick_cancelling') {
                latestRef.current.onHoldOverlayChange({
                  phase: p === 'quick_cancelling' ? 'cancelling' : 'recording',
                  elapsedMs: orbGestureRef.current.getHoldElapsedMs(Date.now()),
                  shortToastVisible: false
                })
              }
            }, 100)
          }, FLOATING_ORB_LONG_PRESS_MS)
        },
        onPanResponderMove: (_, g) => {
          const outcome = orbGestureRef.current.move(g.dx, g.dy, Date.now())
          if (outcome.kind === 'drag_start' || outcome.kind === 'drag_move') {
            clearTimers()
            const clamped = clampFloatingPoint(
              dockDragStartRef.current.x + outcome.dx,
              dockDragStartRef.current.y + outcome.dy,
              floatingBoundsRef.current
            )
            dockCurrentRef.current = clamped
            dockPos.setValue(clamped)
          } else if (outcome.kind === 'quick_hold_move') {
            if (outcome.phaseChanged) {
              void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {})
            }
            latestRef.current.onHoldOverlayChange({
              phase: outcome.phase === 'quick_cancelling' ? 'cancelling' : 'recording',
              elapsedMs: outcome.elapsedMs,
              shortToastVisible: false
            })
          }
        },
        onPanResponderRelease: (_, g) => {
          clearTimers()
          const res = orbGestureRef.current.release(g.dx, g.dy, Date.now())
          if (res.kind === 'tap_toggle_panel') {
            void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {})
            latestRef.current.onShortTap()
          } else if (res.kind === 'drag_end') {
            const snapped = snapFloatingToEdge(
              dockDragStartRef.current.x + res.dx,
              dockDragStartRef.current.y + res.dy,
              floatingBoundsRef.current
            )
            dockCurrentRef.current = { x: snapped.x, y: snapped.y }
            isSpringingRef.current = true
            latestRef.current.persistLayout({
              ...layoutPrefsRef.current,
              pillEdge: snapped.edge,
              pillYOffset: snapped.yOffset
            })
            Animated.spring(dockPos, {
              toValue: { x: snapped.x, y: snapped.y },
              useNativeDriver: false,
              friction: 7,
              tension: 65
            }).start(() => {
              isSpringingRef.current = false
            })
          } else if (res.kind === 'quick_hold_commit') {
            latestRef.current.onHoldOverlayChange({
              phase: 'idle',
              elapsedMs: 0,
              shortToastVisible: false
            })
            latestRef.current.onQuickHoldCommit()
          } else if (res.kind === 'quick_hold_cancel') {
            latestRef.current.onHoldOverlayChange({
              phase: 'idle',
              elapsedMs: 0,
              shortToastVisible: false
            })
            latestRef.current.onQuickHoldCancel()
          } else if (res.kind === 'quick_hold_too_short') {
            latestRef.current.onQuickHoldCancel()
            if (shortToastTimerRef.current !== null) {
              clearTimeout(shortToastTimerRef.current)
            }
            latestRef.current.onHoldOverlayChange({
              phase: 'idle',
              elapsedMs: 0,
              shortToastVisible: true
            })
            shortToastTimerRef.current = setTimeout(() => {
              shortToastTimerRef.current = null
              latestRef.current.onHoldOverlayChange({
                phase: 'idle',
                elapsedMs: 0,
                shortToastVisible: false
              })
            }, 1100)
          }
        },
        onPanResponderTerminate: () => {
          clearTimers()
          const res = orbGestureRef.current.abort()
          latestRef.current.onHoldOverlayChange({
            phase: 'idle',
            elapsedMs: 0,
            shortToastVisible: false
          })
          if (res.kind === 'quick_hold_cancel') {
            latestRef.current.onQuickHoldCancel()
          }
        }
      }),
    [clearTimers, dockCurrentRef, dockPos, floatingBoundsRef, isSpringingRef, layoutPrefsRef]
  )
}
