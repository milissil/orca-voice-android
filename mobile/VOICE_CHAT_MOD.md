# Orca Android 零费用原声语音对讲 Mod (`android-voice-chat`)

> **开源与接口声明**：本项目为基于 [stablyai/orca](https://github.com/stablyai/orca)（保留根目录原版 MIT `LICENSE`）的非官方开源改版；内置 Edge-TTS 为非官方公共接口，仅供学习交流，接口可能随时变动。
>
> 当前官方基线：`origin/main` @ `4b1f3bff6`（已包含 `android-v0.0.88` tag `3e7b73dcb` 及后续 192 个最新提交；魔改版本 `v0.0.94` / `versionCode 58`）。

本改动在 Orca 安卓端（`mobile/`）加入了**零费用、免转写（原声直传）免提准实时语音对讲**能力：直接把你说话的原声音频传给配对桌面端 Bot（保留完整语气与情绪，不依赖 Google 语音服务 / 系统 STT），并用免费 Edge-TTS 神经拟真女声（及离线 Android 系统 TTS 兜底）流式播报回复。

所有核心代码严格隔离在独立目录中，对官方源码的触碰最小化（仅 4 个文件），便于持续跟随官方最新版 `rebase`。

## 功能特性

- **原地展开/收起 + 全模式桌面悬浮待命 + 微信式原声气泡 + 耗电大瘦身 + 切会话未读自动播报（`v0.0.94`）**：
  - **悬浮球原地展开/收起**：以停靠点 `(x, y, edge)` 为锚点原地展开/收起语音卡片（靠左向右展、靠右向左展、偏下自动向上托举并严格钳制在 `[safeTop, screenHeight - cardHeight - safeBottom - keyboardHeight]` 内），轻量 `useNativeDriver: true` 动画收放无跳变。
  - **全模式桌面悬浮球 + 4 大耗电优化**：`manual`/`ptt` 与 `hands_free` 均支持切后台保留系统级全局悬浮球（区分「发语音待命」「免提通话」「播报中」「快录」视觉态与通知栏文案，且全链路事件诊断不吞错）；`manual`/`ptt` 空闲态彻底关闭硬件 `AudioRecord` 与 20ms DSP 循环、按需持有/释放 `PARTIAL_WAKE_LOCK`、后台/收起态切断高频 `onRecorderLevel` 重绘与无限动画循环、采集热循环零垃圾分配。
  - **微信式气泡内直点播放原声**：在 `MobileNativeChatMessage.tsx` 与 live WebView 双层展示替换 `听原声...\n<path>.m4a`（零改动底层文本、保留长按菜单与桌面 GC），支持 3 弧声波动画、`110~220dp` 动态宽度、30 条/30 MB 本地 LRU 缓存（本机发出 0ms 秒播）+ 复用官方 `agentSessionAttachment.readTextChunk` 远端回拉兜底。
  - **对话流加固**：过滤 8 字符静默占位词 `NO_REPLY`；流式看门狗调宽至 `60s` 并在工具运行/活跃回合心跳时暂停重置、收到真回复或开播立刻清除旧报错；切换聊天会话 A→B 自动播报 B 未播报过的最新 1 条 AI 回复（带 `lastSpokenItemIdBySession` 水位防重复与 BUG-07 防串台）。
  - **真机 ABI 瘦身**：Release 打包仅保留 `arm64-v8a,armeabi-v7a`，APK 体积从 `130.28 MB` 回落至 `~69 MB`。

- **系统级全局悬浮窗 + Android 14+ 前台服务后台通话 + 长按消息播报（`v0.0.93`）**：
  - 在 `mobile/modules/orca-voice-chat/android/src/main/AndroidManifest.xml` 中声明 `SYSTEM_ALERT_WINDOW`、`FOREGROUND_SERVICE`、`FOREGROUND_SERVICE_MICROPHONE`、`FOREGROUND_SERVICE_MEDIA_PLAYBACK`、`POST_NOTIFICATIONS`、`WAKE_LOCK`、`REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` 及 `FloatingVoiceBubbleService`（`android:exported="false"`，`foregroundServiceType="microphone|mediaPlayback"`，`stopWithTask="false"`）。
  - 切到微信/其他应用或桌面时，由 `OnActivityEntersBackground` 零延迟拉起原生 `TYPE_APPLICATION_OVERLAY` 全局悬浮球（`FLAG_NOT_FOCUSABLE | FLAG_LAYOUT_IN_SCREEN`，不抢任何应用键盘焦点；适配深浅色；4 态色环 + 实时通话秒数；支持全屏自由拖动、左右贴边平滑吸附与位置记忆；并在收起/展开/旋转时按实测宽高实时钳制，绝不裁出右边缘；轻点展开 `闭麦/开麦`、`重播`、`回应用`、`挂断` 原生操作条；常驻前台通知带 `静音` 与 `挂断` 按钮；持有轻量 `PARTIAL_WAKE_LOCK` 并在挂断/销毁时严格释放）。
  - 后台通话开启且前台服务运行期间，切后台不再暂停录音、上传、`agentSession.subscribe` 与 Edge-TTS 播报；通过无侵入式 `BackgroundRpcKeepaliveController` 维持官方 `RpcClient` 在后台的直连重连与 Relay 30s 宽限保活；统一 `VoiceAudioFocusController` 处理来电/抖音抢音频焦点（临时中断自动续听，永久丢失琥珀暂停待点击恢复）；设置页提供一键直跳悬浮窗/通知/关闭电池优化引导与国产 ROM 保活提示。
  - **长按任意聊天消息「播放语音 / 停止播报」**：通过 Android 原生 `WebViewVoiceBridge.kt`（`WebMessageChannel` + `MutationObserver`，零改动桌面端与官方 WebShell 包）在长按消息底部菜单自动注入深浅色 1:1 匹配的「播放语音」行，直接读取目标 DOM 纯文本（不污染剪贴板，自动剔除思考/工具块与代码/路径；对 `.m4a` 语音附件消息给出友好提示），即使未开启对讲也能一键用 Edge-TTS 朗读并在播报期间通过浮球红色停止按钮或再次点击停止。
  - **语音设置现代分组卡片重构 + 默认「点按录音」**：浅色 `#F5F6F8/#FFFFFF` / 深色 `#111113/#1C1C1F` 分组卡片、顶部拖拽把手、等宽分段控制器（模式默认「点按录」，支持切「按住说 / 免提通话」且不会在点击「发语音」时被写回覆盖）、紧凑 2×3 音色网格、规范「1.0x」语速、丝滑不卡顿 `ScrollView`（4Hz 隔离校准读数）以及 Relay 配对宿主经 `PAIRING_GET_DIRECT_ENDPOINTS_METHOD` 自动推导局域网 `:1235` 中转地址。
- **微信级交互重构（浅色/深色主题自适应 + 全屏自由拖动贴边吸附）**：
  - **折叠态精致浮球**：100% 不透明实心 48dp 圆球（无透字），全屏任意 X/Y 拖动，松手 `Animated.spring` 自动吸附左右屏边并经 `AsyncStorage` 持久化位置；软键盘弹出时自动上移避让输入框；轻点展开 3 项快捷菜单（`发语音` / `通话` / `设置`）。
  - **「微信发语音」（按住说话 · 松开发送 · 上滑取消）**：按下震动即时开录并居中弹出毛玻璃多柱声波浮层 + 秒数；上滑超 `60dp` 变红震动提示「松手取消」，松手删临时 `.m4a`；短按 `<400ms` 轻弹「说话时间太短」；同时在设置中保留可选「点按录音」方便长发言。
  - **「微信语音通话」**：顶部拖拽把手支持上下自由拖动并记忆位置，主界面去除工程师 dB 参数保持极简（通话计时 `MM:SS` + 灵动声波条 + 闭麦静音 / 重播 / 打断 / 最小化 / 红色挂断）；最小化后收成带绿色呼吸光环与计时的小圆球（同样支持全屏拖动吸附左右边）。
  - **分层设置弹窗 + 播报深度净化**：顶部实时探 `/health` 显示电脑插件 `:1235` 在线绿点/红点；音色网格点选即试听；「按住说/点按」模式下自动隐藏免提专属 VAD 项；dB 校准、中转地址、诊断日志收进默认折叠的「高级与调试」区；播报文本自动过滤长 Windows/POSIX 文件路径、SHA-256/UUID 哈希、代码块与 URL；手机未装系统 TTS 时给出友好中文引导；来电/抢占音频焦点优雅暂停并在回前台恢复。
  - 独立 Kotlin 原生录音模块 `VoiceAudioRecorder.kt` + `VoicePcmAnalyzer.kt` 使用 `AudioRecord`（16 kHz / 16-bit 单声道，`VOICE_RECOGNITION` 源 + `MIC` 兜底；启用硬件 `NoiseSuppressor` 并显式关闭 `AutomaticGainControl` 避免静默期放大底噪；含 500ms 前置环形缓冲不吞首字与末尾静音裁剪），实时输出 250–3400Hz 人声带能量、人声带占比、过零率与峰值因数，并在封装 `.m4a`/`.wav` 前对裁剪后的 PCM 做二次有效人声时长与能量校验（不达标直接丢弃删临时文件、零上传）。
  - 抗噪自适应 VAD（`VoiceActivityDetector`）：25 帧分位数底噪跟踪（最高适配至 `-20 dBFS` 嘈杂环境）+ 播报后 `750ms` 回声冷却与 `500ms` 快速重校准，要求有效人声帧累计 `>= 420ms`（`防噪` 档 `>= 480ms`）且具备连续人声簇（过滤低频敲桌/手机轻碰/衣物摩擦/键盘尖峰）；主控制卡直接提供 **「免提 / 手动」一键切换**、**带触发阈值竖线与实时 dB/底噪 dB 读数的音量条**、**连续全零/平直帧麦克风抢占检测** 以及 **「重播最近回复」** 按钮。
  - 复用 Orca 官方既有分片上传协议 `uploadMobileAgentSessionAttachment`（`agentSessionAttachment.uploadStart/Append/Commit`，上限 50 MB）上传原声至桌面端 `<userData>/agent-session-attachments/<uploadId>/<name>`，校验非空并等待 `250ms` 落盘缓冲后再通过 `agentSession.send` 发送极简两行语音指令 `听原声：\n<path>`（消除第一下 `read_file` 毫秒级竞态，桌面端自动认领附件防 GC 清理）。上传完成后无论成功或取消均立即删除手机本地临时录音文件。
  - 若当前处于非结构化/终端型会话，会给出明确中文提示（`原声直传目前支持 Bot 与结构化对话，请切回 Bot 聊天使用`），绝不向终端写入死路径。
- **零费用拟真播报 (TTS) + 电脑局域网中转（免手机代理）+ 离线兜底（随时独立可试听）**：
  - 统一 `TtsProvider` 抽象层（后续可扩展豆包 / MiniMax 等音色，只需实现 `TtsProvider` 并在 `TtsProviderRegistry` 注册）。
  - **三段自动回落链**：① **电脑局域网 Edge-TTS 中转（优先，`RelayEdgeTtsProvider`）** — 自动从已配对电脑宿主 IP 推导 `http://<host>:1235/tts`（设置页可自定义或关闭），让无代理国产手机通过电脑网络稳定拿到微软晓伊女声 MP3；② **手机直连 Edge-TTS**（`Sec-MS-GEC v2` + 规范 32 位 hex `X-RequestId` + 403 时钟偏移自愈）；③ **Android 系统 `TextToSpeech` 离线兜底**（自动探测国产 ROM 已装 TTS 引擎）。
  - 提供零依赖 Node 24 局域网中转脚本：`mobile/scripts/edge-tts-relay.mjs`（配合 `edge-tts-relay-protocol.mjs`，监听 `0.0.0.0:1235`，提供 `GET /health`、`POST /tts`、`GET /tts`）。
  - 设置弹窗（`<VoiceChatSettingsSheet />`）已彻底独立于对讲开关与 STT 状态，折叠态右上角「白底胶囊齿轮按钮」随时可点开切换音色/语速/中转地址/VAD 灵敏度并点击「试听」；任何报错均透传真实阶段名与错误码，并提供一键「复制诊断日志（最近 30 条）」。
- **无需修改桌面端**：本方案为纯 `mobile/` 实现，直接与原版 Orca 桌面端配套运行。

## 目录结构与官方文件改动清单

### 新增独立目录（随官方更新零冲突）

- `mobile/modules/orca-voice-chat/` — Android 原生 Expo 模块（`FloatingVoiceBubbleService.kt` + `FloatingVoiceBubbleView.kt` 系统全局悬浮窗与 Android 14+ 前台通话服务、`VoiceAudioFocusController.kt` 统一音频焦点管理、`VoiceAudioRecorder.kt` 16kHz PCM 前置缓冲采集 + `.m4a`/`.wav` 封装与安全缓存读写、OkHttp Edge-TTS WebSocket 与局域网中转 HTTP 传输、`MediaPlayer` 播放、Android `TextToSpeech` 多引擎离线兜底）。
- `mobile/src/features/voice-chat/` — 本地 VAD 状态机、录音封装上传交付、对讲状态机引擎、局域网中转与直连 Edge-TTS 协议、Markdown 流式分句器、预取播放队列、RPC 会话桥接、诊断日志环缓、设置存储与悬浮 UI。
- `mobile/scripts/edge-tts-relay.mjs` & `mobile/scripts/edge-tts-relay-protocol.mjs` — 零依赖 Node 24 电脑端局域网 Edge-TTS 中转脚本（默认监听 `0.0.0.0:1235`）。
- `mobile/VOICE_CHAT_MOD.md` — 本文档。

### 触碰的官方文件（仅 4 处极小挂载点）

1. `mobile/src/mobile-web-shell/MobileWebShellScreen.tsx` — 在 Web 壳层统一跟踪 `onPageLocation` 并挂载 `<VoiceChatShellOverlay />`（仅在 Android 且聊天页首帧绘制完成后显示），自动覆盖所有宿主文档内嵌打开与直达聊天页：
   - **Bot 主聊天**（`主聊天` / 如 `助手`）、**Bot 子聊天**（通过 `h/[hostId]/index.tsx?open=...` 原地打开或直达 `session/[worktreeId]`，并实时跟随顶部 `[1]` 标签页切换）；
   - **工作区结构化 Agent 对话**（本机、SSH 与配对远程服务器）；
   - **共享 Agent 对话**（`shared/[environmentId]/[sessionId]`，透传 `environmentId` 走官方 `sharedAgentClient`）；
   - 在宿主列表、Items、文件预览、Review 等非聊天页面自动隐藏，保持零侵入。
2. `mobile/src/session/native-chat/transcript/messages/MobileNativeChatMessage.tsx` — 在消息文本块展示层做 1 处极轻挂载：匹配 `听原声...\n<path>.(m4a|wav|mp3|aac|ogg|opus)` 时渲染微信式 `<VoiceAudioMessageBubble />`（底层 `block.text` 与外层 `onLongPress` 菜单零改动）。
3. `mobile/app.json` — 在 `expo-build-properties` 的 `extraProguardRules` 末尾追加 1 行 `-keep class expo.modules.orcavoicechat.** { *; }`，并从 `android.blockedPermissions` 移除 `android.permission.SYSTEM_ALERT_WINDOW` 以允许全局悬浮窗权限正常合入 Manifest。
4. `mobile/app.config.js` — 支持可选环境变量 `ORCA_ANDROID_PACKAGE` / `ORCA_ANDROID_APP_NAME` / `ORCA_ANDROID_VERSION_CODE` / `ORCA_ANDROID_VERSION_NAME`，方便打包与官方 `dev.orca.app` 共存并递增版本号覆盖安装，同时不改动 `app.json` 官方配置。

> 按钮位置与适用范围说明：折叠态右上角（贴右边沿 `right: 4`、高度仅 30dp 紧凑小圆齿轮 + 「对讲」胶囊，且支持手指沿右侧边沿上下拖拽避让聊天气泡），完全避开右上角双横杠/`[1]` 按钮以及底部「随心输入」输入框和右下角原生麦克风图标。多 Bot 群聊页（`group/[groupId]`，采用独立的 `bots.groups.*` 多人回复协议）本版暂未挂载；原声直传需要支持音频多模态 `read_file` 的桌面端 Bot（如 Antigravity）。

## 如何跟随官方最新版更新

```bash
# 1. 拉取官方最新代码
git fetch origin

# 2. 将语音对讲分支变基到官方最新 main
git checkout android-voice-chat
git rebase origin/main
# 若极少数情况下上述 3 个官方挂载文件出现冲突，按提示保留 VoiceChatShellOverlay 挂载行后 git rebase --continue

# 3. 更新依赖并校验
cd mobile
pnpm install
pnpm typecheck
pnpm run check:tests-typecheck
pnpm test src/features/voice-chat/voice-chat-core.test.ts src/features/voice-chat/voice-chat-bot-routing.test.ts src/features/voice-chat/voice-chat-raw-audio.test.ts src/features/voice-chat/voice-chat-wechat-ux.test.ts src/features/voice-chat/voice-chat-background-floating.test.ts src/features/voice-chat/voice-chat-message-menu.test.ts --maxWorkers=2
```

## 启动电脑端局域网 Edge-TTS 中转（无代理手机推荐）

```powershell
# 零依赖，Node 24 直接运行（默认监听 0.0.0.0:1235）
node mobile/scripts/edge-tts-relay.mjs
# 手机端默认自动推导配对电脑 IP:1235，无需手动填地址
```

## 构建 Android APK

### 方式 A：构建与官方 Orca 共存的独立安装包（推荐，无需卸载官方版）

```powershell
cd mobile
$env:ORCA_ANDROID_PACKAGE = "dev.orca.app.voice"
$env:ORCA_ANDROID_APP_NAME = "Orca Voice"
$env:ORCA_ANDROID_VERSION_CODE = "58"
$env:ORCA_ANDROID_VERSION_NAME = "0.0.94"
pnpm exec expo prebuild --platform android --clean
Set-Location android
.\gradlew.bat assembleRelease -PreactNativeArchitectures=arm64-v8a,armeabi-v7a
# 产物位置: mobile/android/app/build/outputs/apk/release/app-release.apk
```

### 方式 B：使用官方包名构建（需先卸载 Play / GitHub 官方签名版）

```powershell
cd mobile
Remove-Item Env:ORCA_ANDROID_PACKAGE -ErrorAction SilentlyContinue
Remove-Item Env:ORCA_ANDROID_APP_NAME -ErrorAction SilentlyContinue
pnpm exec expo prebuild --platform android --clean
Set-Location android
.\gradlew.bat assembleRelease
```
