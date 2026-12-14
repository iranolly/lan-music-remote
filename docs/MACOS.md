# macOS 支持说明与验证清单

状态（2026-12-13）：**代码已接入，未在真实 Mac 上验证，不算 macOS 验收通过。**
当前可用的测试机只有本机 Windows；没有可访问的 Mac。
主人已明确无法提供 Mac 测试机，本项目不再请求提供；macOS 保持未验证。
本文件把已查到的公开入口、已实现的部分、未验证项和真机步骤分开写，避免把 Windows
模拟测试或试用路径当成 Mac 实测。

## 1. 公开资料结论

### 网易云音乐 Mac

- Bundle ID：`com.netease.163music`；官方 App 为 `NeteaseMusic.app`（Homebrew cask
  `neteasemusic` 的卸载项和公开 Info.plist 都使用这个 ID）。
- 官方客户端注册了 `orpheus` URL Scheme；公开的 2.3.8 Info.plist 中
  `CFBundleURLTypes` 明确有 `orpheus`。当前 3.x 是否仍注册，需要在 Mac 上读取
  `Info.plist` 确认；本程序不会假设，检测不到就不启用。
- 公开的 `ncm-cli` 实现（`Davied-H/ncm-cli`）的 `internal/desktop/orpheus.go` 给出了 macOS
  桌面端的调用方式：`orpheus://` + base64(JSON)，payload 为
  `{"type":"song","id":...,"cmd":"play"}`，用 `open <url>` 调用。它不是移动端常见的
  `orpheus://song/<id>` 路径形式。
- 本机 Windows 3.1.45 的客户端前端 `orpheus.ntpk` 中，`onWebMessage` 的 `play` 分支同时支持
  `song`、`album`、`playlist`、`audio`，其中 `playlist` 会走 `doAction playAll`。因此本程序
  对网易云 macOS 使用 `{"type":"playlist","id":...,"cmd":"play"}`，这是有客户端实现依据的
  协议，不是自建队列。**但 Mac 上是否同样接受、是否出声，未实测。**
- 同前端还支持 `pause`、`resume`、`next`、`previous`、`volume`、`mode`、`seek`、
  `playingList`。本程序没有启用这些：没有公开的播放状态读取接口，无法可靠实现“播放/暂停”
  切换；只做整单播放和歌单打开。
- 网易云 3.x 是 CEF/Chromium 套壳，公开资料明确说 **不支持 AppleScript**；社区控制工具
  走辅助功能 `AXPress` 点动态菜单（本项目禁止点击/注入键鼠，不用）。
- 新版 macOS（公开资料指 15.4 起）对第三方读取 MediaRemote/“正在播放”做了限制；
  社区 `media-control`/`nowplaying-cli` 走的是非公开接口，不作为官方入口。
- 官方开放平台 API Key 用于 Web API（搜索、歌单等），不是桌面客户端控制授权；
  本程序不要求用户提供 API Key，也不读取登录态。

### QQ 音乐 Mac

- Bundle ID：`com.tencent.QQMusicMac`（Homebrew cask `qqmusic` 的卸载项和公开应用资料）。
- 公开资料明确：QQ 音乐 Mac **没有 AppleScript 字典**；Raycast/Alfred 等社区控制工具
  都是用 System Events 辅助功能点菜单（本项目禁止点击，不用）。
- 公开 URL Scheme 集合列出 `qqmusic://qq.com/ui/gedan?p={"id":"..."}`（打开歌单）、
  `playSonglist`、`resumeSong` 等。它们来自公开收集，不是腾讯官方文档；**Mac 客户端是否
  注册 `qqmusic` 必须读取本机 `Info.plist` 确认**。检测不到就禁用。
- 本程序只使用“打开歌单”，不声称自动播放；QQ 的 `playSonglist` 需要 `songmid`，当前公开
  歌单接口返回的是歌单 ID 和歌曲信息，不强行拼接未验证的参数。
- 官方 QPlay OpenAPI 面向合作方（App ID/私钥/设备授权），不是个人可自助的桌面控制入口；
  本程序没有申请、没有使用。

## 1.1 公开依据

- QQ Mac 包名/版本：Homebrew cask `qqmusic`（`com.tencent.QQMusicMac`、`QQMusic.app`）。
- QQ Mac 无 AppleScript：`Durden-T/feishutune` PR #1 明确“QQ Music exposes no AppleScript
  dictionary”，社区改用 MediaRemote 桥；本项目不用非公开桥。
- 网易云 Mac 包名：Homebrew cask `neteasemusic`（`NeteaseMusic.app`、`com.netease.163music`）。
- 网易云 Mac `orpheus` Scheme：公开的 2.3.8 `Info.plist`；3.x 需在 Mac 上现场读取确认。
- 网易云 macOS `orpheus://base64`：`Davied-H/ncm-cli` 的
  `internal/desktop/orpheus.go`；该实现只演示 `song/play`，本程序按客户端前端确认的
  `playlist/play` 分支扩展，未在 Mac 验证。
- 网易云 3.x 无 AppleScript、动态菜单需 AXPress：`eruimisshy/CloudMusicFocus` README；
  本项目不采用 AXPress。
- QQ 公开 URL Scheme：`tofrankie/url-scheme-collection`；不是腾讯官方文档，所以运行时必须
  以 `Info.plist` 为准。
- 本机 Windows 3.1.45 的 `orpheus.ntpk` 前端（`onWebMessage`）确认了
  `play/pause/resume/next/previous/mode/seek/playingList` 与 `playlist/play` 分支，以及
  `IPC_TYPE.webmessage → app/activeWindow {from:"webmsg"} → showWindow`。

## 2. 已实现的行为

`server/platform/darwin.js`：

- 用 `/bin/ps -axo pid=,comm=` 只读检测 `QQMusic.app` / `NeteaseMusic.app` 是否运行。
- 从运行路径或 `/Applications`、`~/Applications` 读取 `Contents/Info.plist`，
  用 `/usr/bin/plutil -convert json` 读取 `CFBundleIdentifier` 和 `CFBundleURLTypes`。
- 只有确认对应 Scheme 注册时才允许：
  - 网易云：`orpheus://base64({"type":"playlist","id":<id>,"cmd":"play"})`
  - QQ：`qqmusic://qq.com/ui/gedan?p=<encoded {"id":"<id>"}>`
- 统一用 `/usr/bin/open -g -b <bundle-id> <url>`：
  `-g` 表示不把应用激活到前台，`-b` 按 bundle id 定位，避免同名应用。
- 不点击、不注入键鼠、不调用 `osascript`/System Events、不读 cookie/会话/账号密码。
- 不猜歌曲名和播放状态：macOS 只返回“客户端在运行/未运行”，`known:false`，界面显示 `—`，
  播放/暂停/上一首/下一首按钮禁用。
- 没有注册 Scheme、没有安装客户端、ID 非法时，`/api/play` 明确失败，不会打开别的东西。

界面：歌单详情的整单按钮根据 `/api/caps` 决定：
- 网易云且检测到 `orpheus`：显示 ▶，说明文字只在 aria-label，“把整张歌单交给电脑”；
  点击后提示“已发送到电脑”，不谎报播放中。
- QQ 且检测到 `qqmusic`：显示 ↗，“在电脑上打开歌单”，提示“已在电脑打开”。
- 没有能力时保持原来的禁用按钮和“客户端不支持”短提示。

## 3. 当前验证边界

- **Windows 实测**：平台适配重构后，QQ SMTC 播放/暂停读回正常；网易云无会话时只读回退正常；
  `/api/caps`、`/api/play` 的 Windows 拒绝路径正常；配对/令牌不变。
- **macOS 单元测试**：用假的 `ps`/`plutil`/`open` 运行器验证了 Info.plist Scheme 解析、
  base64 payload、`-g`/`-b` 参数、非法 ID、无 Scheme 拒绝、状态不猜测；
  `node --test tests/darwin.test.js` 全过。
- **macOS 真机**：没有。以下事项都未验证：Mac 客户端是否仍注册 Scheme、
  `open -g` 是否真的不激活、网易云 playlist/play 是否出声、QQ 歌单是否打开、
  macOS 版本差异。不能把上面的单元测试称为 macOS 实测。

## 4. 有 Mac 时的验收清单

这一节只是条件清单：只有已经获准、明确允许本项目使用的 Mac 才执行；没有时**不向主人索要**，也不把本清单、单元测试或模拟测试当成验收通过。

前提：一台有权限使用的 Mac；安装 Node.js 18+；安装官方 QQ 音乐 Mac 和/或网易云音乐 Mac；
手机与 Mac 同一局域网。不要在这台 Mac 上安装本项目的 Windows 驱动。

1. 启动：
   ```bash
   cd <项目目录>
   ./start.sh
   ```
   也可以在访达双击 `start.command`。记录输出的局域网地址和配对码；手机打开该地址配对。
2. 健康检查：
   ```bash
   curl -s http://127.0.0.1:8787/api/health
   ```
   期望 `"os":"darwin"`、`"platform":"macOS"`。
3. 能力探测（需要配对令牌）：
   ```bash
   curl -s -H "x-token: <token>" http://127.0.0.1:8787/api/caps
   ```
   记录 `macos.qqApp`/`macos.neApp`、`qq.schemes`、`ne.schemes`。
   如果 `schemes` 里没有 `qqmusic`/`orpheus`，整单按钮必须保持禁用；不要手工改 caps。
4. 状态：
   ```bash
   curl -s -H "x-token: <token>" http://127.0.0.1:8787/api/state
   ```
   期望运行中的客户端 `ok:true, running:true, known:false`，歌曲名为空；界面显示 `—`，
   播放控制按钮禁用。不得出现“已暂停/播放中”的猜测。
5. 焦点验证（只读）：
   ```bash
   osascript -e 'tell application "System Events" to get name of first application process whose frontmost is true'
   ```
   在点整单按钮前后各执行一次，前台应用应不变。若 `open -g` 仍把客户端激活到前台，
   记录失败并停用该入口，不要加窗口压制/抢焦点代码。
6. 网易云整单：
   - 在手机歌单详情点 ▶；服务端应发 `orpheus://base64(...)`。
   - 观察官方客户端是否开始播放；如果只打开页面/没反应，记为失败，并把
     `ne.playlistPlay` 改为 false（不能用“已发送”冒充成功）。
   - 不得用系统“音乐”、浏览器或自建队列代替。
7. QQ 歌单：
   - 点 ↗；官方 QQ 音乐应打开该歌单；是否自动播放由客户端决定，不要求。
   - 若 Scheme 未注册或客户端不响应，记为失败并禁用。
8. 未安装/未运行：
   - 退出客户端后，`/api/state` 应为未运行；整单按钮按 caps 禁用。
   - 只安装一款时，另一款不能误报为可用。
9. 版本记录：
   - 记录 macOS 版本、QQ 音乐/网易云版本、`/api/caps` 的 schemes、前台验证结果。
   - 在 macOS 15.4+ 上额外确认“正在播放”读取限制是否影响任何未来功能；当前不依赖它。
10. 安全：
    - 确认没有读取 `~/Library/Containers/.../Cookies`、`Local Storage`、登录态文件。
    - 确认没有 `osascript`、`AXPress`、`cliclick`、`key code` 等点击/按键路径。
    - 配对码不出现在日志/截图；交付前删除 `.pair-code`、`.tokens.json`。

## 5. 已知缺口

- macOS 没有公开的播放状态读取接口：不能显示歌名/歌手/进度，不能可靠切换播放/暂停。
- 网易云 playlist/play 只在客户端前端实现中有依据，Mac 真机未验证；失败时必须降级为禁用。
- QQ 只有歌单打开，没有已验证的“整单播放”或“播放/暂停/切歌”公开入口。
- 账号歌单（创建/收藏）在 macOS 同样没有公开读取入口；不读会话，不冒充。
- 没有 Mac 测试机；没有把其他系统当成 Mac 部署。
