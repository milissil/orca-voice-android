import { cleanMarkdownForSpeech } from '../tts/speech-text-cleaner'
import { VOICE_AUDIO_BUBBLE_ATTR } from './webview-audio-bubble-bridge'

export const VOICE_PLAY_ROW_ATTR = 'data-orca-voice-play-row'
export const VOICE_PLAY_SEP_ATTR = 'data-orca-voice-play-sep'

const COPY_LABELS = new Set(['复制消息', '复制', '複製訊息', '複製', 'Copy message', 'Copy'])
const COMPANION_ACTION_LABELS = new Set([
  '引用',
  'Quote',
  '选择文本',
  '選取文字',
  'Select text',
  '从此回复创建分支',
  '從此回覆建立分支',
  'Fork from this response',
  '编辑',
  '編輯',
  'Edit',
  '复制并开启新聊天',
  '複製並開啟新聊天',
  'Copy & start new chat'
])
const SHEET_TITLES = new Set(['消息', '訊息', 'Message'])
const INLINE_STATUS_LINE_RE =
  /^(?:工作了\s*\d+\s*(?:秒|分钟|分)|Worked for\s+\d+\s*[smh]|已更新\s*\d+\s*个事项).*$/gm

const AUDIO_FILE_REF_RE = /\.(?:m4a|wav|mp3|aac|ogg|opus)\b/i
const AUDIO_PROMPT_ONLY_RE = /^(?:听原声|原声|语音|音频|文件|KB|MB|B|[·•:：\s\d.s秒[\]()（）])+$/i

export type ExtractedWebMessageClassification =
  | { kind: 'text'; cleanedText: string }
  | { kind: 'audio_ref'; cleanedText: '' }
  | { kind: 'empty'; cleanedText: '' }

/** Classifies text extracted from a long-pressed chat row (separating .m4a audio refs from prose). */
export function classifyExtractedMessageText(rawText: string): ExtractedWebMessageClassification {
  const trimmed = rawText.trim()
  if (!trimmed) {
    return { kind: 'empty', cleanedText: '' }
  }
  const hasAudioExt = AUDIO_FILE_REF_RE.test(trimmed)
  const cleaned = cleanMarkdownForSpeech(trimmed).trim()
  if (hasAudioExt && (!cleaned || AUDIO_PROMPT_ONLY_RE.test(cleaned))) {
    return { kind: 'audio_ref', cleanedText: '' }
  }
  if (!cleaned) {
    return { kind: 'empty', cleanedText: '' }
  }
  return { kind: 'text', cleanedText: cleaned }
}

/**
 * Extracts clean prose from an Orca `[data-testid^="chat-row:"]` DOM element without touching the
 * live DOM or system clipboard, stripping thinking/tool-run (`chat-member:*`), buttons, and `<pre>`.
 */
export function extractSpeakableMessageFromRow(rowEl: Element): {
  rawText: string
  isAudioRef: boolean
} {
  const existingBubble = rowEl.querySelector(`[${VOICE_AUDIO_BUBBLE_ATTR}="1"]`)
  if (existingBubble) {
    const rawPath = existingBubble.getAttribute('data-audio-path') ?? ''
    return { rawText: rawPath ? `听原声：\n${rawPath}` : '', isAudioRef: true }
  }
  const clone = rowEl.cloneNode(true) as Element
  const noiseSelectors = [
    '[data-testid^="chat-member:"]',
    '[role="button"]',
    'button',
    '[aria-hidden="true"]',
    'svg',
    'script',
    'style'
  ]
  for (const sel of noiseSelectors) {
    for (const node of Array.from(clone.querySelectorAll(sel))) {
      node.remove()
    }
  }
  for (const pre of Array.from(clone.querySelectorAll('pre'))) {
    pre.textContent = ' 代码片段省略 '
  }
  const rawText = (clone.textContent ?? '')
    .replace(/\u200B/g, '')
    .replace(INLINE_STATUS_LINE_RE, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  const isAudioRef =
    AUDIO_FILE_REF_RE.test(rawText) &&
    AUDIO_PROMPT_ONLY_RE.test(cleanMarkdownForSpeech(rawText).trim() || '文件')
  return { rawText, isAudioRef }
}

function normalizedText(el: Element | null | undefined): string {
  return (el?.textContent ?? '').replace(/\s+/g, ' ').trim()
}

export type MessageActionSheetMatch = {
  modalRoot: Element
  listGroup: Element
  copyRow: Element
  separatorTemplate: Element | null
}

/**
 * Locates Orca's open `MobileNativeChatMessageActionsSheet` (`ActionSheetContent` inside
 * `MountedBottomDrawer`) in the rendered React-Native-Web DOM.
 */
export function findOpenMessageActionSheet(doc: Document): MessageActionSheetMatch | null {
  const modals = Array.from(doc.querySelectorAll('[aria-modal="true"]'))
  for (let i = modals.length - 1; i >= 0; i -= 1) {
    const modal = modals[i]!
    const buttons = Array.from(modal.querySelectorAll('[role="button"]'))
    const copyRow = buttons.find((btn) => COPY_LABELS.has(normalizedText(btn)))
    if (!copyRow || !copyRow.parentElement) {
      continue
    }
    const listGroup = copyRow.parentElement
    const siblingButtons = Array.from(listGroup.children).filter(
      (child) => child.getAttribute('role') === 'button'
    )
    const hasCompanion = siblingButtons.some((btn) =>
      COMPANION_ACTION_LABELS.has(normalizedText(btn))
    )
    if (!hasCompanion) {
      continue
    }
    const isExplicitCopyMessage =
      normalizedText(copyRow) === '复制消息' ||
      normalizedText(copyRow) === '複製訊息' ||
      normalizedText(copyRow) === 'Copy message'
    const hasMessageHeader = Array.from(modal.querySelectorAll('*')).some((el) => {
      if (el.children.length > 0) {
        return false
      }
      return SHEET_TITLES.has(normalizedText(el))
    })
    if (!isExplicitCopyMessage && !hasMessageHeader) {
      continue
    }
    const separatorTemplate =
      Array.from(listGroup.children).find(
        (child) =>
          child.getAttribute('role') !== 'button' &&
          !child.hasAttribute(VOICE_PLAY_SEP_ATTR) &&
          child.textContent?.trim() === ''
      ) ?? null
    return { modalRoot: modal, listGroup, copyRow, separatorTemplate }
  }
  return null
}

function buildVoiceSvgMarkup(playing: boolean): string {
  if (playing) {
    return '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="5" y="5" rx="2"/></svg>'
  }
  return '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z"/><path d="M16 9a5 5 0 0 1 0 6"/><path d="M19.364 18.364a9 9 0 0 0 0-12.728"/></svg>'
}

function replaceRowLabelAndIcon(row: Element, label: string, playing: boolean): void {
  const existingSvg = row.querySelector('svg')
  if (existingSvg && existingSvg.parentElement) {
    const color =
      existingSvg.getAttribute('stroke') ||
      existingSvg.getAttribute('color') ||
      (existingSvg as unknown as { style?: { color?: string } }).style?.color ||
      'currentColor'
    const wrapper = existingSvg.parentElement
    wrapper.innerHTML = buildVoiceSvgMarkup(playing)
    const nextSvg = wrapper.querySelector('svg')
    if (nextSvg && color && color !== 'none') {
      nextSvg.setAttribute('stroke', color)
    }
  }
  const walker = row.ownerDocument.createTreeWalker(row, 4 /* NodeFilter.SHOW_TEXT */)
  let updated = false
  let node = walker.nextNode()
  while (node) {
    if ((node.nodeValue ?? '').trim().length > 0) {
      node.nodeValue = updated ? '' : label
      updated = true
    }
    node = walker.nextNode()
  }
  if (!updated) {
    const span = row.ownerDocument.createElement('span')
    span.textContent = label
    row.appendChild(span)
  }
  row.setAttribute('aria-label', label)
  row.removeAttribute('aria-disabled')
}

export function dismissMessageActionSheet(modalRoot: Element): boolean {
  const buttons = Array.from(modalRoot.querySelectorAll('[role="button"]'))
  const dismissBtn = buttons.find((btn) => {
    const label = (btn.getAttribute('aria-label') ?? '').trim()
    return /dismiss drawer|关闭抽屉|关闭/i.test(label)
  })
  if (dismissBtn && typeof (dismissBtn as HTMLElement).click === 'function') {
    ;(dismissBtn as HTMLElement).click()
    return true
  }
  const doc = modalRoot.ownerDocument
  doc.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  return false
}

/**
 * Idempotently injects (or updates) the "播放语音 / 停止播报" row inside an open message action
 * sheet, cloning the native Copy row + separator so light/dark colors and spacing match 1:1.
 */
export function injectVoicePlayRowIntoActionSheet(args: {
  match: MessageActionSheetMatch
  targetMessageId: string
  activePlayingMessageId: string | null
  onActivate: () => void
}): Element {
  const { match, targetMessageId, activePlayingMessageId, onActivate } = args
  const isPlayingTarget =
    Boolean(targetMessageId) &&
    Boolean(activePlayingMessageId) &&
    activePlayingMessageId === targetMessageId
  const label = isPlayingTarget ? '停止播报' : '播放语音'

  const existing = match.listGroup.querySelector(`[${VOICE_PLAY_ROW_ATTR}="1"]`)
  if (existing) {
    replaceRowLabelAndIcon(existing, label, isPlayingTarget)
    return existing
  }

  const row = match.copyRow.cloneNode(true) as HTMLElement
  row.setAttribute(VOICE_PLAY_ROW_ATTR, '1')
  row.style.opacity = '1'
  row.style.pointerEvents = 'auto'
  replaceRowLabelAndIcon(row, label, isPlayingTarget)

  row.addEventListener('pointerdown', () => {
    row.style.opacity = '0.55'
  })
  const resetOpacity = () => {
    row.style.opacity = '1'
  }
  row.addEventListener('pointerup', resetOpacity)
  row.addEventListener('pointercancel', resetOpacity)
  row.addEventListener('pointerleave', resetOpacity)
  row.addEventListener('click', (ev) => {
    ev.preventDefault()
    ev.stopPropagation()
    onActivate()
  })

  const sep = (
    match.separatorTemplate
      ? match.separatorTemplate.cloneNode(true)
      : match.listGroup.ownerDocument.createElement('div')
  ) as HTMLElement
  sep.setAttribute(VOICE_PLAY_SEP_ATTR, '1')
  if (!match.separatorTemplate) {
    sep.style.height = '1px'
    sep.style.marginLeft = '52px'
    sep.style.backgroundColor = 'rgba(128,128,128,0.18)'
  }

  const insertBeforeNode = match.copyRow.nextSibling
  match.listGroup.insertBefore(sep, insertBeforeNode)
  match.listGroup.insertBefore(row, sep.nextSibling)
  return row
}
