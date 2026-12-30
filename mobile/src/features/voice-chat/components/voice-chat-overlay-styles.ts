import { StyleSheet } from 'react-native'

export const VOICE_ORB_SIZE = 54
export const VOICE_CALL_BALL_SIZE = 60
export const VOICE_CARD_APPROX_HEIGHT = 188

export const voiceOverlayStyles = StyleSheet.create({
  floatingAnchor: {
    position: 'absolute',
    left: 0,
    top: 0,
    zIndex: 40,
    elevation: 12
  },
  orbRow: {
    alignItems: 'center',
    gap: 8
  },
  orbRowLeft: {
    flexDirection: 'row-reverse'
  },
  orbRowRight: {
    flexDirection: 'row'
  },
  orbWrapper: {
    width: VOICE_ORB_SIZE,
    height: VOICE_ORB_SIZE,
    alignItems: 'center',
    justifyContent: 'center'
  },
  orbHalo: {
    position: 'absolute',
    width: VOICE_ORB_SIZE,
    height: VOICE_ORB_SIZE,
    borderRadius: VOICE_ORB_SIZE / 2
  },
  orbButton: {
    width: VOICE_ORB_SIZE,
    height: VOICE_ORB_SIZE,
    borderRadius: VOICE_ORB_SIZE / 2,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 1,
    shadowOpacity: 0.22,
    shadowRadius: 9,
    shadowOffset: { width: 0, height: 3 },
    elevation: 9
  },
  orbSubLabel: {
    fontSize: 9,
    fontWeight: '700',
    fontVariant: ['tabular-nums'],
    letterSpacing: -0.2
  },
  noticePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: 1,
    shadowOpacity: 0.18,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 3 },
    elevation: 9
  },
  noticeText: {
    fontSize: 12,
    fontWeight: '600'
  },
  expandedContainer: {
    position: 'absolute',
    zIndex: 35,
    elevation: 11
  }
})
