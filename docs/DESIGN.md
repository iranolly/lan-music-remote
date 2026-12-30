# 设计说明（Windows / macOS 双 Chrome 版）

> 更新：2026-12-31，当前源码版本 `1.4.5`。Windows 与 macOS 共用同一套 Node.js 服务、手机网页和 Windows/macOS 平台差异层。
> 早期“原生音乐客户端 + SMTC/URL Scheme”方案已退役，本文件只描述当前双 Chrome 设计；历史证据保留在 `docs/SUPPLEMENT-2026-12-13.md`、`docs/NETEASE-FOREGROUND-2026-12-13.md`、`docs/PUBLIC-PLAYLISTS-2026-12-14.md` 与 `docs/TESTLOG.md`。

## 1. 目标与硬约束

- 电脑上运行一个局域网 Node.js 服务（默认 `8787`），只监听一个局域网 IPv4 地址；手机浏览器或安卓 WebView 连接同一 Wi-Fi 后打开服务地址，用配对码换取随机令牌。
- 两个专用 Google Chrome 窗口分别打开 `music.163.com`（网易云音乐）与 `y.qq.com`（QQ 音乐）；声音由这两个官方网页播放器发出，不下载、不转播、不做云服务。
- 专用配置目录独立于日常 Chrome：Windows 为 `%LOCALAPPDATA%\lan-music-remote\chrome-netease` / `chrome-qq`，macOS 为 `~/Library/Application Support/lan-music-remote/chrome-netease` / `chrome-qq`。不读取、导出或上传账号密码、Cookie、登录会话、令牌或二维码。
- 不绕过登录、会员、版权或试听限制；不强制置前窗口、无全局鼠标/键盘注入、不操作其他应用。所有页面写入都在对应官网页面内完成；只有官网明确出现“无法自动播放”提示时，才允许一次带用户手势的页面内官方按钮点击。
- 所有播控成功都以官网页面和媒体/进度读回为依据；无法确认时返回明确错误，不把接口返回当成功。自动化模拟测试不冒充真实 Mac、真实手机或真实扬声器验收。

## 2. 总体结构

```
手机浏览器 / 安卓 WebView
        │ HTTP + 配对令牌（单一局域网 IPv4）
        ▼
server/index.js ── 配对/令牌、静态页、搜索/歌单/分享链接、状态缓存、
        │           /api/play、/api/queue、/api/act、/api/seek、/api/volume、
        │           /api/lyrics、/api/karaoke、/api/reopen、/api/update、/api/health
        │
        ├─ server/chrome-service.js ── createChromeService：
        │      · 管理两个专用 Chrome 会话与重开
        │      · 网易云：server/platform/netease-web.js
        │      · QQ：server/qq-web-service.js + platform/qq-web.js
        │      · 跨音源暂停/恢复与后台监看
        │
        ├─ server/chrome-players.js ── 专用 Chrome 启动、配置校验、
        │      holdQQStartupAudio（启动时压住官网自动续播）
        ├─ server/karaoke.js + extension/ktv/ ── 伴唱切换：专用 Chrome 扩展采集标签页声音，offscreen Web Audio 实时合成伴唱
        ├─ server/platform/qq-web-cdp.js ── CDP 传输层、页面内受控点击门控
        ├─ server/platform/qq-web-visible.js ── 可选的旧版可见窗口宿主包装
        ├─ server/playlist.js / short-link.js / sanitize.js ── 公开歌单、完整曲目校验与短链解析
        ├─ server/update-check.js ── 电脑端检查 GitHub Releases
        └─ pc-driver/mc.exe（仅 Windows）── 系统默认输出音频探针
```

- **入口**：Windows `start.cmd` / macOS `start.sh` / `start.command` 运行 `server/chrome-service.js`；`start-chrome-login.cmd` / `start-chrome-login.command` 运行 `server/chrome-login.js`，以同一专用配置打开普通可见窗口完成首次或重新登录。`public/` 为两站共用的手机页面；安卓 App 只是加载电脑端网页的 WebView 原生壳。
- **Chrome 启动与配置**：`openChromePlayer(source, options)` 只启动本项目专用配置的 Chrome，校验配置目录未被指向其他位置；首次启动/重新登录使用普通可见窗口，已有专用配置的正常启动和“重开窗口”使用后台打开路径（macOS 实测该路径仍可能切换前台并发生遮挡，详见 `docs/MACOS.md`）。打开 QQ 专用窗口时会短暂观察并压住官网因站点交互记忆自动续播的旧曲，避免手机点播前出声。
- **文件与打包**：`packaging/windows-files.json` 是 Windows 包清单（不含本次开发文档、测试、安卓工程或运行产物），包含 `server/karaoke.js` 与 `extension/ktv/` 扩展文件；发版规则见 `docs/RELEASE.md`。

## 3. 状态读取与网页播控

- **状态**：`GET /api/state` 并行读取两站状态并做短缓存；每站状态包含 `ok/known/playing/loginRequired/firstPlayRequired/position/duration/volume/playMode/...`。网页播放器状态以官网页面 DOM、媒体元素或官网自身状态为准，不读取或复制登录凭据。
- **播控入口**：`/api/play`（搜索/歌单/单曲）、`/api/act`（`toggle`、`play`、`pause`、`next`、`prev`、`mode` 等）、`/api/queue`（查看、点播、加下一首、调序）、`/api/seek`、`/api/volume`。媒体类操作经 `runMediaOp` 串行执行，避免并发点击和状态互相覆盖。
- **网易云网页适配**（`server/platform/netease-web.js`）：
  - 在专用页面的播放器页面内读取状态、播放/暂停、进度、音量、队列与喜欢状态。
  - 官网歌单页按分页只加载部分曲目（登录后约 20 首/页），`/api/v6/playlist/detail` 也只为当前页返回 `tracks`；歌单详情与整队替换按 `trackIds` 通过官方 `/api/v3/song/detail` 补齐全部曲目和权限字段。整队替换调用页面内官方播放器队列接口 `top.player.addTo(tracks, true, false)` 并用队列读回核对完整顺序，再从官网队列行点播目标曲（未激活时仍走目标曲详情页官方播放按钮的单次受控点击），不依赖官方“播放”按钮的当前分页范围。
  - 歌词跳转通过曲目详情页的官方播放按钮/进度条和真实进度读回核实；试听片段只读进度，不能跳转。
  - 进度跳转和音量操作按页面控件实测校准，若读回未改变则返回 `seek-not-verified` / `volume-not-verified`，不假成功。
- **QQ 网页适配**（`server/platform/qq-web.js`、`qq-web-cdp.js`、`qq-web-queue.js`）：
  - QQ 现代播放器使用 QMA Web Audio，页面通过 `preserveDocument: true` 保持同一文档；队列切换优先使用官网自身同源 `playSongData` 存储同步（`isPlay: true` 与官网播放队列行为一致），再等待曲目身份/进度读回。
  - 添加下一首会按当前账号权限刷新队列字段，对已在队列中的歌曲去重并移动到当前曲之后；调序只更新队列顺序与必要的当前索引，不切换正在播放的曲目。
  - 音量通过官网页面自身的音量控件/事件调整并读回实际值；收音/播放被隐藏页面拦截不会让调节过程意外起播。
- **歌词**：`GET /api/lyrics?platform=...&id=...` 只对当前曲目请求两站公开歌词接口；支持时间标记歌词滚动与点词跳转，试听片段只读；请求结果前再次检查当前曲目未变化。
- **原唱/伴唱切换**：`POST /api/karaoke`（`{ platform, on }`）按来源保存开关状态；`/api/state.karaoke` 返回 `{ supported, ne:{ on, error }, qq:{ on, error } }`，`/api/caps.karaoke` 声明可用。实现只在两个专用 Chrome 会话中经 CDP `Extensions.loadUnpacked` 加载随包扩展 `extension/ktv/`，由服务端 `Extensions.triggerAction` 授予当前标签页权限，扩展 service worker 调 `tabCapture.getMediaStreamId`，offscreen 页面采集标签页声音并用 Web Audio 按 a2 参数合成伴唱：`HP(L-R, 80Hz) + 1.0×LP((L+R)/2, 80Hz)`，Biquad 滤波器 Q=0.7071，补偿增益 1.203，双声道输出同一单声道信号。开启采集后若对应音源正在播放，平台层通过官网暂停/续播控件短暂重启当前声音，使 Chrome 把已有播放送入采集流（否则 Chrome 在已出声时新开 tabCapture 会得到静音流）；页面重载由 CDP `Page.frameNavigated` 触发自动重新释放旧流并取新流，随后按需重启声音。失败会撤掉采集、恢复官网原声并返回真实原因，不假成功；窗口关闭/重开时状态归零。伴唱功能不向播放页注入脚本、不读取账号或页面信息、不替换音源；`/api/karaoke` 只操作专用 Chrome，普通浏览器/其他平台返回 501。

## 4. 首次播放受控激活（两站统一契约）

手机首次点播时，专用 Chrome 文档可能尚未获得用户激活，官网显示“由于您的浏览器设置，音乐无法自动播放”提示。实现只允许以下受控路径：

- **门控**：生产入口设置 `allowFirstPlayClick: true`（网易云）和 `allowOfficialPromptClick: true`（QQ），并开启 `requireObservedAutoplayBlock: true`；QQ 还需 `officialPromptClick` 上下文贯穿 `/api/play`、`/api/queue` 与适配器。关闭这些开关时不点击，按 `needs-user-gesture` 如实失败。
- **点击方式**：`session.activateOfficialPrompt` 使用 CDP `Runtime.evaluate` 的 `userGesture: true` 在官网页面内点击官方按钮；QQ 只点官网提示中的“开始播放”，网易云只点当前目标歌曲/歌单页面中对应的官方播放按钮。不使用系统鼠标/键盘，不置前窗口，不点会员、登录或其他应用。
- **网易云**：拦截或换曲后只换曲不出声、`playback-not-verified` 等情况由 `recoverFirstPlay` 转入目标曲详情页的受控激活；`clickFirstPlay` 仅在官网提示明确出现且按钮可命中时点击一次。只有确实没有点下去时才允许短暂等待后重试一次；已经点下去后只观察进度，不重复点击。激活后以播放进度推进确认；错曲、受限、登录失效、点击超时或未验证都如实失败。
- **QQ**：官方提示出现时同样只点击一次；“开始播放”点击和验证在适配器中完成。**目标曲不是当前曲**（队列点其他曲、上一首/下一首）时，流程为：
  1. 读取官网队列并确认目标曲存在，备份原 `playSongData`；
  2. 将目标曲放到队列首位并写入官网存储，重载同一个专用播放器的无查询参数页面，等待页面定位到目标曲；
  3. 页面落定后：若 Chrome 已放行并实际开始播放，直接验证进度并恢复原队列，不多点一次；若官网提示出现，用受控页面内点击点一次官方“开始播放”，验证真实进度；
  4. 成功后恢复原歌单顺序与目标曲当前索引并再次确认继续播放；失败时停止发声，尚未取得用户激活时恢复备份队列/旧状态，再返回真实原因。
- **覆盖入口**：`/api/play` 单曲/歌单、`/api/queue` 队列点播、`/api/act` 的播放/暂停/上一首/下一首都会进入同一套首播激活或返回真实错误；播放坞按钮不绕过。
- **边界**：Chrome 的自动播放策略、官网提示是否出现、账号会员/版权/试听限制由浏览器和官网决定；提示不出现时不伪造点击，页面被遮挡或键盘焦点不在前台不影响页面内受控点击，但需要真实设备验收的场景仍按未验证项记录。

## 5. 歌单、队列与音源切换

- **公开入口**：`/api/search` 返回两站公开歌曲与歌单；`/api/share`、`server/short-link.js` 只接受官方公开分享链接并解析成平台和数字编号；`/api/playlist` 拉取公开歌单完整曲目，要求数量与官方接口一致，隐私/隐藏/缺项拒绝且只调用公开入口。`/api/mine` 读取登录后的账号歌单（QQ 走网页账号歌单；网易云每次按当前登录用户分页请求官网 `/api/user/playlist`，不依赖可能过期的侧栏 DOM，区分创建与收藏歌单）。手机页个人歌单缓存只用于即时显示：每次进入“我的歌单”、重新打开、切换页签、回到前台时都在后台重新读取，停留在“我的歌单”时每 5 秒同步一次，新建或收藏歌单后无需重启服务或整页刷新。
- **点歌单任意一首**：详情页每首歌有播放按钮和右侧 `+`；点击任意一首会把整张歌单作为队列替换当前播放队列，并从该首开始（QQ 同曲也替换整队，确保队列与可见歌单一致）。旧的单独“播放整张”按钮已移除。
- **播放队列**：`GET /api/queue` 查看当前官网队列；`POST /api/queue` 支持 `play`、`add-next`、`move`。搜索和歌单详情每首歌的 `+` 插入下一首；播放队列页支持拖动和方向键上/下移动，按当前曲标记和 `▶` 高亮同步。
- **双向切源**：手机点 QQ 前先暂停网易云，点网易云前先暂停 QQ；若目标起播失败，尝试恢复原音源并返回失败。Windows 使用 `pc-driver/mc.exe` 检查默认输出音频会话的真实静音；macOS 仅做两次页面状态读回（`confirmation: 'page-state'`, `systemAudioVerified: false`），不代表系统输出采样。`chrome-service` 后台监看还会在可见 QQ 窗口自然恢复播放时消除两站同时出声。
- **窗口重开**：`/api/reopen` 只重开对应站的专用窗口；关闭单个窗口不会关闭服务，服务退出时只关闭本项目启动的 Chrome 会话并保留配置。

## 6. 安全、隐私与平台差异

- `/api/*` 除配对入口外都需要 `x-token`、查询参数 `token` 或页面会话令牌；配对码换取随机令牌，错误尝试有频率限制；监听地址默认只绑定一个局域网 IPv4，可用 `server-config.json` 或 `BIND_HOST` 指定。
- 静态文件只提供 `public/` 中固定入口并带 `Cache-Control: no-cache`；服务不代理任意 URL，不把用户输入当请求地址；公开歌单和短链解析有白名单/格式校验。
- 不读取/上传 Cookie、登录会话、二维码或密码；不把 `.pair-code`、`.tokens.json`、专用配置目录或测试日志写入仓库或 Windows 包。
- Windows/macOS 差异：
  - 浏览器启动、专用配置路径和命令入口按 `server/chrome-players.js` / `server/platform/*` 区分；
  - Windows 有系统默认输出音频探针，macOS 只有页面状态静音确认；
  - macOS 真机已验证历史版本的基础播放、队列、进度、模式、音量和双向切源，但后台打开路径的焦点/遮挡和最新首播受控点击仍需按 `docs/MACOS.md` 复验。

## 7. 更新检查与发版

- 电脑端启动后后台检查 GitHub Releases 最新标签，与 `package.json` 版本比较；`GET /api/update` 给手机页返回缓存结果，发现新版本时网页顶部提示，不中断播放。
- 安卓 App 在启动/回到前台/网络恢复时检查最近 Releases 中的带 APK 版本，只有 APK 版本高于已安装 `versionName` 才提示；纯前端/电脑端发布不触发 App 更新提示。APK 更新需用户确认并完成系统安装确认。
- 版本号、热更新边界、签名 APK 与 Release 资源命名以 `docs/RELEASE.md` 为准；只提交代码到 `main` 不等于发布，正式发版才提升版本、打 tag 并上传资源。

## 8. 验证与未验证边界

- 当前自动化测试覆盖：适配器与 CDP 传输、Chrome 服务、两站播控/首播激活/失败降级、队列添加/去重/调序、歌单整队替换、公开分享链接与完整曲目、歌词、音量控件与读回、更新检查、打包清单。
- 已有 Windows 隔离真实 Chrome 实测记录（复制专用配置，不触碰在使用窗口）：两站队列点歌、歌单整单/按索引点歌、播放/暂停、上一首/下一首、受控首播成功与失败路径、队列顺序/索引恢复；QQ 在清除站点交互记忆时可复现官网提示并被单次点击激活。
- 明确未验证/受条件限制：真实 Mac 上最新首播受控点击与 QQ 队列/重开焦点表现需真机复验；真实安卓手机（仅有模拟器记录）和真实扬声器切换无重叠需人工确认；平台会员/版权/试听限制由官网决定，产品不绕过。
