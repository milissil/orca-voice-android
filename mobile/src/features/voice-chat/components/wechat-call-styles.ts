import { StyleSheet } from 'react-native'

export const wechatCallStyles = StyleSheet.create({
  card: {
    borderRadius: 20,
    borderWidth: 1,
    paddingHorizontal: 14,
    paddingBottom: 14,
    paddingTop: 4,
    gap: 10,
    shadowOpacity: 0.16,
    shadowRadius: 14,
    shadowOffset: { width: 0, height: 5 },
    elevation: 10
  },
  handleHitArea: {
    alignItems: 'center',
    paddingVertical: 6
  },
  dragHandle: {
    width: 38,
    height: 4,
    borderRadius: 2
  },
  topRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8
  },
  modeSwitch: {
    flexDirection: 'row',
    borderRadius: 999,
    padding: 2
  },
  modeTab: {
    paddingHorizontal: 11,
    paddingVertical: 4,
    borderRadius: 999
  },
  modeTabText: {
    fontSize: 12,
    fontWeight: '600'
  },
  timerText: {
    fontSize: 14,
    fontWeight: '600',
    fontVariant: ['tabular-nums']
  },
  topIcons: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6
  },
  topIconBtn: {
    width: 30,
    height: 30,
    borderRadius: 15,
    alignItems: 'center',
    justifyContent: 'center'
  },
  statusStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 14
  },
  statusLabel: {
    fontSize: 14,
    fontWeight: '600'
  },
  captionText: {
    flex: 1,
    fontSize: 12,
    textAlign: 'right'
  },
  bgHintRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 12
  },
  bgHintText: {
    flex: 1,
    fontSize: 11,
    fontWeight: '500'
  },
  bgHintAction: {
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 999
  },
  bgHintActionText: {
    fontSize: 11,
    fontWeight: '600'
  },
  alertBox: {
    borderRadius: 12,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 6
  },
  alertText: {
    fontSize: 12,
    lineHeight: 17
  },
  alertActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8
  },
  alertChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 999
  },
  alertChipText: {
    fontSize: 11,
    fontWeight: '600'
  },
  circleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-around',
    paddingTop: 2
  },
  circleItem: {
    alignItems: 'center',
    gap: 5
  },
  circleBtn: {
    width: 48,
    height: 48,
    borderRadius: 24,
    alignItems: 'center',
    justifyContent: 'center'
  },
  circleLabel: {
    fontSize: 11,
    fontWeight: '500'
  },
  ballWrapper: {
    width: 60,
    height: 60,
    alignItems: 'center',
    justifyContent: 'center'
  },
  ballHalo: {
    position: 'absolute',
    width: 56,
    height: 56,
    borderRadius: 28
  },
  ballBody: {
    width: 56,
    height: 56,
    borderRadius: 28,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 2,
    shadowOpacity: 0.24,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 3 },
    elevation: 9
  },
  ballTimer: {
    fontSize: 10,
    fontWeight: '700',
    fontVariant: ['tabular-nums']
  }
})
