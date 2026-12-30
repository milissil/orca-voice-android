import {
  classifyExtractedMessageText,
  dismissMessageActionSheet,
  extractSpeakableMessageFromRow,
  findOpenMessageActionSheet,
  injectVoicePlayRowIntoActionSheet,
  VOICE_PLAY_ROW_ATTR,
  VOICE_PLAY_SEP_ATTR,
  type ExtractedWebMessageClassification,
  type MessageActionSheetMatch
} from './message-action-sheet-dom'
import {
  applyWebAudioBubbleStateInDocument,
  buildWebViewAudioBubbleSnippet,
  transformRawAudioBubblesInDocument,
  VOICE_AUDIO_BUBBLE_ATTR,
  VOICE_AUDIO_HIDDEN_ATTR,
  VOICE_AUDIO_ROW_CHECKED_ATTR,
  type WebAudioBubbleUiState
} from './webview-audio-bubble-bridge'

export {
  applyWebAudioBubbleStateInDocument,
  classifyExtractedMessageText,
  dismissMessageActionSheet,
  extractSpeakableMessageFromRow,
  findOpenMessageActionSheet,
  injectVoicePlayRowIntoActionSheet,
  transformRawAudioBubblesInDocument,
  VOICE_AUDIO_BUBBLE_ATTR,
  VOICE_AUDIO_HIDDEN_ATTR,
  VOICE_AUDIO_ROW_CHECKED_ATTR,
  VOICE_PLAY_ROW_ATTR,
  VOICE_PLAY_SEP_ATTR,
  type ExtractedWebMessageClassification,
  type MessageActionSheetMatch,
  type WebAudioBubbleUiState
}

export const WEBVIEW_VOICE_PORT_HANDSHAKE = '__ORCA_VOICE_PORT_V1__'

/**
 * Self-contained browser script evaluated inside Orca's Android WebView via `WebViewVoiceBridge`.
 * Uses passive pointer/touch tracking on `[data-testid^="chat-row:"]` + debounced incremental
 * `MutationObserver` on `document.body`, handling BOTH long-press "播放语音" injection AND
 * WeChat-style inline raw-audio voice bubbles over the dedicated `WebMessagePort`.
 */
export function buildWebViewMessageVoiceBridgeScript(): string {
  const audioBubbleSnippet = buildWebViewAudioBubbleSnippet()
  return `(function(){
  var HANDSHAKE = ${JSON.stringify(WEBVIEW_VOICE_PORT_HANDSHAKE)};
  var ROW_ATTR = ${JSON.stringify(VOICE_PLAY_ROW_ATTR)};
  var SEP_ATTR = ${JSON.stringify(VOICE_PLAY_SEP_ATTR)};
  if (window.__orcaVoiceMenuBridgeV1) {
    if (typeof window.__orcaVoiceMenuBridgeV1.scan === 'function') {
      window.__orcaVoiceMenuBridgeV1.scan();
    }
    return 'already_installed';
  }
  var COPY_LABELS = { '复制消息': 1, '复制': 1, '複製訊息': 1, '複製': 1, 'Copy message': 1, 'Copy': 1 };
  var COMPANION_LABELS = {
    '引用': 1, 'Quote': 1, '选择文本': 1, '選取文字': 1, 'Select text': 1,
    '从此回复创建分支': 1, '從此回覆建立分支': 1, 'Fork from this response': 1,
    '编辑': 1, '編輯': 1, 'Edit': 1, '复制并开启新聊天': 1, '複製並開啟新聊天': 1, 'Copy & start new chat': 1
  };
  var SHEET_TITLES = { '消息': 1, '訊息': 1, 'Message': 1 };
  var AUDIO_EXT_RE = /\\.(?:m4a|wav|mp3|aac|ogg|opus)\\b/i;
  var AUDIO_PROMPT_ONLY_RE = /^(?:听原声|原声|语音|音频|文件|KB|MB|B|[·•:：\\s\\d.s秒\\[\\]()（）])+$/i;
  var PATH_STRIP_RE = /(?:[A-Za-z]:[\\\\/]|file:\\/\\/\\/?|\\/Users\\/|\\/home\\/|\\/data\\/)[^\\s"'<>|)\\]}]+/gi;
  var STATUS_LINE_RE = /^(?:工作了\\s*\\d+\\s*(?:秒|分钟|分)|Worked for\\s+\\d+\\s*[smh]|已更新\\s*\\d+\\s*个事项).*$/gm;

  var state = {
    port: null,
    activeMessageId: null,
    lastRowEl: null,
    lastRowId: '',
    bubbleState: { activeKey: null, status: 'idle', errorKey: null, errorMessage: null }
  };
${audioBubbleSnippet}
  function normText(el) {
    return ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim();
  }

  function recordRowFromTarget(target) {
    if (!target || typeof target.closest !== 'function') return;
    var row = target.closest('[data-testid^="chat-row:"]');
    if (row) {
      state.lastRowEl = row;
      var tid = row.getAttribute('data-testid') || '';
      state.lastRowId = tid.indexOf('chat-row:') === 0 ? tid.slice(9) : tid;
    }
  }

  function extractRowPayload(rowEl) {
    if (!rowEl || !rowEl.isConnected) return { rawText: '', isAudioRef: false };
    var bubble = rowEl.querySelector('[' + BUBBLE_ATTR + '="1"]');
    if (bubble) {
      var p = bubble.getAttribute('data-audio-path') || '';
      return { rawText: p ? ('听原声：\\n' + p) : '', isAudioRef: true };
    }
    var clone = rowEl.cloneNode(true);
    var sels = ['[data-testid^="chat-member:"]', '[role="button"]', 'button', '[aria-hidden="true"]', 'svg', 'script', 'style'];
    for (var s = 0; s < sels.length; s++) {
      var nodes = clone.querySelectorAll(sels[s]);
      for (var j = 0; j < nodes.length; j++) {
        nodes[j].remove();
      }
    }
    var pres = clone.querySelectorAll('pre');
    for (var p = 0; p < pres.length; p++) {
      pres[p].textContent = ' 代码片段省略 ';
    }
    var rawText = (clone.textContent || '')
      .replace(/\\u200B/g, '')
      .replace(STATUS_LINE_RE, '')
      .replace(/[ \\t]+\\n/g, '\\n')
      .replace(/\\n{3,}/g, '\\n\\n')
      .trim();
    var withoutPaths = rawText.replace(PATH_STRIP_RE, ' 文件 ').trim();
    var isAudioRef = AUDIO_EXT_RE.test(rawText) && AUDIO_PROMPT_ONLY_RE.test(withoutPaths || '文件');
    return { rawText: rawText, isAudioRef: isAudioRef };
  }

  function voiceSvg(playing) {
    if (playing) {
      return '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="5" y="5" rx="2"/></svg>';
    }
    return '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z"/><path d="M16 9a5 5 0 0 1 0 6"/><path d="M19.364 18.364a9 9 0 0 0 0-12.728"/></svg>';
  }

  function updateRowVisual(row, label, playing) {
    var existingSvg = row.querySelector('svg');
    if (existingSvg && existingSvg.parentElement) {
      var stroke = existingSvg.getAttribute('stroke') || existingSvg.getAttribute('color') || (existingSvg.style && existingSvg.style.color) || 'currentColor';
      var wrap = existingSvg.parentElement;
      wrap.innerHTML = voiceSvg(playing);
      var nextSvg = wrap.querySelector('svg');
      if (nextSvg && stroke && stroke !== 'none') nextSvg.setAttribute('stroke', stroke);
    }
    var walker = document.createTreeWalker(row, 4);
    var updated = false;
    var n = walker.nextNode();
    while (n) {
      if ((n.nodeValue || '').trim().length > 0) {
        n.nodeValue = updated ? '' : label;
        updated = true;
      }
      n = walker.nextNode();
    }
    if (!updated) {
      var sp = document.createElement('span');
      sp.textContent = label;
      row.appendChild(sp);
    }
    row.setAttribute('aria-label', label);
    row.removeAttribute('aria-disabled');
  }

  function dismissModal(modal) {
    var btns = modal.querySelectorAll('[role="button"]');
    for (var i = 0; i < btns.length; i++) {
      var lbl = (btns[i].getAttribute('aria-label') || '').trim();
      if (/dismiss drawer|关闭抽屉|关闭/i.test(lbl)) {
        btns[i].click();
        return;
      }
    }
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  }

  function findSheet() {
    var modals = document.querySelectorAll('[aria-modal="true"]');
    for (var i = modals.length - 1; i >= 0; i--) {
      var modal = modals[i];
      var btns = modal.querySelectorAll('[role="button"]');
      var copyRow = null;
      for (var b = 0; b < btns.length; b++) {
        if (COPY_LABELS[normText(btns[b])]) {
          copyRow = btns[b];
          break;
        }
      }
      if (!copyRow || !copyRow.parentElement) continue;
      var group = copyRow.parentElement;
      var hasCompanion = false;
      var sepTemplate = null;
      for (var c = 0; c < group.children.length; c++) {
        var ch = group.children[c];
        if (ch.getAttribute('role') === 'button') {
          if (COMPANION_LABELS[normText(ch)]) hasCompanion = true;
        } else if (!sepTemplate && !ch.hasAttribute(SEP_ATTR) && normText(ch) === '') {
          sepTemplate = ch;
        }
      }
      if (!hasCompanion) continue;
      var copyLbl = normText(copyRow);
      var explicit = copyLbl === '复制消息' || copyLbl === 'Copy message';
      var hasHeader = explicit;
      if (!hasHeader) {
        var all = modal.querySelectorAll('*');
        for (var k = 0; k < all.length; k++) {
          if (all[k].children.length === 0 && SHEET_TITLES[normText(all[k])]) {
            hasHeader = true;
            break;
          }
        }
      }
      if (!hasHeader) continue;
      return { modal: modal, group: group, copyRow: copyRow, sepTemplate: sepTemplate };
    }
    return null;
  }

  function scanAndInject() {
    scanAudioBubbles();
    var found = findSheet();
    if (!found) return;
    var targetId = state.lastRowId || ('msg-' + Date.now());
    var isPlaying = Boolean(state.activeMessageId && targetId && state.activeMessageId === targetId);
    var label = isPlaying ? '停止播报' : '播放语音';
    var existing = found.group.querySelector('[' + ROW_ATTR + '="1"]');
    if (existing) {
      updateRowVisual(existing, label, isPlaying);
      return;
    }
    var row = found.copyRow.cloneNode(true);
    row.setAttribute(ROW_ATTR, '1');
    row.style.opacity = '1';
    row.style.pointerEvents = 'auto';
    updateRowVisual(row, label, isPlaying);
    row.addEventListener('pointerdown', function(){ row.style.opacity = '0.55'; });
    var restore = function(){ row.style.opacity = '1'; };
    row.addEventListener('pointerup', restore);
    row.addEventListener('pointercancel', restore);
    row.addEventListener('pointerleave', restore);
    row.addEventListener('click', function(ev) {
      ev.preventDefault();
      ev.stopPropagation();
      var payload = extractRowPayload(state.lastRowEl);
      var msgId = state.lastRowId || ('msg-' + Date.now());
      if (state.port) {
        try {
          state.port.postMessage(JSON.stringify({
            type: 'toggle_speak_message',
            messageId: msgId,
            text: payload.rawText,
            isAudioRef: payload.isAudioRef
          }));
        } catch (_) {}
      }
      dismissModal(found.modal);
    });
    var sep = found.sepTemplate ? found.sepTemplate.cloneNode(true) : document.createElement('div');
    sep.setAttribute(SEP_ATTR, '1');
    if (!found.sepTemplate) {
      sep.style.height = '1px';
      sep.style.marginLeft = '52px';
      sep.style.backgroundColor = 'rgba(128,128,128,0.18)';
    }
    var afterCopy = found.copyRow.nextSibling;
    found.group.insertBefore(sep, afterCopy);
    found.group.insertBefore(row, sep.nextSibling);
  }

  var onPointer = function(e){ recordRowFromTarget(e.target); };
  document.addEventListener('pointerdown', onPointer, true);
  document.addEventListener('touchstart', onPointer, true);
  document.addEventListener('contextmenu', onPointer, true);
  document.addEventListener('click', onPointer, true);

  var onMessage = function(e) {
    if (e.data === HANDSHAKE && e.ports && e.ports[0]) {
      state.port = e.ports[0];
      state.port.onmessage = function(ev) {
        try {
          var data = JSON.parse(ev.data);
          if (data && data.type === 'playing_state') {
            state.activeMessageId = data.messageId || null;
            scanAndInject();
          } else if (data && data.type === 'audio_bubble_state') {
            state.bubbleState = {
              activeKey: data.activeKey || null,
              status: data.status || 'idle',
              errorKey: data.errorKey || null,
              errorMessage: data.errorMessage || null
            };
            applyBubbleUiState();
          }
        } catch (_) {}
      };
      scanAndInject();
    }
  };
  window.addEventListener('message', onMessage);

  function isOwnInjectedNode(node) {
    if (!node || node.nodeType !== 1) return false;
    return node.hasAttribute(ROW_ATTR) || node.hasAttribute(SEP_ATTR) || node.hasAttribute(BUBBLE_ATTR);
  }

  var timer = null;
  var observer = new MutationObserver(function(mutations) {
    if (timer !== null) return;
    var relevant = false;
    for (var i = 0; i < mutations.length; i++) {
      var added = mutations[i].addedNodes;
      for (var j = 0; j < added.length; j++) {
        if (!isOwnInjectedNode(added[j])) {
          relevant = true;
          break;
        }
      }
      if (relevant) break;
    }
    if (!relevant) return;
    timer = setTimeout(function() {
      timer = null;
      scanAndInject();
    }, 80);
  });
  if (document.body) {
    observer.observe(document.body, { childList: true, subtree: true });
  }
  scanAndInject();
  function uninstall() {
    try { observer.disconnect(); } catch (_) {}
    if (timer !== null) { clearTimeout(timer); timer = null; }
    document.removeEventListener('pointerdown', onPointer, true);
    document.removeEventListener('touchstart', onPointer, true);
    document.removeEventListener('contextmenu', onPointer, true);
    document.removeEventListener('click', onPointer, true);
    window.removeEventListener('message', onMessage);
    if (state.port && typeof state.port.close === 'function') {
      try { state.port.close(); } catch (_) {}
    }
    state.port = null;
    var stale = document.querySelectorAll('[' + ROW_ATTR + '="1"],[' + SEP_ATTR + '="1"],[' + BUBBLE_ATTR + '="1"]');
    for (var i = 0; i < stale.length; i++) {
      stale[i].remove();
    }
    var hidden = document.querySelectorAll('[' + HIDDEN_ATTR + '="1"]');
    for (var h = 0; h < hidden.length; h++) {
      hidden[h].style.display = '';
      hidden[h].removeAttribute(HIDDEN_ATTR);
    }
    var checked = document.querySelectorAll('[' + CHECKED_ATTR + '="1"]');
    for (var c = 0; c < checked.length; c++) {
      checked[c].removeAttribute(CHECKED_ATTR);
    }
    var st = document.getElementById(STYLE_ID);
    if (st) st.remove();
    delete window.__orcaVoiceMenuBridgeV1;
  }
  window.__orcaVoiceMenuBridgeV1 = { scan: scanAndInject, uninstall: uninstall };
  return 'installed';
})();`
}
