# 实测记录

> 补充轮修订（2026-12-13 16:20）：网易云控制与账号歌单的结论有更新；
> 跨系统轮（2026-12-13 16:10 起）新增 macOS 代码与单元测试，但没有 Mac 真机。
> 详见 `docs/SUPPLEMENT-2026-12-13.md`、`docs/MACOS.md`。本文件保留阶段包原始记录。
> 最新补充（2026-12-22）：双 Chrome 版 1.4.x 首播/队列修复与验证见第 14 节；当前能力与架构见 README、docs/DESIGN.md。
>
> 公开快照说明：本仓库不含安装包、APK、签名密钥或测试附件；文中 `release/` 是当时的
> 本机交付目录，未随源码公开。本机局域网地址、主机名和与项目无关的后台进程记录已替换或删除。

时间：2026-12-13 14:40–15:30（本机 Windows 11 26100，双屏 5120×1440 @125%）。
环境：QQ 音乐 22.81（`QQMusic.exe`，带 `--force-renderer-accessibility`）；网易云 3.1.45.205680；
安卓模拟器 Pixel 5 / Android 14 / WHPX；Edge 无头模式做网页检查。

## 0. 点击策略变更（本次）

- 14:40–14:55 的排查中，为了确认 QQ 的按钮是否可操作，手工执行过：主窗口播放/模式按钮坐标点击、
  模式弹窗坐标点击/拖动、搜索框粘贴+回车。这些是调查动作，不是产品功能。
- 15:00 起按主人要求硬性停止：`pc-driver/mc.exe` 重写为只读（只剩 `info`、`audio`、`windows`），
  删除 `Driver.head.cs`、`Driver.uia.cs` 和 `tools/probe/` 等带点击/Invoke 的旧工具；
  产品代码里没有任何鼠标点击、普通键盘注入、UIA 按钮调用或抢焦点路径。
- 没有发现需要按 PID 停掉的“点击型”常驻进程；旧的两个 `node server/index.js`（14:17 启动）
  已核对命令行后按 PID 停掉，换成只读版本。

## 1. QQ 音乐（SMTC，无点击）

- 状态：`title=天下有情人 artist=半吨兄弟/文星淇 status=Paused position=11.3 duration=197.6 seekable=true`。
- 播放/暂停：`POST /api/act {platform:"qq",action:"toggle"}` → `status=Playing`；再 toggle → `Paused`。
- 下一首：`next` → `做只自由的鸟 / 黑子 / Playing`；上一首 → `天下有情人 / 半吨兄弟/文星淇 / Playing`；
  测试后已暂停，留在“天下有情人”。
- 拖动进度：`seek 90` 返回 `actionOk=true`，2 秒后读回 `position=17.5`（请求前 14.2），随后自然增长到
  103.4；说明 QQ 不执行 SMTC 跳转。界面只显示时间、滑块禁用，不假报成功。
- 客户端内搜索：输入“爵士”后出现结果页，但提示“搜索次数过多，需进行用户验证后，方可继续搜索”；
  未做绕过，未登录。
- 模式弹窗：点“列表循环”出现独立窗口“播放模式选择”，可读出随机/顺序/单曲/列表循环四项；
  UIA Invoke、坐标点击、PostMessage、拖动均无效；未找到无点击切换方式。

## 2. 网易云（只读状态 + 公开歌单）

- 主窗口 UIA：`count=6`，只有 `Chrome Legacy Window`；旧版可读的搜索框/歌单控件不存在。
- `orpheus://playlist/8303896102`、`orpheus://playlist/8303896102?autoplay=1`、
  `--webcmd=orpheus://song/2004404212?autoplay=1` 均未切页、未播放。
- 系统 SMTC 会话列表只有 `Tencent.QQMusic` 和 `MSEdge`，没有 `cloudmusic`；因此不提供播放控制。
- 状态读取：窗口标题 `过分规范 - 小田音乐社`，音频电平 0（已暂停）。
- 测试期间发送过一次系统媒体键（15:03），可能命中 Edge/网易云；此后已从产品和驱动中移除媒体键，
  不再发送。未再操作其它窗口。

## 3. 公开歌单（官方公开接口，未登录）

- QQ 搜索 `jazz`：官方歌单分类公开页前 180 个里筛到 1 条
  `Jazz&Blues · 酒馆微醺般情调`（id 7787859000）。
- QQ 歌单详情：438 首，首曲 `Autumn In New York / Ella Fitzgerald & Louis Armstrong`。
- 网易云搜索 `jazz`：20 条；`Jazz 爵士乐 百听不厌` 103 首；`轻爵士丨街角咖啡店的舒适氛围 慵懒BGM`
  80 首，首曲 `All My Tomorrows`。

## 4. 服务与网页

- 最终服务绑定本机局域网地址的 8787 端口，只开这一个局域网地址；`/api/health` 无令牌返回 401。
- `/api/state` 连续 3 次（间隔 2.2 秒）：0.74s / 0.80s / 0.82s；有 3 秒缓存 + 并发合并，
  未再出现 27 秒的重复排队。
- `/api/caps` 返回逐项能力矩阵（transport/timeline/seek/queue/accountPlaylists/playlistPlay/mode）。
- Edge 无头（500×900）用配对令牌打开 `?token=…&p=qq` 和 `?p=ne`：主界面无说明性长文字，
  QQ 显示 `1:43 / 3:17`、滑块禁用；网易云显示 `--:--`、控制按钮禁用；
  配对页只有“配对码 / 6 位数字 / 连接”。
- 网页搜索、歌单详情在 Edge/安卓 WebView 均正常；详情页无解释段落，播放整单按钮为禁用图标。

## 5. 安卓 APK

- 产物：`android/LanMusicRemote.apk`，包名 `com.lanmusic.remote`，minSdk 24，targetSdk 34，已签名。
- 模拟器安装（实际构建的 APK，不是网页截图）：配对页 → 输入配对码 → 主界面。
- 模拟器（`10.0.2.2:8787`，宿主机回环测试服务；最终局域网服务同时绑定本机局域网地址）：
  - QQ 页：`天下有情人 / 半吨兄弟/文星淇 / 已暂停`，`1:43 / 3:17`，控制按钮可用。
  - 跨设备控制：在 App 点播放 → PC 读回 `Playing`；再点 → `Paused`；
    下一首 → `做只自由的鸟 / 黑子 / Playing`；上一首 → 回到 `天下有情人`；最后已暂停。
  - 搜索 `jazz`：QQ 结果 `Jazz&Blues · 酒馆微醺般情调`，打开显示 438 首；
    网易云结果 `Jazz 爵士乐 百听不厌`，打开显示 103 首。
  - 点“我的歌单”/“当前播放列表”：出现 2 秒短提示“账号歌单不可用”/“播放队列不可用”，
    页面无解释段落。
- 真机未连接；以上是模拟器结果，不等同真机。

## 6. 配对与安全

- 错误配对码连续 10 次返回 401，第 11 次返回 429（同一来源 10 分钟窗口）。
- 配对码本身不能当 API 令牌：`x-token: <配对码>` 返回 401；用 `/api/pair` 换来的 32 位随机令牌返回 200。
- 带随机令牌的网页 URL 可正常打开并读回 `天下有情人 / 已暂停`。

## 7. 补充轮（2026-12-13 15:45–16:20）

- 网易云配置 `preload#SMTCEnable=true`，但 `smtc.ps1 status '*cloudmusic*'` 返回无会话；
  DLL 内有 `[SMTCWrapper] Failed...` 字符串。暂停时无会话，播放时是否出现会话因不能注入键鼠而未验证。
- 网易云 `orpheus://<base64({cmd,value})>` 是真实客户端协议，但公开实现说明任何消息都会显示窗口，
  按“不抢焦点”要求不使用。
- QQ 注册表无 `qqmusic` 协议；只有 `QQMusic.mflac` 等本地文件关联（`/play "%1"`），没有在线歌单唤起。
- QQ 官方 QPlay OpenAPI 面向合作方，需要 App ID/私钥/设备授权，不是公开自助入口。
- 产品已加网易云条件 SMTC 支持；本机无会话时按钮禁用，QQ 控制复测 `Playing→Paused` 正常。
- 账号歌单：QQ 未登录，未验证；网易云需会话/授权，未验证。不能写成已证实不支持。
  （16:30 后主人确认 QQ 已登录，补测见第 8 节；仍未找到公开读取入口。）

## 8. 跨系统轮与 macOS（2026-12-13 16:10–16:40）

### 8.1 代码与服务

- 服务拆成 `server/index.js`（配对、公开歌单、HTTP）+ `server/platform/{win32,darwin,unsupported}.js`；
  网页/安卓界面不变，新增 `/api/caps` 的 `os`、`macos` 与 `playlistPlay/playlistOpen`。
- Windows 回归（重构后，127.0.0.1:8789 回环服务）：
  - `/api/health` → `os:win32, platform:Windows`；
  - `/api/state` → QQ `天下有情人/Paused/107.9/197.6`，网易云回退 `过分规范/小田音乐社`，`transport:false`；
    连续 3 次（间隔 3.2 秒）1.18s/1.09s/1.07s，3 秒缓存仍生效；
  - QQ `toggle` → `Playing`，再 toggle → `Paused`；无 SMTC 的网易云 `toggle` 仍返回无会话；
  - `/api/play` Windows 返回 501，不假装整单播放。
- 网页用假的 macOS caps/state 做了本地浏览器检查：`known:false` 时显示 `—`，播放按钮禁用；
  这是界面状态检查，不是 Mac 实测。
- macOS 适配层单元测试：`node --test tests/darwin.test.js`，8/8 通过。覆盖运行检测、Info.plist Scheme、
  `orpheus://base64(playlist/play)`、`qqmusic://...gedan`、`open -g -b`、无 Scheme/非法 ID 拒绝、
  不猜测播放状态。**这是命令级单元测试，不是 Mac 真机测试。**

### 8.2 Mac 测试环境

- 本机只有 Windows 可用，另有一台 Linux 远程服务器，但没有可访问的 Mac。
- 没有在其他系统部署，也没有把 Windows 模拟结果写成 Mac 实测。

### 8.3 QQ 已登录后的账号歌单补测（未通过）

- 前提：主人确认 QQ 音乐桌面客户端已登录并授权测试；未读取/复制任何 Cookie、会话、
  本地登录态或账号资料，未修改账号、收藏或歌单。
- 已尝试的公开路径：
  - 客户端 `SMTC` 会话只提供当前曲目 `天下有情人 / 半吨兄弟/文星淇 / Paused`，没有歌单/账号字段；
  - 注册表仍无 `qqmusic` 协议（`HKCR\qqmusic` 不存在），登录不会新增桌面 URL Scheme；
  - 未登录可用的官方公开页/接口只给公开歌单广场，不能定位“当前登录账号”；
  - `https://y.qq.com/n/ryqq/profile` 无会话只返回 8 字节 SPA 壳，不含账号歌单；
  - QPlay OpenAPI 需要合作方 App ID/私钥/设备授权，本机没有，未申请。
- 结论：**能读公开歌单，不能读当前账号创建/收藏的歌单；也没有公开方式指定一张账号歌单让
  Windows 客户端整单播放。** 没有用非官方会话 API、客户端本地端口、UIA 点击或自建队列绕过。
- 未记录任何私人歌单名称；本次没有获得可列出的账号歌单。

### 8.4 macOS 结论

- 代码已接入：只读 `ps`/`plutil` 检测；仅在 `Info.plist` 注册 `orpheus`/`qqmusic` 时，
  用 `open -g -b` 发送官方 URL Scheme；没有 AppleScript、辅助功能点击、媒体键或窗口压制。
- 真机未验证：Mac 客户端是否仍注册 Scheme、`open -g` 是否真的不激活、网易云 playlist/play
  是否出声、QQ 歌单是否打开、macOS 版本差异。详见 `docs/MACOS.md`。

## 9. QQ 公开歌单搜索补测（改造前，2026-12-13 16:48–17:05）

条件：未登录、无 Cookie、未使用主人会话/凭据；只访问公开页面/公开接口；没有修改任何歌单公开状态；
没有点击桌面客户端。样品 1/2 是公开用户歌单；样品 3 用于重复标题对照（创建者 QQ音乐儿童）。
只记录标题/编号/创建者显示名，不含私人数据。

### 9.1 产品现有搜索（`/api/search?platform=qq`）

- 现有实现只抓官方“歌单分类”公开页 `sortId=5` 的 3×60=180 条，再按标题包含关系筛。
- `甜度爆表 | 旋律说唱狙击少女心`（id 7707261125，创建者 西柚，66 首，在分类页内）：
  完整标题搜索命中 1 条，结果显示创建者 西柚。**产品能搜到这一条。**
- `电子派对，释放压力自由舞动`（id 7091034030，创建者 小众又怎样，88 首，不在该分类页前 180）：
  完整标题搜索 0 条。**公开但产品搜不到。**
- `小猪佩奇睡前晚安曲`（id 7107157327，创建者 QQ音乐儿童，60 首，不在该分类页）：
  完整标题搜索 0 条。

### 9.2 官方公开歌单搜索（未登录）

接口：`https://c.y.qq.com/soso/fcgi-bin/client_music_search_songlist?query=...&page_no=0&num_per_page=...&format=json&remoteplace=txt.yqq.playlist&flag_qc=0`
（无 Cookie；Referer `https://y.qq.com/portal/search.html`）

- `电子派对，释放压力自由舞动`：返回 12 条，目标 id 7091034030 第 1 条，完整标题一致，
  创建者 小众又怎样，88 首。**按完整标题可搜到。**
- `甜度爆表 | 旋律说唱狙击少女心`：第 0+1 页共 27 条，目标 id 7707261125 **不在结果里**；
  同样完整标题有 11 条别的歌单（不同创建者）。它的公开页/详情正常。**公开不等于一定被搜到。**
- `小猪佩奇睡前晚安曲`：返回 34 条，目标第 1 条；同样完整标题有 7 条不同创建者的歌单。
  创建者显示名只能帮助缩小范围，不能证明“我的”。

### 9.3 创建者辨认

- 产品结果、官方搜索、公开详情页/公开链接都显示创建者显示名；样例 1 的“小众又怎样”、
  样例 2 的“西柚”都能看到。
- 但只是显示名，没有账号唯一标识；同名标题/同名创建者都可能重复。样例 2 的目标在官方搜索
  前两页缺失，创建者“西柚”也无法把它搜出来。**创建者可以帮助辨认，不能保证找到，也不能证明所有权。**

### 9.4 公开分享链接

- `https://y.qq.com/n/ryqq/playlist/7091034030`：无 Cookie，HTTP 200，
  最终跳 `https://y.qq.com/n/ryqq_v2/playlist/7091034030`；HTML `<title>` 为
  `电子派对，释放压力自由舞动-QQ音乐...`，描述含歌单名和歌曲，页面含创建者“小众又怎样”。
- `https://i.y.qq.com/n2/m/share/details/taoge.html?id=7091034030`：HTTP 200，跳同一详情的
  `?ADTAG=h5_share_playlist...`，标题/描述/创建者同上。
- `https://y.qq.com/n/ryqq/playlist/7707261125`：HTTP 200，标题
  `甜度爆表 | 旋律说唱狙击少女心-QQ音乐...`，页面含创建者“西柚”。
- 产品 `/api/playlist` 无登录也能取到：7091034030=88 首、7707261125=66 首，创建者正确。
  **公开链接能直接查看详情；但它只是单张已知编号的歌单，不是账号歌单列表。**

### 9.5 与同步完整账号歌单的区别

- 公开搜索/分类/链接只能看到被公开索引或已知编号的歌单；样例 2 就出现“公开页能开、官方标题搜索
  前两页没有”的情况。私密/未公开/未索引的不会出现。
- 无法据此列出“当前账号创建的全部”和“收藏的全部”，也无法知道数量是否完整；更无法证明
  某张就是当前账号创建的。
- 完整账号歌单需要账号登录态（`hostuin`/会话）或官方授权；本次没有读取，也没有用非官方接口。
  公开搜索是“按标题找公开条目”，账号同步是“按账号列全量”，两者不是一回事。

### 9.6 找到后能否让 Windows 客户端播放

- `/api/play` 对 id 7091034030 返回 501：Windows 上 QQ 没有公开桌面深链/命令行整单播放；
  SMTC 只控制当前曲目；公开网页的播放属于浏览器，不是官方客户端，未使用。
- 即使公开搜索/链接能找到歌单，仍不能让 Windows 官方客户端直接整单播放；要播放只能操作客户端界面，
  按无点击要求不做。没有打开/点击/抢焦点。

### 9.7 Mac

- 主人已明确无法提供 Mac 测试机；macOS 仍无真机验证，不再请求提供。详见 `docs/MACOS.md`。

## 10. QQ 搜索改造（2026-12-13 16:57–17:15）

- 改动：`server/index.js` 新增 `searchQQOfficial`（QQ 官方公开歌单搜索
  `client_music_search_songlist`，无 Cookie、无登录），保留 `searchQQCategory` 作为补充；
  官方结果优先，分类结果按歌单 id 去重后追加，最多 20 条；`qqText` 解码 `&#32;`/`&#124;` 等
  标题/创建者实体。没有读取用户会话/凭据，没有点击桌面，没有绕过访问限制。
- 回归（本机 Windows，`127.0.0.1:8789` 回环服务，配对令牌）：
  - `电子派对，释放压力自由舞动`（7091034030）：12 条，目标第 1 条，创建者“小众又怎样”，
    88 首；`/api/playlist` 详情 88 首。**改造前产品 0 条，改造后命中。**
  - `甜度爆表 | 旋律说唱狙击少女心`（7707261125）：17 条，目标在第 17 条（索引 16），
    创建者“西柚”；官方搜索前两页没有它，由分类页补上；分类接口不返回曲数，卡片不显示数量，
    `/api/playlist` 详情 66 首。**公开但官方未收录时仍能通过分类补充找到，但不保证。**
  - `小猪佩奇睡前晚安曲`（7107157327）：17 条，目标第 1 条，创建者“QQ音乐儿童”，60 首；
    同名标题多条，创建者用于区分。
  - `jazz`：18 条，按 id 无重复；`7787859000` 只出现一次，说明官方结果与分类补充去重生效。
  - 空查询：仍返回分类页前 20 条（原有行为）。
  - 搜索耗时约 0.92–1.00 秒（官方搜索 + 分类 3 页并行）。
  - `/api/play` 对 7091034030 仍返回 501；找到歌单不能让 Windows 客户端整单播放。
- UI：网页/安卓共用界面未加说明性文字；现有卡片显示创建者，官方结果还显示曲数；分类补充的
  曲数为 0 时不显示数量。
- 访问限制：官方公开搜索不保证收录全部公开歌单（7707261125 是反例）；分类页只补前 180 个，
  两者都没有覆盖全部公开/私密歌单。官方接口失败/超时会回退分类结果；不承诺搜齐。
- Mac：没有真机，保持未验证；本次没有改 macOS 逻辑。

## 11. 清理与未验证

- 交付时已删除 `.pair-code`、`.tokens.json`、服务日志、临时截图和旧探针；配对码已轮换，下次启动重新生成。
- 未验证：真实安卓手机、真实 Mac（macOS 代码只有单元测试）、网易云播放时是否出现 SMTC 会话、
  QQ 账号歌单（已登录但无公开读取入口）、网易云账号歌单（需会话/授权）、QQ 拖动进度、
  播放模式、Windows 整单播放、原生播放队列。
- 测试曲目已暂停；QQ 时间线因跳转测试停在约 103 秒（跳转本身无效，无法回到测试前位置）。
- 测试结束后项目服务、回环测试服务和安卓模拟器均已按 PID/`adb emu kill` 停止。

## 12. v1.2.0 发布验收（2026-12-13 17:10–17:30）

环境：Windows 11 26100，Node v24.11.0；服务 `127.0.0.1:8789`，`/api/health` 返回
`version:1.2.0`、`os:win32`；网页用 Edge 无头浏览器（Edg/158），安卓用 Pixel 5 /
Android 14（API 34，x86_64）模拟器。服务仍只绑一个回环/局域网地址，配对码换令牌，未读取
账号会话，未点击播放器窗口。

### 12.1 Windows 启动包

- 直接运行项目根 `start.cmd`：首次因文件是 LF 换行，cmd 把中文提示拆坏并报
  “不是内部或外部命令”，服务未启动。
- 将 `start.cmd`/`allow-firewall.cmd` 改为 UTF-8 + CRLF 后重试：窗口正常显示
  “局域网音乐遥控已启动（Windows，v1.2.0）”、局域网地址和配对码，端口 8787 LISTENING。
- 用配对码换令牌后 `/api/health`：`{"ok":true,"version":"1.2.0",...,"os":"win32"}`。
- 从 `release/lan-music-remote-1.2.0-windows.zip` 解压到临时目录，再运行其中的
  `start.cmd`，同样启动 v1.2.0，说明交付 zip 内的换行和文件完整。
- 测试结束按 PID 核对命令行后停止 node；没有按进程名批量结束。

### 12.2 网页端（Edge 无头，实际页面）

同一 v1.2.0 服务，配对取得令牌后打开页面，执行页面内搜索/点击：

- `电子派对，释放压力自由舞动`：12 张卡片，首卡“88 首 · 小众又怎样 · 51.9万 次播放”；
  点击后详情标题正确，`88 首 · 小众又怎样`。
- `甜度爆表 | 旋律说唱狙击少女心`：17 张卡片，按 `data-id=7707261125` 找到目标，
  “西柚 · 856.6万 次播放”；点击后详情 `66 首 · 西柚`。
- 页面底部同时显示 QQ 音乐当前曲目《天下有情人》和暂停状态；未新增说明性文字。

### 12.3 安卓端（交付 APK，模拟器）

- 旧包先做过一轮同样的两样本验证；随后给 `AndroidManifest.xml` 加
  `versionCode=120`/`versionName=1.2.0`，用同机 JDK 21、SDK build-tools 34/platform 34、
  原 keystore 重签，生成新的 `android/LanMusicRemote.apk`（12691 字节）。
- `aapt2 dump badging` 确认 `versionCode='120' versionName='1.2.0'`；模拟器
  `adb install -r` 覆盖安装成功，旧数据保留。
- 通过 WebView 调试端口连到实际页面（不是另开浏览器），`/api/health` 为 v1.2.0；
  - 7091034030 样本：12 张，首卡 88 首/小众又怎样，详情一致；
  - 7707261125 样本：17 张，目标卡 66 首/西柚，详情一致。
- 界面仍是网页/安卓共用的一套，无新增说明文字；安卓包内没有电脑地址/配对码。
- 旧包备份为 `release/previous/LanMusicRemote-before-1.2.0.apk`，sha256
  `eb4c1300…f4cd2e`，未覆盖。

### 12.4 网易云条件控制与 Mac

- 交付时只读检查：`smtc.ps1 -Action sessions` 只有 QQ（Paused）和 Edge；网易云没有
  SMTC 会话；没有启动/操作网易云，未尝试暂停或恢复。
- 因此“有会话时条件控制”仍未实测，只确认当前无会话时保持只读；不把 QQ 的实测套到网易云。
- macOS 代码/单元测试未变，仍无真机；本轮没有把 Windows 结果当 Mac 实测。

### 12.5 交付包

- 旧 `release/lan-music-remote-1.2.0-windows.zip` 保留为发布时旧包：24 个条目，含
  `start.cmd`、`server/`、`public/`、`pc-driver/`、`docs/`、`package.json` 和中文说明；
  不含 `.pair-code`、`.tokens.json`、`tmp`、`android`、`release`。旧包没有分享链接新增文件，
  本轮没有覆盖它。
- 当前源码的 Windows 打包清单改为 `packaging/windows-files.json`：27 个条目，新增
  `public/share-link.js`、`server/playlist.js`、`docs/PUBLIC-PLAYLISTS-2026-12-14.md`；
  仍不含 `.pair-code`、`.tokens.json`、`tests/`、`tmp/`、`android/`、`release/`。
- 打包入口和检查：`npm run pack:windows -- -OutFile <zip>` 从清单复制并先检查，再生成 ZIP；
  `npm run check:windows-package -- <解压目录>` 可重复核对运行文件和禁用产物。检查通过
  只代表包内容完整，不代表播放器、安卓或整单播放通过。
- `release/lan-music-remote-1.2.0-android.apk`：versionName 1.2.0，原签名证书。
- `release/使用说明-1.2.0.txt`、`release/SHA256SUMS-1.2.0.txt`；旧包保留在 `previous/`。
- 文档未写入实际配对码；交付前删除服务生成的 `.pair-code`/`.tokens.json`。

### 12.6 仍未验证

- 真实安卓手机（只有模拟器）；真实 Mac（无测试机）。
- 网易云播放时的 SMTC 条件控制；QQ 账号歌单读取；Windows 整单播放/播放模式/队列；
  QQ 拖动进度（返回成功但位置不变）。

## 13. v1.2.0 清理（2026-12-13 17:35）

- 测试服务按 PID 核对命令行后停止；两个 Edge 无头测试实例按带 `remote-debugging-port` 的父进程
  停止；模拟器用 `adb emu kill` 关闭，未按进程名批量结束。停止后 8787/8789/9223/9225 无监听，
  `adb devices` 为空。
- 删除服务生成的 `.pair-code`、`.tokens.json`、项目 `tmp/`、安卓 `build/` 和交付包的临时解压目录；
  未删除源码、正式 APK、旧包或文档。
- `release/` 只保留最终 Windows zip、安卓 APK、中文说明、旧安卓包和校验值；zip 内不含配对码、
  令牌、日志、临时目录或安卓工程。
- 文档和启动包均未写入实际配对码；实际配对码只在运行时窗口显示，测试结束后已删除。
- 仍未验证项不变：真实安卓手机、真实 Mac、网易云播放时的条件控制、QQ 账号歌单、Windows
  整单播放/播放模式/队列、QQ 拖动进度。

## 14. 1.4.x 双 Chrome 首播/队列修复验证（2026-12-22）

环境：Windows 11，Node.js v24.11.0，Google Chrome 159.0.8154.108；隔离真实 Chrome 使用复制到临时目录的专用配置，不触碰主人正在使用的窗口。本轮核对源码版本 `1.4.2` 的双 Chrome 实现，重点记录 2026-12-22 提交的两站首播激活与队列修复；音量滑杆、歌单点击整队替换、添加下一首和队列拖动等功能已在此前 1.4.x 提交中实现，使用说明见 README。

### 14.1 自动化测试

- 首播与队列相关套件：`node --test tests/netease-chrome.test.js tests/qq-web-adapter.test.js tests/qq-web-integration.test.js tests/chrome-web.test.js tests/qq-web-dom-experience.test.js`，共 86 项全部通过（包括网易云首播点击/失败恢复/关闭点击不误点、QQ 队列点其他曲/当前曲、上一首/下一首、播放坞开关、授权点击关闭、集成队列网关等）。
- 全量 `npm test` 当时在本工作区共 177 项，176 项通过；唯一失败位于未提交的音量前端改动对应的 `tests/volume-playlist-controls.test.js`，与本次首播/队列提交无关。该未提交改动不在本次文档提交范围；正式发版前仍需在干净工作区复跑全量测试。

### 14.2 隔离真实 Chrome 实测（Windows）

- 网易云：账号歌单/公开歌单整单与按索引点歌、搜索点歌、队列点歌、播放坞播放/暂停、上一首/下一首；被拦截后走目标曲详情页官方播放按钮受控点击一次并读回连续进度（`verified: true`、`officialPlayClick: true`、`clickCount: 1`），队列顺序与 `currentIndex` 保持正确。旧曲未切换、错曲、按钮未响应或点击未送达时按实际结果失败，不假成功。
- QQ：隔离配置初始状态为 `Blocked` / `needs-user-gesture` 且官网“无法自动播放”提示可见。验证 5 首队列下队列点当前曲、点其他索引、播放坞 `toggle` / `play`、`next` / `prev`：
  - 提示可见路径：只点击官方“开始播放”一次（`officialPromptClick: true`、`userActivated: true`），目标曲 `playing: true`、`verified: true`，原队列顺序与当前索引恢复。
  - 目标曲非当前曲：先置首并重载同一个专用播放器，再点击一次；重载后 Chrome 已允许自动播放的配置不额外点击，确认进度后仍恢复原队列并成功。
  - 另由自动化测试覆盖：关闭受控点击或无明确官网提示时不点击、返回真实失败；关闭页面恢复路径时错误恢复原队列，不残留请求。
- 验证产物和临时专用配置副本在测试结束后清理，未写入仓库。

### 14.3 仍未验证

- 真实 Mac 上最新版受控首播、QQ 重载激活和焦点/遮挡行为待复验（历史真机记录见 `docs/MACOS.md`）。
- 真实安卓手机（仅有模拟器历史记录）、真实扬声器切换瞬间无重叠（macOS 仅有页面状态确认，无系统音频采样）。
- 本轮未重启正式服务、未提升版本号、未打 tag、未发布 GitHub Release。

### 14.4 网易云歌单点歌修复复验（2026-12-22 晚）

- **问题**：手机网易云页签搜索公开歌单并打开后，直接点歌单里的某一首歌，未按所点曲目正确播放（长歌单靠后的歌曲失败，队列只保留前 20 首）。
- **根因（隔离真实 Chrome 实测）**：官网歌单页现为分页加载（未登录 10 首/页、登录后 20 首/页），`/api/v6/playlist/detail?id=...&n=1000` 也只返回当前页 `tracks`（`trackIds` 才是 146 首完整编号）。原实现点击官网“播放”按钮只会把已加载的前 20 首放进队列，再按完整歌单序号点队列时越界；账号歌单详情也因此只有前 20 首带名称，点击第 26 首复现 `queue-index-invalid`。
- **修复**：按 `trackIds` 用官方 `/api/v3/song/detail` 补齐缺失曲目与 `privileges`；页面内官方播放器队列接口 `top.player.addTo(tracks, true, false)` 替换为完整歌单并读回顺序核对；之后沿用官网队列行点播与原有首播受控激活。歌单详情（含账号歌单/喜欢状态）复用同一完整曲目加载。
- **自动化**：`npm test` 179 项全部通过；新增/更新用例覆盖分页补齐顺序与权限字段、长歌单第 25 首整队替换播放，以及原有异步队列刷新/切换收口回归。
- **隔离真实 Chrome**（复制专用配置到临时目录，未触碰在用配置；测试后删除副本）：公开歌单 146 首点第 26 首（index 25）→ `ok:true, verified:true, queueReplaced:true, officialPlayClick:true, clickCount:1`，队列 146 首、`currentIndex:25`；同一会话再点 index 30 → `verified:true`、无额外首播点击、队列 146 首、`currentIndex:30`；账号歌单 68 首详情 68 首全部有名称，点第 66 首（index 65）→ `verified:true`、队列 68 首、`currentIndex:65`。
- 未重启正式服务，未提交、推送或发布。

### 14.5 网易云/QQ 个人歌单自动同步修复（2026-12-22 晚）

- **问题**：在软件外新建歌单或收藏歌单后，软件内“我的歌单”不会自动同步，需等待旧缓存或重新进入。
- **根因**：前端个人歌单采用 60 秒内存缓存，有效期内切回已读平台、重新打开歌单都不发请求，也没有回到前台或停留查看时的刷新；后端网易云“我的歌单”依赖官网页面侧栏 DOM，数据可能滞后。
- **修复**：网易云改为每次按当前登录用户分页读取官网 `/api/user/playlist`（按 `subscribed` 区分创建/收藏，复用封面 URL 规范化，兼容缺少页面账号对象时经官网账号接口取用户编号）；前端缓存降为即时显示用途，进入/重开/切换/回到前台都后台重新读取，停留在“我的歌单”每 5 秒同步一次，数据有变化才重绘，歌单详情打开期间不打断当前视图。
- **自动化**：新增/更新回归用例覆盖接口分页、创建与收藏分类、旧侧栏 DOM 不参与、切回即显示缓存并后台刷新、停留 5 秒自动同步及回到前台立即同步；`npm test` 180 项全部通过（一次并行全量运行中 `tests/volume-playlist-controls.test.js` 的浮窗透明度动画取样偶发 0.9998，单跑与全量复跑均通过，与本改动无关）。
- **隔离真实 Chrome**：复制专用配置到临时目录，未触碰在用窗口；网易云新实现 `mine()` 返回 `ok:true`、创建 13 个 / 收藏 21 个，与登录态官网接口分页汇总一致，全部含名称、编号不重复；未修改任何真实歌单数据，测试后删除临时脚本与配置副本。
- **未实测项**：未在真实账号上实际执行“新建/收藏歌单”操作（避免改动正式账号数据）；动态同步由模拟接口的浏览器端到端测试覆盖。未重启正式服务，未提升版本号，未提交、推送或发布。

## 15. 桌面宽屏音量条修复（2026-12-31）

- **问题**：网页宽屏（宽度 ≥900px）的音量浮窗此前直接复用手机的原生 `input[type=range]` 加 `writing-mode: vertical-lr`。部分浏览器（例如 Mac 上使用的 Chrome 116）对原生 range 竖排支持不完整，桌面端实际显示成横向滑条并带圆形滑块，与桌面适配不一致。
- **修复**：桌面宽屏改为独立的竖向音量条（8px 细轨道、从底部向上填充、无圆点滑块）；原生 `#volumeRange` 仍保留用于无障碍/键盘调节但隐藏外观。整条轨道监听 Pointer Events，只按指针的纵向位置换算音量（上大下小），松手后提交并读回实际值，失败仍回退；键盘上下方向键沿用原生 range。手机窄屏继续使用带圆形滑块的原生竖向滑条和触屏上下拖动。
- **自动化验证**：新增 `tests/volume-playlist-controls.test.js` 用例覆盖桌面竖向无圆点轨道、上下拖动、横向移动不改变音量、上下方向键，以及手机仍保留原生竖向圆点滑条；`npm test` 共 206 项全部通过（Windows，隔离假后端 + 无头浏览器）。
- **未验证/未发布**：未在真实 Mac / Chrome 116 上复测，未重启正式服务、未提升版本号、未提交推送或发布。

## 16. 伴唱切不回原唱修复（2026-12-31）

- **问题**：开启伴唱并播放超过约 30 秒后切回原唱失败（`stop-failed`，约 2 秒超时），界面与声音停在伴唱；网易云与 QQ 均可复现（iMac / macOS 12.6 / Chrome 150 实机发现）。
- **根因（Chrome 159 实机探针确认）**：MV3 service worker 空闲约 30 秒后被终止，offscreen 文档仍持有 tabCapture 采集流；关闭逻辑依赖 `Extensions.triggerAction` 唤醒 SW，但实测它不能唤醒休眠 SW（加 `chrome.action.onClicked` 监听也一样），等待 SW 超时后返回 `stop-failed`。开启侧在 SW 休眠时也会同样超时。
- **修复**：关闭改为直接找到存活的 offscreen 文档调用 `self.lmrStopCapture()` 停止采集并 `Target.closeTarget` 关闭文档，不依赖 SW；直接停止失败才唤醒 SW 走原 `stopCapture()` 兜底，仍失败才保持 `on:true` + `stop-failed`。开启侧用页面会话 `ServiceWorker.startWorker` 唤醒休眠 SW（`server/karaoke.js`、`server/platform/qq-web-cdp.js`、`extension/ktv/offscreen.js`）。
- **自动化**：`tests/karaoke.test.js` 新增 SW 休眠关闭、休眠开启、兜底及双失败用例；`tests/karaoke-idle-real.test.js` 为 opt-in 真机回归（默认跳过）。`npm test` 跑全量 210 项：208 通过、1 跳过（新的 opt-in 真机用例）、1 项 `mobile-lyrics-layout` 颜色断言在并行高负载下偶发失败、单跑通过（与本次改动无关）。
- **真实 Chrome 159（Windows 11，隔离配置）**：`LMR_REAL_CHROME_IDLE=1 node --test tests/karaoke-idle-real.test.js` 网易云与 QQ 均通过：开启 → 等 40 秒确认 SW 已终止 → 关闭约 4ms 成功、offscreen 关闭、页面测试音仍 running、再次开启约 77ms 成功；`tabCapture.getCapturedTabs()` 停止后无 active 采集。
- **仍未验证/未发布**：iMac（macOS 12.6 / Chrome 150）真机与扬声器听感复验（同步后运行同一 opt-in 测试或手动等待 40 秒切回原唱）；临时调试日志与 `chrome.action.onClicked` 监听若仍存在于 iMac 工作副本需清理；未提升版本号、未提交推送或发布。

## 17. 伴唱开启时原地续播修复（2026-12-31）

- **问题**：开启伴唱时会把当前曲从头重新播放（iMac / Chrome 150 实测；进度归零）。
- **原因**：`restartSourceForKaraoke()` 为绕过 tabCapture 起始静音而“暂停→续播”，原续播调用 `ne.act('play')` / `qqWeb.act('play', { officialPromptClick: true })`。网易云在页面未用户激活时 `act('play')` 回退到 `playItem('song', 当前id)` 从 0 重播当前曲；QQ 同类情况也可能走首播恢复路径。
- **修复**：网易云新增 `resumeInPlace()`（只点播放栏控件一次，未激活页面用一次带用户手势的页面内点击，不走 `playItem`/详情页首播）；QQ 新增 `act('play', { inPlace: true })`（直接媒体 `play()`，未激活用一次用户手势，不走首播提示/不重载/不改队列）；`server/chrome-service.js` 的续播与失败恢复都改用原地续播。
- **自动化**：`tests/netease-chrome.test.js`、`tests/qq-web-adapter.test.js` 各新增原地续播用例；`node --test tests/karaoke.test.js tests/netease-chrome.test.js tests/qq-web-adapter.test.js` 59 项全部通过。
- **真实 Chrome 159（临时网易云配置副本）**：未激活暂停页 `resumeInPlace()` 仅发一次手势 `act play`，无 `play-item`/`browse`/首播点击；播到 3 秒暂停后再续播，位置 3→4 秒继续，不归零。
- **未验证**：iMac Chrome 150 真机复验；QQ 真机的原地续播仅有单元测试覆盖。未提升版本号。

