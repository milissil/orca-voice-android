import { StyleSheet } from 'react-native'

/** Shared layout styles for WeChat-style expanded PTT and Voice Call bars. */
export const wechatBarStyles = StyleSheet.create({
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
  topIcons: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6
  },
  iconChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 9,
    height: 30,
    borderRadius: 15
  },
  iconChipText: {
    fontSize: 12,
    fontWeight: '600'
  },
  topIconBtn: {
    width: 30,
    height: 30,
    borderRadius: 15,
    alignItems: 'center',
    justifyContent: 'center'
  },
  busyRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 9,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 12
  },
  busyText: {
    flex: 1,
    fontSize: 13,
    fontWeight: '500'
  },
  bgHintRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 10
  },
  bgHintText: {
    flex: 1,
    fontSize: 11.5,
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
  pttButton: {
    height: 46,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: 'transparent',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8
  },
  pttLabel: {
    fontSize: 15,
    fontWeight: '700',
    letterSpacing: 0.5
  },
  tapRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8
  },
  tapPrimaryBtn: {
    flex: 1,
    height: 46,
    borderRadius: 14,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 7
  },
  tapPrimaryText: {
    fontSize: 14,
    fontWeight: '700'
  },
  tapCancelBtn: {
    height: 46,
    paddingHorizontal: 14,
    borderRadius: 14,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5
  },
  tapCancelText: {
    fontSize: 14,
    fontWeight: '600'
  }
})
