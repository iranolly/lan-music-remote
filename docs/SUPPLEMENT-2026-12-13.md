# 补充验证轮（2026-12-13 15:45–16:20）

> 历史记录。当前双 Chrome 版的使用说明见 [README](../README.md)。

本轮只查两家官方公开的 Windows 控制方式、官方授权、公开客户端唤起方式，核对版本差异。

> 后续更新（16:30）：主人确认 QQ 桌面客户端已登录并授权账号歌单测试。在已登录条件下仍没有
> 找到不读会话的公开读取入口，账号歌单仍未验证；补测见 `docs/TESTLOG.md` 第 8.3 节。
> macOS 代码与验收清单见 `docs/MACOS.md`，没有真实 Mac，未验收通过。
> 17:05 补测：官方公开歌单搜索未登录可按标题搜到部分公开歌单；公开链接能开单张详情；
> 但公开不等于一定被搜到，也不等于账号全量同步；见 `docs/TESTLOG.md` 第 9 节。
> 17:15 已把 QQ 公开歌单搜索接入产品，并保留分类页补充/去重；回归见第 10 节。
不点击、不注入键鼠、不抢焦点、不读凭据、不绕过平台限制。阶段包保留，本文件是补充说明；
有改动的结论在 README/DESIGN/TESTLOG 顶部标注“补充轮修订”。

## 1. 先列未尝试且有依据的方案

| 方案 | 依据 | 本轮处理 |
| --- | --- | --- |
| 网易云官方 SMTC 开关 | 客户端设置“系统 → 开启 SMTC”；本机配置 `preload#SMTCEnable=true` | 已查配置、会话、DLL 与日志；本机暂停时无会话，播放时无法在不注入键鼠的前提下启动，未验证 |
| 网易云 `orpheus://<base64(JSON)>` 深链 | 客户端注册 `cloudmusic.exe --webcmd="%1"`；公开实现称 JSON 为 `{cmd,value}` | 公开资料称任何 orpheus 消息都会 `showWindow`，违反“不抢焦点”，未发送；路径式 `orpheus://song/...` 旧测试已失败 |
| QQ 官方 QPlay OpenAPI | QQ 音乐开发者平台有 QPlay Auth/OpenAPI，面向合作方 | 需要 App ID/私钥/设备授权，非公开自助；未申请、未使用 |
| QQ 官方客户端唤起/协议 | 公开资料只有移动端 `qqmusic://`；桌面端注册表 | 已查注册表：无 `qqmusic` 协议；`QQMusic.exe <scheme>` 旧测试无视；`/play` 仅本地文件关联 |
| QQ 账号歌单 | 需要登录后的账号数据 | 当时未登录；16:30 已登录补测仍无公开读取入口（TESTLOG 8.3），未验证，不写成已证实不支持 |
| 网易云账号歌单 | 需要登录会话或官方单独授权 | 不读会话；未找到公开自助授权；未验证 |
| 原生播放队列 | 需要客户端队列 API | 两家都无公开队列接口；未实现，不自建队列 |

## 2. 实测与证据

### 2.1 网易云 SMTC

- 配置：`%LOCALAPPDATA%\NetEase\CloudMusic\webdata\file\configCenter` 中
  `"preload#SMTCEnable":true`，说明客户端设置为开启。
- 当前会话：`smtc.ps1 status '*cloudmusic*'` 返回
  `{"ok":false,"error":"no matching SMTC session",...}`；系统会话列表只有 `Tencent.QQMusic` 和 `MSEdge`。
- 客户端 DLL：`<安装目录>\NetEase\CloudMusic\cloudmusic.dll` 内含
  `[SMTCWrapper] Failed to set play status`、`[SMTCWrapper] Failed to create SMTCInterface`、
  `[SMTCWrapper] Failed to enable SMTC ret=` 等字符串；同目录 `winrt_utils.dll` 存在。
- 结论：**当前版本在暂停时没有注册会话**；由于不能用键鼠/点击启动播放，无法验证“播放时是否出现会话”。
  这是受操作条件限制未验证，不是“已证明永不支持”。已在产品中加入条件支持：只有真实检测到
  `cloudmusic` 会话时才启用网易云的播放/暂停/上一首/下一首，否则保持禁用。

### 2.2 网易云官方深链

- 注册表：`HKCR\orpheus\shell\open\command` =
  `"<安装目录>\NetEase\CloudMusic\cloudmusic.exe" --webcmd="%1"`。
- 公开实现（jx70/dsh-cloudmusic-player）说明：客户端入口是 `orpheus://<base64(JSON)>`，JSON 为
  `{cmd,value}`；并明确“客户端收到任何 orpheus 消息都会 showWindow”。
- 结论：协议确实存在，但会显示/抢前台客户端窗口，按主人“不抢焦点”要求不使用；不把它算作可用方案。
  之前试过的路径式 `orpheus://song/...`、`orpheus://playlist/...` 不响应（阶段包 TESTLOG 已记录），
  与本轮发现的 base64 形式不是同一条件。
- 进一步核对本机 3.1.45 的 `orpheus.ntpk` 前端：`onWebMessage` 支持 `pause/resume/next/previous/mode/seek/
  playingList`，`play` 支持 `song/album/playlist/audio`；`IPC_TYPE.webmessage` 会触发
  `app/activeWindow {from:"webmsg"}` → `showWindow`。这解释了为什么协议能播但 Windows 不能用：
  要压住弹出的窗口就必须操作窗口/焦点，违反禁令。macOS 改用 `open -g`（不激活）尝试
  playlist/play，未实测。

### 2.3 QQ 音乐

- 注册表：`HKCR\qqmusic` 不存在；`HKCU\Software\Classes` 下 QQ 音乐只注册了
  `QQMusic.mflac` 等本地文件类型，命令为 `"...\QQMusic.exe" /play "%1"`。
- 阶段包已实测：把 `qqmusic://qq.com/media/playSonglist?p=...` 作为 `QQMusic.exe` 参数传入，
  标题不变、未播放；把公开歌单 URL 作为参数传入也不打开。
- 结论：没有找到 QQ Windows 的公开在线歌单唤起方式；`/play` 是本地文件关联，不适用于在线歌单。
- 官方 QPlay OpenAPI：开发者平台提供 App 互联、QPlay Auth、OpenAPI，但需要合作方 App ID/私钥/
  设备授权，非公开自助；本机没有申请，不应假装可用。

### 2.4 账号歌单与队列

- QQ 客户端当前显示“点击登录”；本轮没有登录、没有读会话。QQ 账号歌单是**未验证**，不是已证实不支持。
- 网易云客户端已登录，但读取账号歌单需要登录会话或操作客户端；前者属于读取会话数据，后者需要点击，
  均被禁令排除。官方也没有找到面向本地遥控器的公开自助授权。
- 原生播放队列：SMTC 不暴露队列，两家也没有公开的队列读写接口；没有实现，也没有用自建列表冒充。

## 3. 修订后的能力矩阵

| 能力 | QQ 音乐 22.81 | 网易云 3.1.45 |
| --- | --- | --- |
| 当前歌曲/状态 | 是（SMTC） | 是（窗口标题+音频；有 SMTC 时优先） |
| 播放/暂停/上一首/下一首 | 是（SMTC） | 条件支持：仅在真实检测到 `cloudmusic` SMTC 会话时；本机未验证 |
| 已播/总时长 | 是（SMTC，只读） | 条件支持（有会话且客户端提供时间线时） |
| 拖动进度 | 否（接口返回成功但位置不变） | 否 |
| 播放模式 | 否 | 否 |
| 公开歌单搜索/详情 | 是（官方公开页/接口） | 是（官方公开接口） |
| 整张歌单播放 | 否 | 否 |
| 我的歌单 | 未验证（已登录后仍无公开 API） | 未验证（需会话/官方授权） |
| 原生播放队列 | 否 | 否 |

## 4. 本轮代码改动

- `server/index.js`：抽出通用 SMTC 状态/动作；网易云在真实存在 `*cloudmusic*` 会话时使用 SMTC，
  否则回退到只读状态；`/api/caps` 标为 `conditional`；账号歌单说明改为“未验证（登录/授权条件）”。
- `public/app.js`：网易云控制按钮从“永远禁用”改为“有 SMTC 会话才启用”；进度条按是否有真实时长显示。
- `pc-driver/smtc.ps1`：无会话错误改为通用短句。
- 没有改 APK 壳；安卓安装包仍是已签名的 `android/LanMusicRemote.apk`，它加载电脑上的同一套网页，
  因此服务端/网页改动会立即生效，不需要重打包。

## 5. 实测（本轮）

- QQ：`toggle` → `Playing`，再 `toggle` → `Paused`；位置 103.4 → 106.8，读回正常。
- 网易云：无会话时 `ne.transport=false`，`/api/act ne toggle` 返回
  `{"ok":false,"error":"no matching SMTC session"}`；界面按钮禁用，回退状态正常。
- 配对令牌、401、错误限速仍正常（阶段包已测；本轮未改认证逻辑）。
- 状态查询在本机无网易云会话时约 1.0 秒（多一次 SMTC 无会话查询），3 秒缓存仍生效，未出现 27 秒排队。
- 条件启用路径（网易云真的注册 SMTC 时）**没有实测**，因为无法在不注入键鼠的情况下启动网易云播放。

## 6. 剩余缺口与用户可走的路

- 网易云控制：如果客户端在播放时真的出现系统媒体会话，遥控器会自动启用播放/暂停/切歌；
  用户只需在电脑上正常播放一次，不需要改遥控器或原要求。本机 3.1.45 暂停时无会话，未能验证。
- QQ 账号歌单：16:30 已登录；登录本身没有带来不读会话的公开入口，仍需要公开 API 或官方授权。公开自助 API 未找到；
  唯一官方路径是 QQ 音乐 QPlay OpenAPI 的合作方接入（App ID/私钥/设备授权），不是本机可自助完成的。
- 网易云账号歌单、整单播放、播放模式、原生队列：仍没有找到公开、无点击、不读会话的合规入口；
  需要平台后续开放或官方合作授权。
- 真机：本机没有实物手机，只有模拟器记录；未变。
- 网易云窗口隐藏到托盘时，回退状态来自最后的窗口标题，可能滞后；这是只读回退的限制。

## 7. 结论分类

- **没找到公开方式**：QQ 在线歌单的 Windows 唤起/播放；两家账号歌单的公开自助 API；两家原生队列 API。
- **当前版本试过失败**：QQ `qqmusic://` 参数、QQ 公开歌单 URL 参数、QQ 拖动进度、QQ 播放模式、
  QQ 客户端内搜索（平台验证）；网易云路径式 `orpheus://song|playlist` 深链、网易云暂停时 SMTC 会话、
  系统媒体键（会误控其它播放器，已移除）。
- **受登录/设备/操作条件限制未验证**：QQ 账号歌单（16:30 已登录，但无公开读取入口）；网易云账号歌单（需会话/授权）；
  网易云播放时的 SMTC 会话（不能替用户点播放）；真实安卓手机。
