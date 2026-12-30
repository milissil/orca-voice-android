import { useEffect, useMemo, useRef, useState } from 'react'
import { Animated, Easing, PanResponder, type PanResponderInstance } from 'react-native'
import {
  clampFloatingPoint,
  type AnchoredCardLayout,
  type FloatingSafeBounds
} from './floating-dock-geometry'

/**
 * Drives the lightweight native-driver (`opacity` + `transform`) in-place expand/collapse
 * animation and temporary vertical card drag (always collapsing back to the orb's anchor).
 */
export function useAnchoredCardAnimation(args: {
  panelExpanded: boolean
  anchoredCard: AnchoredCardLayout
  cardBounds: FloatingSafeBounds
}): {
  cardMounted: boolean
  cardTop: number
  expandAnim: Animated.Value
  cardDragResponder: PanResponderInstance
} {
  const { panelExpanded, anchoredCard, cardBounds } = args
  const [cardMounted, setCardMounted] = useState(false)
  const [cardDragOffsetY, setCardDragOffsetY] = useState(0)
  const expandAnim = useRef(new Animated.Value(0)).current

  useEffect(() => {
    if (panelExpanded) {
      setCardDragOffsetY(0)
      setCardMounted(true)
      expandAnim.stopAnimation()
      Animated.timing(expandAnim, {
        toValue: 1,
        duration: 185,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: true
      }).start()
      return
    }
    if (!cardMounted) {
      expandAnim.setValue(0)
      return
    }
    expandAnim.stopAnimation()
    Animated.timing(expandAnim, {
      toValue: 0,
      duration: 145,
      easing: Easing.in(Easing.cubic),
      useNativeDriver: true
    }).start(({ finished }) => {
      if (finished) {
        setCardMounted(false)
        setCardDragOffsetY(0)
      }
    })
  }, [panelExpanded, cardMounted, expandAnim])

  const cardDragStartYRef = useRef(0)
  const cardDragOffsetRef = useRef(cardDragOffsetY)
  cardDragOffsetRef.current = cardDragOffsetY
  const anchoredCardTopRef = useRef(anchoredCard.top)
  anchoredCardTopRef.current = anchoredCard.top
  const cardBoundsRef = useRef(cardBounds)
  cardBoundsRef.current = cardBounds

  const cardDragResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: (_, g) => Math.abs(g.dy) > 3,
        onPanResponderGrant: () => {
          cardDragStartYRef.current = cardDragOffsetRef.current
        },
        onPanResponderMove: (_, g) => {
          const b = cardBoundsRef.current
          const baseTop = anchoredCardTopRef.current
          const nextTop = clampFloatingPoint(
            b.minX,
            baseTop + cardDragStartYRef.current + g.dy,
            b
          ).y
          setCardDragOffsetY(Math.round(nextTop - baseTop))
        },
        onPanResponderRelease: (_, g) => {
          const b = cardBoundsRef.current
          const baseTop = anchoredCardTopRef.current
          const nextTop = clampFloatingPoint(
            b.minX,
            baseTop + cardDragStartYRef.current + g.dy,
            b
          ).y
          setCardDragOffsetY(Math.round(nextTop - baseTop))
        }
      }),
    []
  )

  const cardTop = clampFloatingPoint(
    cardBounds.minX,
    anchoredCard.top + cardDragOffsetY,
    cardBounds
  ).y

  return { cardMounted, cardTop, expandAnim, cardDragResponder }
}
