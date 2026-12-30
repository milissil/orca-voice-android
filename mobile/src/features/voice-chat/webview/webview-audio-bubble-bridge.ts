import { parseRawAudioVoiceMessage } from '../audio/voice-audio-bubble-parser'

export const VOICE_AUDIO_BUBBLE_ATTR = 'data-orca-voice-audio-bubble'
export const VOICE_AUDIO_HIDDEN_ATTR = 'data-orca-voice-audio-hidden'
export const VOICE_AUDIO_ROW_CHECKED_ATTR = 'data-orca-voice-audio-checked'

export type WebAudioBubbleUiState = {
  activeKey: string | null
  status: 'idle' | 'loading' | 'playing'
  errorKey: string | null
  errorMessage: string | null
}

/**
 * Pure DOM helper mirroring the WebView script's WeChat voice-bubble transformation for
 * unmodified desktop bundles: hides the 6-line raw path without mutating React's underlying
 * message text and injects an inline click-to-play 3-arc voice bubble preserving long-press.
 */
export function transformRawAudioBubblesInDocument(
  doc: Document,
  onTogglePlay: (payload: { bubbleKey: string; audioPath: string }) => void
): number {
  let created = 0
  const rows = Array.from(
    doc.querySelectorAll(`[data-testid^="chat-row:"]:not([${VOICE_AUDIO_ROW_CHECKED_ATTR}="1"])`)
  )
  for (const row of rows) {
    if (row.querySelector(`[${VOICE_AUDIO_BUBBLE_ATTR}="1"]`)) {
      row.setAttribute(VOICE_AUDIO_ROW_CHECKED_ATTR, '1')
      continue
    }
    const rawText = (row.textContent ?? '').replace(/\u200B/g, '').trim()
    if (!rawText) {
      continue
    }
    if (!rawText.includes('听原声')) {
      row.setAttribute(VOICE_AUDIO_ROW_CHECKED_ATTR, '1')
      continue
    }
    const candidates = Array.from(row.querySelectorAll('div, p, span'))
    let matchedEl: HTMLElement | null = null
    let matchedParsed: ReturnType<typeof parseRawAudioVoiceMessage> = null
    for (let i = candidates.length - 1; i >= 0; i -= 1) {
      const el = candidates[i] as HTMLElement
      const txt = (el.textContent ?? '').replace(/\u200B/g, '').trim()
      const parsed = parseRawAudioVoiceMessage(txt)
      if (parsed) {
        matchedEl = el
        matchedParsed = parsed
        break
      }
    }
    if (!matchedEl || !matchedParsed) {
      const parsedWhole = parseRawAudioVoiceMessage(rawText)
      if (parsedWhole && row.firstElementChild) {
        matchedEl = row.firstElementChild as HTMLElement
        matchedParsed = parsedWhole
      }
    }
    if (!matchedEl || !matchedParsed) {
      continue
    }

    const rowId = (row.getAttribute('data-testid') ?? '').replace(/^chat-row:/, '')
    const bubbleKey = rowId ? `${rowId}:${matchedParsed.audioPath}` : matchedParsed.audioPath
    const parent = matchedEl.parentElement
    if (!parent) {
      continue
    }

    matchedEl.setAttribute(VOICE_AUDIO_HIDDEN_ATTR, '1')
    matchedEl.style.display = 'none'

    const fileName = matchedParsed.audioPath.split(/[\\/]/).pop()?.toLowerCase() ?? ''
    if (fileName) {
      for (const sibling of Array.from(parent.children)) {
        if (sibling === matchedEl) {
          continue
        }
        const sibText = (sibling.textContent ?? '').trim().toLowerCase()
        if (sibText === fileName) {
          ;(sibling as HTMLElement).setAttribute(VOICE_AUDIO_HIDDEN_ATTR, '1')
          ;(sibling as HTMLElement).style.display = 'none'
        }
      }
    }

    const wrap = doc.createElement('div')
    wrap.setAttribute(VOICE_AUDIO_BUBBLE_ATTR, '1')
    wrap.setAttribute('data-bubble-key', bubbleKey)
    wrap.setAttribute('data-audio-path', matchedParsed.audioPath)
    wrap.setAttribute('data-state', 'idle')

    const btn = doc.createElement('div')
    btn.setAttribute('role', 'button')
    btn.setAttribute('data-orca-voice-bubble-btn', '1')
    btn.style.width = `${matchedParsed.bubbleWidthDp}px`
    btn.style.display = 'inline-flex'
    btn.style.alignItems = 'center'
    btn.style.justifyContent = 'space-between'
    btn.style.gap = '8px'
    btn.style.padding = '7px 11px'
    btn.style.borderRadius = '14px'
    btn.style.cursor = 'pointer'
    btn.style.userSelect = 'none'

    const label = matchedParsed.durationLabel ?? '原声'
    const sizeHtml = matchedParsed.sizeLabel
      ? `<span style="font-size:11px;opacity:0.65;margin-left:5px">${matchedParsed.sizeLabel}</span>`
      : ''
    btn.innerHTML = `<span class="orca-vb-wave"><svg width="18" height="18" viewBox="0 0 24 24" fill="none"><path class="orca-vb-arc1" d="M6.5 9.5a3.5 3.5 0 0 1 0 5" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/><path class="orca-vb-arc2" d="M10.5 6.8a7.2 7.2 0 0 1 0 10.4" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/><path class="orca-vb-arc3" d="M14.5 4.2a11 11 0 0 1 0 15.6" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg></span><span style="font-size:14px;font-weight:600;font-variant-numeric:tabular-nums">${label}${sizeHtml}</span>`

    const errLine = doc.createElement('div')
    errLine.setAttribute('data-orca-voice-bubble-err', '1')
    errLine.style.display = 'none'
    errLine.style.fontSize = '11.5px'
    errLine.style.marginTop = '4px'
    errLine.style.color = '#DC2626'

    let downAt = 0
    btn.addEventListener('pointerdown', () => {
      downAt = Date.now()
    })
    btn.addEventListener('click', (ev) => {
      ev.preventDefault()
      ev.stopPropagation()
      if (downAt > 0 && Date.now() - downAt >= 420) {
        return
      }
      onTogglePlay({ bubbleKey, audioPath: matchedParsed.audioPath })
    })

    wrap.appendChild(btn)
    wrap.appendChild(errLine)
    parent.insertBefore(wrap, matchedEl.nextSibling)
    row.setAttribute(VOICE_AUDIO_ROW_CHECKED_ATTR, '1')
    created += 1
  }
  return created
}

export function applyWebAudioBubbleStateInDocument(
  doc: Document,
  state: WebAudioBubbleUiState
): void {
  const wraps = Array.from(doc.querySelectorAll(`[${VOICE_AUDIO_BUBBLE_ATTR}="1"]`))
  for (const wrap of wraps) {
    const key = wrap.getAttribute('data-bubble-key')
    const nextState = state.activeKey && key === state.activeKey ? state.status : 'idle'
    wrap.setAttribute('data-state', nextState)
    const errEl = wrap.querySelector('[data-orca-voice-bubble-err="1"]') as HTMLElement | null
    if (errEl) {
      if (state.errorKey && key === state.errorKey && state.errorMessage) {
        errEl.textContent = state.errorMessage
        errEl.style.display = 'block'
      } else {
        errEl.textContent = ''
        errEl.style.display = 'none'
      }
    }
  }
}

/** Browser-side JS snippet embedded into WebViewVoiceBridge for live WeChat voice-bubble rendering. */
export function buildWebViewAudioBubbleSnippet(): string {
  return `
  var BUBBLE_ATTR = ${JSON.stringify(VOICE_AUDIO_BUBBLE_ATTR)};
  var HIDDEN_ATTR = ${JSON.stringify(VOICE_AUDIO_HIDDEN_ATTR)};
  var CHECKED_ATTR = ${JSON.stringify(VOICE_AUDIO_ROW_CHECKED_ATTR)};
  var STYLE_ID = 'orca-voice-bubble-style-v1';
  var RAW_AUDIO_MSG_RE = /^听原声(?:\\s*·\\s*([\\d.]+s))?(?:\\s*·\\s*([\\d.]+\\s*[KMG]?B))?[:：]\\s*\\n(.+\\.(?:m4a|wav|mp3|aac|ogg|opus))$/i;

  function ensureBubbleStyle() {
    if (document.getElementById(STYLE_ID)) return;
    var st = document.createElement('style');
    st.id = STYLE_ID;
    st.textContent =
      '@keyframes orcaVbArc2{0%,30%{opacity:.22}31%,100%{opacity:1}}' +
      '@keyframes orcaVbArc3{0%,62%{opacity:.22}63%,100%{opacity:1}}' +
      '@keyframes orcaVbSpin{from{transform:rotate(0deg)}to{transform:rotate(360deg)}}' +
      '[' + BUBBLE_ATTR + '="1"][data-state="playing"] .orca-vb-arc2{animation:orcaVbArc2 .9s infinite}' +
      '[' + BUBBLE_ATTR + '="1"][data-state="playing"] .orca-vb-arc3{animation:orcaVbArc3 .9s infinite}' +
      '[' + BUBBLE_ATTR + '="1"][data-state="loading"] .orca-vb-spin{display:inline-block!important;animation:orcaVbSpin .8s linear infinite}' +
      '[' + BUBBLE_ATTR + '="1"][data-state="loading"] .orca-vb-wave{display:none!important}';
    (document.head || document.documentElement).appendChild(st);
  }

  function computeBubbleWidth(durSec) {
    if (!durSec || !isFinite(durSec) || durSec <= 0) return 132;
    var clamped = Math.min(60, Math.max(1, durSec));
    return Math.min(220, Math.max(110, Math.round(110 + ((clamped - 1) / 59) * 110)));
  }

  function parseRawAudioText(txt) {
    var trimmed = (txt || '').replace(/\\u200B/g, '').trim();
    if (!trimmed || trimmed.indexOf('听原声') !== 0) return null;
    var m = RAW_AUDIO_MSG_RE.exec(trimmed);
    if (!m) return null;
    var p = (m[3] || '').trim();
    if (!p || p.indexOf('\\n') >= 0 || p.indexOf('\\r') >= 0) return null;
    var durLbl = m[1] ? m[1].trim() : null;
    var durSec = durLbl ? parseFloat(durLbl.slice(0, -1)) : NaN;
    var szLbl = m[2] ? m[2].replace(/\\s+/g, ' ').trim() : null;
    return {
      durationLabel: durLbl,
      durationSeconds: isFinite(durSec) && durSec > 0 ? durSec : null,
      sizeLabel: szLbl,
      audioPath: p,
      width: computeBubbleWidth(isFinite(durSec) ? durSec : null)
    };
  }

  function isDarkScheme() {
    try {
      if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) return true;
      var bg = getComputedStyle(document.body).backgroundColor || '';
      var rgb = bg.match(/\\d+/g);
      if (rgb && rgb.length >= 3) {
        return (0.299 * (+rgb[0]) + 0.587 * (+rgb[1]) + 0.114 * (+rgb[2])) < 128;
      }
    } catch (_) {}
    return false;
  }

  function applyBubbleUiState() {
    var dark = isDarkScheme();
    var bs = state.bubbleState;
    var wraps = document.querySelectorAll('[' + BUBBLE_ATTR + '="1"]');
    for (var i = 0; i < wraps.length; i++) {
      var wrap = wraps[i];
      var key = wrap.getAttribute('data-bubble-key') || '';
      var st = (bs.activeKey && bs.activeKey === key) ? (bs.status || 'idle') : 'idle';
      wrap.setAttribute('data-state', st);
      var btn = wrap.querySelector('[data-orca-voice-bubble-btn="1"]');
      if (btn) {
        var active = st === 'playing' || st === 'loading';
        btn.style.borderColor = active ? (dark ? '#34D399' : '#07C160') : 'transparent';
      }
      var err = wrap.querySelector('[data-orca-voice-bubble-err="1"]');
      if (err) {
        if (bs.errorKey && bs.errorKey === key && bs.errorMessage) {
          err.textContent = bs.errorMessage;
          err.style.display = 'block';
        } else {
          err.textContent = '';
          err.style.display = 'none';
        }
      }
    }
  }

  function scanAudioBubbles() {
    var rows = document.querySelectorAll('[data-testid^="chat-row:"]:not([' + CHECKED_ATTR + '="1"])');
    if (!rows.length) return;
    ensureBubbleStyle();
    var dark = isDarkScheme();
    for (var r = 0; r < rows.length; r++) {
      var row = rows[r];
      if (row.querySelector('[' + BUBBLE_ATTR + '="1"]')) {
        row.setAttribute(CHECKED_ATTR, '1');
        continue;
      }
      var rowText = (row.textContent || '').replace(/\\u200B/g, '').trim();
      if (!rowText) continue;
      if (rowText.indexOf('听原声') < 0) {
        row.setAttribute(CHECKED_ATTR, '1');
        continue;
      }
      var candidates = row.querySelectorAll('div, p, span');
      var matchedEl = null;
      var parsed = null;
      for (var c = candidates.length - 1; c >= 0; c--) {
        var candidate = candidates[c];
        var p = parseRawAudioText(candidate.textContent || '');
        if (p) {
          matchedEl = candidate;
          parsed = p;
          break;
        }
      }
      if (!matchedEl || !parsed) {
        var whole = parseRawAudioText(rowText);
        if (whole && row.firstElementChild) {
          matchedEl = row.firstElementChild;
          parsed = whole;
        }
      }
      if (!matchedEl || !parsed || !matchedEl.parentElement) continue;

      var parent = matchedEl.parentElement;
      matchedEl.setAttribute(HIDDEN_ATTR, '1');
      matchedEl.style.display = 'none';

      var fname = (parsed.audioPath.split(/[\\\\/]/).pop() || '').toLowerCase();
      if (fname) {
        for (var s = 0; s < parent.children.length; s++) {
          var sib = parent.children[s];
          if (sib === matchedEl) continue;
          if (((sib.textContent || '').trim().toLowerCase()) === fname) {
            sib.setAttribute(HIDDEN_ATTR, '1');
            sib.style.display = 'none';
          }
        }
      }

      var tid = row.getAttribute('data-testid') || '';
      var rowId = tid.indexOf('chat-row:') === 0 ? tid.slice(9) : tid;
      var bubbleKey = rowId ? (rowId + ':' + parsed.audioPath) : parsed.audioPath;

      var wrap = document.createElement('div');
      wrap.setAttribute(BUBBLE_ATTR, '1');
      wrap.setAttribute('data-bubble-key', bubbleKey);
      wrap.setAttribute('data-audio-path', parsed.audioPath);
      wrap.setAttribute('data-state', 'idle');

      var btn = document.createElement('div');
      btn.setAttribute('role', 'button');
      btn.setAttribute('data-orca-voice-bubble-btn', '1');
      btn.style.width = parsed.width + 'px';
      btn.style.maxWidth = '100%';
      btn.style.minHeight = '36px';
      btn.style.display = 'inline-flex';
      btn.style.flexDirection = 'row-reverse';
      btn.style.alignItems = 'center';
      btn.style.justifyContent = 'space-between';
      btn.style.gap = '8px';
      btn.style.padding = '7px 11px';
      btn.style.borderRadius = '14px';
      btn.style.border = '1.5px solid transparent';
      btn.style.backgroundColor = dark ? '#1A5E3A' : '#95EC69';
      btn.style.color = dark ? '#ECFDF5' : '#111827';
      btn.style.boxSizing = 'border-box';
      btn.style.userSelect = 'none';
      btn.style.webkitUserSelect = 'none';

      var durLabel = parsed.durationLabel || '原声';
      var sizeSpan = parsed.sizeLabel
        ? '<span style="font-size:11px;opacity:.68;margin-left:5px">' + parsed.sizeLabel + '</span>'
        : '';
      btn.innerHTML =
        '<span class="orca-vb-spin" style="display:none;width:15px;height:15px;border:2px solid currentColor;border-top-color:transparent;border-radius:50%"></span>' +
        '<span class="orca-vb-wave" style="display:inline-flex;transform:scaleX(-1)"><svg width="18" height="18" viewBox="0 0 24 24" fill="none">' +
        '<path class="orca-vb-arc1" d="M6.5 9.5a3.5 3.5 0 0 1 0 5" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>' +
        '<path class="orca-vb-arc2" d="M10.5 6.8a7.2 7.2 0 0 1 0 10.4" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>' +
        '<path class="orca-vb-arc3" d="M14.5 4.2a11 11 0 0 1 0 15.6" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>' +
        '</svg></span>' +
        '<span style="font-size:14px;font-weight:600;font-variant-numeric:tabular-nums;white-space:nowrap">' + durLabel + sizeSpan + '</span>';

      var errEl = document.createElement('div');
      errEl.setAttribute('data-orca-voice-bubble-err', '1');
      errEl.style.display = 'none';
      errEl.style.fontSize = '11.5px';
      errEl.style.lineHeight = '15px';
      errEl.style.marginTop = '4px';
      errEl.style.maxWidth = '240px';
      errEl.style.color = dark ? '#FF6B6B' : '#DC2626';

      (function(bBtn, bKey, bPath){
        var downAt = 0;
        var downX = 0;
        var downY = 0;
        bBtn.addEventListener('pointerdown', function(ev){
          downAt = Date.now();
          downX = ev.clientX || 0;
          downY = ev.clientY || 0;
        });
        bBtn.addEventListener('click', function(ev){
          ev.preventDefault();
          ev.stopPropagation();
          var moved = Math.abs((ev.clientX || 0) - downX) > 12 || Math.abs((ev.clientY || 0) - downY) > 12;
          if (moved || (downAt > 0 && Date.now() - downAt >= 420)) return;
          if (state.port) {
            try {
              state.port.postMessage(JSON.stringify({
                type: 'toggle_play_audio_bubble',
                bubbleKey: bKey,
                audioPath: bPath
              }));
            } catch (_) {}
          }
        });
      })(btn, bubbleKey, parsed.audioPath);

      wrap.appendChild(btn);
      wrap.appendChild(errEl);
      parent.insertBefore(wrap, matchedEl.nextSibling);
      row.setAttribute(CHECKED_ATTR, '1');
    }
    applyBubbleUiState();
  }
`
}
