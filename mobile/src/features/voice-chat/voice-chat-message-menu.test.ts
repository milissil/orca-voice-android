// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest'
import {
  buildWebViewMessageVoiceBridgeScript,
  classifyExtractedMessageText,
  dismissMessageActionSheet,
  extractSpeakableMessageFromRow,
  findOpenMessageActionSheet,
  injectVoicePlayRowIntoActionSheet,
  VOICE_PLAY_ROW_ATTR,
  WEBVIEW_VOICE_PORT_HANDSHAKE
} from './webview/message-action-voice-bridge'

function buildMockMessageActionSheetDom(
  doc: Document,
  kind: 'assistant' | 'user'
): { modal: HTMLDivElement; dismissSpy: ReturnType<typeof vi.fn> } {
  const modal = doc.createElement('div')
  modal.setAttribute('aria-modal', 'true')

  const dismissSpy = vi.fn()
  const backdropBtn = doc.createElement('div')
  backdropBtn.setAttribute('role', 'button')
  backdropBtn.setAttribute('aria-label', 'Dismiss drawer')
  backdropBtn.addEventListener('click', dismissSpy)
  modal.appendChild(backdropBtn)

  const title = doc.createElement('div')
  title.textContent = '消息'
  modal.appendChild(title)

  const group = doc.createElement('div')
  const labels =
    kind === 'assistant'
      ? ['复制消息', '引用', '选择文本', '从此回复创建分支']
      : ['复制', '选择文本']

  labels.forEach((label, idx) => {
    if (idx > 0) {
      const sep = doc.createElement('div')
      sep.style.height = '1px'
      sep.style.marginLeft = '52px'
      group.appendChild(sep)
    }
    const row = doc.createElement('div')
    row.setAttribute('role', 'button')
    const iconWrap = doc.createElement('div')
    iconWrap.innerHTML = '<svg stroke="#525866" width="16" height="16"></svg>'
    const textDiv = doc.createElement('div')
    textDiv.textContent = label
    row.appendChild(iconWrap)
    row.appendChild(textDiv)
    group.appendChild(row)
  })

  modal.appendChild(group)
  doc.body.appendChild(modal)
  return { modal, dismissSpy }
}

describe('Long-press message menu DOM extraction & "播放语音 / 停止播报" injection', () => {
  it('extracts clean AI/user prose while stripping thinking/tool-run chat-member blocks, buttons, and <pre> code', () => {
    document.body.innerHTML = ''
    const row = document.createElement('div')
    row.setAttribute('data-testid', 'chat-row:msg-ai-1')
    row.innerHTML = `
      <div data-testid="chat-member:run">工作了 28 秒 · 已更新 2 个事项</div>
      <div>
        <p>收到老板，报告已写入 C:\\Users\\demo\\report.md。</p>
        <pre>const internal = 42;\nconsole.log(internal);</pre>
        <p>接下来马上发给你测试。</p>
      </div>
      <div role="button" aria-label="Copy message">复制消息</div>
      <button aria-label="More actions">⋯</button>
    `
    const extracted = extractSpeakableMessageFromRow(row)
    expect(extracted.isAudioRef).toBe(false)
    expect(extracted.rawText).toContain('收到老板')
    expect(extracted.rawText).toContain('接下来马上发给你测试')
    expect(extracted.rawText).not.toContain('工作了 28 秒')
    expect(extracted.rawText).not.toContain('const internal')
    expect(extracted.rawText).not.toContain('复制消息')

    const classified = classifyExtractedMessageText(extracted.rawText)
    expect(classified.kind).toBe('text')
    expect(classified.cleanedText).toContain('收到老板')
    expect(classified.cleanedText).not.toContain('C:\\Users')

    // Voice attachment reference message (.m4a path with duration + file size header) is classified as audio_ref.
    const voiceRow = document.createElement('div')
    voiceRow.setAttribute('data-testid', 'chat-row:msg-voice-1')
    voiceRow.textContent =
      '听原声 · 12.3s · 72 KB：\nC:\\Users\\demo\\AppData\\Roaming\\orca\\agent-session-attachments\\uuid\\voice-1798610762521.m4a'
    const voiceExtracted = extractSpeakableMessageFromRow(voiceRow)
    expect(voiceExtracted.isAudioRef).toBe(true)
    expect(classifyExtractedMessageText(voiceExtracted.rawText)).toEqual({
      kind: 'audio_ref',
      cleanedText: ''
    })
  })

  it('idempotently injects "播放语音" / "停止播报" on both AI and own user sheets and dismisses via drawer backdrop', () => {
    document.body.innerHTML = ''
    const { modal: aiModal, dismissSpy: aiDismiss } = buildMockMessageActionSheetDom(
      document,
      'assistant'
    )
    const match = findOpenMessageActionSheet(document)
    expect(match).not.toBeNull()

    const onActivate = vi.fn()
    const injected1 = injectVoicePlayRowIntoActionSheet({
      match: match!,
      targetMessageId: 'msg-1',
      activePlayingMessageId: null,
      onActivate
    })
    expect(injected1.textContent?.trim()).toBe('播放语音')

    // Calling again updates in-place (never duplicates) and flips to "停止播报" when active.
    const injected2 = injectVoicePlayRowIntoActionSheet({
      match: match!,
      targetMessageId: 'msg-1',
      activePlayingMessageId: 'msg-1',
      onActivate
    })
    expect(injected2).toBe(injected1)
    expect(match!.listGroup.querySelectorAll(`[${VOICE_PLAY_ROW_ATTR}="1"]`)).toHaveLength(1)
    expect(injected2.textContent?.trim()).toBe('停止播报')

    ;(injected2 as HTMLElement).click()
    expect(onActivate).toHaveBeenCalledTimes(1)
    expect(dismissMessageActionSheet(aiModal)).toBe(true)
    expect(aiDismiss).toHaveBeenCalledTimes(1)

    // Own user message sheet ("消息" + "复制" / "选择文本") is also matched cleanly.
    document.body.innerHTML = ''
    buildMockMessageActionSheetDom(document, 'user')
    const userMatch = findOpenMessageActionSheet(document)
    expect(userMatch).not.toBeNull()
  })

  it('executes the injected WebView script end-to-end: tracks long-pressed row, posts over WebMessagePort, and syncs playing state', () => {
    document.body.innerHTML = ''
    delete (window as unknown as Record<string, unknown>).__orcaVoiceMenuBridgeV1

    const row = document.createElement('div')
    row.setAttribute('data-testid', 'chat-row:msg-e2e-77')
    row.innerHTML = '<div>你好助手，帮我读一下这段文字。</div>'
    document.body.appendChild(row)

    // Evaluate the exact script that Android WebViewVoiceBridge injects.
    const script = buildWebViewMessageVoiceBridgeScript()
    // eslint-disable-next-line no-new-func -- testing the exact browser-side injected script in happy-dom
    const status = new Function(`return ${script}`)()
    expect(status).toBe('installed')

    const posted: string[] = []
    const pagePortHolder: { onmessage: ((ev: { data: string }) => void) | null } = {
      onmessage: null
    }
    const fakePagePort = {
      postMessage: (msg: string) => posted.push(msg),
      set onmessage(fn: ((ev: { data: string }) => void) | null) {
        pagePortHolder.onmessage = fn
      }
    }
    window.dispatchEvent(
      new MessageEvent('message', {
        data: WEBVIEW_VOICE_PORT_HANDSHAKE,
        ports: [fakePagePort as unknown as MessagePort]
      })
    )

    // Simulate long-press pointerdown on the chat row, then open the bottom sheet.
    row.firstElementChild!.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    const { dismissSpy } = buildMockMessageActionSheetDom(document, 'assistant')
    ;(
      window as unknown as { __orcaVoiceMenuBridgeV1: { scan: () => void } }
    ).__orcaVoiceMenuBridgeV1.scan()

    const playRow = document.querySelector(`[${VOICE_PLAY_ROW_ATTR}="1"]`) as HTMLElement | null
    expect(playRow).not.toBeNull()
    expect(playRow!.textContent?.trim()).toBe('播放语音')

    // Native pushes playing_state -> label switches to 停止播报 live.
    pagePortHolder.onmessage?.({
      data: JSON.stringify({ type: 'playing_state', messageId: 'msg-e2e-77' })
    })
    expect(playRow!.textContent?.trim()).toBe('停止播报')

    // Tapping row posts clean payload to native port and closes sheet.
    playRow!.click()
    expect(posted).toHaveLength(1)
    expect(JSON.parse(posted[0]!)).toEqual({
      type: 'toggle_speak_message',
      messageId: 'msg-e2e-77',
      text: '你好助手，帮我读一下这段文字。',
      isAudioRef: false
    })
    expect(dismissSpy).toHaveBeenCalledTimes(1)

    // Uninstalling bridge (e.g. navigating to group chat) removes injected rows & cleans up global handle.
    ;(
      window as unknown as { __orcaVoiceMenuBridgeV1: { uninstall: () => void } }
    ).__orcaVoiceMenuBridgeV1.uninstall()
    expect(document.querySelector(`[${VOICE_PLAY_ROW_ATTR}="1"]`)).toBeNull()
    expect((window as unknown as Record<string, unknown>).__orcaVoiceMenuBridgeV1).toBeUndefined()
  })
})
