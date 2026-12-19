# 局域网音乐遥控

> **Windows / macOS 双 Chrome 版。** `main` 只接收已经验收、可以使用的版本。项目启动两个专用 Google Chrome 窗口，分别打开网易云音乐与 QQ 音乐官网，手机连同一 Wi-Fi 后用网页配对遥控。默认只需要 **Node.js 18 或更新版本** 与 **Google Chrome**；不需要安装 QQ 音乐 / 网易云音乐桌面客户端、Microsoft Edge 或安卓 App。**已在真实 Intel Mac（macOS 12.6、Node.js v22.24.0、Chrome 116）上完成登录沿用、双站播放/队列/歌单/进度/模式/双向切源验证**；焦点等已知限制与真机记录见 `docs/MACOS.md`。

Windows 与 macOS 共用 Node.js 18+ 和 Google Chrome；手机与电脑连接同一个 Wi-Fi 后，用浏览器打开终端显示的局域网地址并输入配对码。声音从电脑上的专用 Chrome 播放，不转播、不下载、不做云服务。

## 能力与边界

- 两个专用 Google Chrome 窗口分别打开网易云音乐与 QQ 音乐官网，使用独立项目配置目录；不接管日常 Chrome，不读取、导出或上传账号密码、Cookie、登录会话、令牌或二维码。
- 手机网页可搜索两站公开歌曲/歌单、打开公开分享链接、查看当前状态，并遥控播放/暂停、上一首/下一首、进度（读回核实；官网试听片段只读）、播放模式、队列与对应窗口重开；具体以 `/api/caps` 和页面可用状态为准。首次打开页面或切换 QQ/网易云页签时，会自动显示当前账号的个人歌单。
- 搜索结果每首歌右侧的 `+` 可把歌曲直接加到播放列表的下一首；播放列表支持拖动歌曲调整顺序（也可聚焦拖动按钮后用方向键调整），当前播放歌曲的高亮和 `▶` 标记会跟随移动。
- 有时间标记的歌词会随播放平滑滚动，并比音频提前 0.6 秒切到下一句。上下拖动播放卡顶部的小横条，整张播放卡会跟着手指展开或收起，中间显示大块歌词区（轻点横条也可以切换）；想跳到某一句时，把那一句滑到歌词区中间，点一下高亮的那句歌词就会从这一句播放（句子较短时右侧还会显示带时间的提示）。滑动后停下不操作时，几秒后会自动回到正在唱的那句。试听片段的歌词仍可浏览，但不能跳转。
- 首次播放若被浏览器自动播放规则拦截，只在官网出现明确提示时，使用受控的页面内点击（带用户手势）激活官方“开始播放/播放”按钮一次，并自动关闭官网的“30秒试听片段”告知弹窗；不绕过登录、会员或版权限制，不点其他应用，失败会如实提示并恢复原队列。
- 两站切换前会先暂停另一音源。Windows 使用默认输出音频探针复核静音；macOS 仅做两次官网页面状态读回（要求已暂停且进度不变，返回 `page-state`，`systemAudioVerified: false`），**不是系统输出音频采样**，真实切换是否重叠需在 Mac 上听感或录音确认。
- 已有专用配置后的正常启动、输入 `r` 重开和手机端“重开窗口”复用 `--no-startup-window` 后台目标路径；首次启动与重新登录入口以普通可见窗口打开。**macOS 真机实测该路径仍会把当前应用切到 Google Chrome，且专用窗口可能被日常 Chrome 窗口遮挡（页面 `visibilityState=hidden`）；首次播放激活已改为带用户手势的受控页面内点击，不再依赖窗口可见，但该改动在 macOS 上的焦点影响尚未真机复验，仍不能宣称 macOS 不抢前台。**
- 真实 Mac 已验证：Terminal 窗口启动、登录态重启沿用、网易云/QQ 账号歌单与播放控制、队列、进度读回、播放模式、播放/暂停/切歌、双向切源和手机页面；仍建议听感确认切换无重叠（macOS 只做页面状态确认，无系统音频采样）。Finder 图形双击、macOS 防火墙弹窗、关闭终端 SIGHUP 清理与焦点行为见 `docs/MACOS.md` 真机记录。

## 从源码运行

先安装 Node.js 18+ 与 Google Chrome，然后取得 `main` 分支：

```bash
git clone -b main https://github.com/iranolly/lan-music-remote.git
cd lan-music-remote
```

### macOS

- 只需要 Node.js 18+ 与 Google Chrome；不需要 Edge、QQ 音乐/网易云音乐 Mac 客户端或 Windows 驱动。
- 在终端运行 `./start.sh`，或在访达双击 `start.command`；若拷贝后权限丢失，先执行 `chmod +x start.sh start.command start-chrome-login.command`。
- 启动窗口会显示局域网地址和配对码，并打开两个专用 Chrome 窗口。首次使用时，在电脑端两个官网分别点击登录并扫码；手机与电脑连接同一 Wi-Fi 后用浏览器打开该地址并输入配对码。首次监听时 macOS 可能询问是否允许 node 接收传入连接，请允许；仓库没有 macOS 防火墙脚本。
- 专用 Chrome 配置保存在 `~/Library/Application Support/lan-music-remote/chrome-netease` 与 `chrome-qq`，后续启动自动复用；不会改动日常 Chrome 配置。
- 退出：在启动窗口输入 `q` 并回车、按 Ctrl+C 或关闭终端窗口，只关闭本项目启动的专用 Chrome 窗口并保留配置。关闭其中一个专用窗口后服务继续运行，可在电脑输入 `r` 或点手机对应 Tab 的“重开窗口”只重开该站。
- 重新登录：先退出正在运行的正式服务，再双击 `start-chrome-login.command` 或运行 `./start.sh --login`。它会以普通可见窗口打开两站官网登录页并沿用同一专用配置；完成扫码后按 Ctrl+C 或关闭终端窗口关闭登录窗口，再重新启动正式服务。

### Windows

- 需要 Node.js 18+ 与 Google Chrome。
- 从源码运行前，先在项目目录执行 `pc-driver\build.cmd` 构建本地只读音频探针 `pc-driver/mc.exe`（该文件不提交到仓库；`npm run pack:windows` 也会自动构建）。然后双击 `start.cmd`，或运行 `node server\chrome-service.js`。
- 首次启动会打开两个普通可见的专用 Chrome 窗口，在网易云音乐与 QQ 音乐官网分别扫码登录；手机连同一 Wi-Fi 后打开启动窗口显示的局域网地址并输入配对码。首次运行若弹出 Windows 防火墙询问，请允许专用网络访问，或按需以管理员身份运行 `allow-firewall.cmd`。
- 专用 Chrome 配置保存在 `%LOCALAPPDATA%\lan-music-remote\chrome-netease` 与 `chrome-qq`，后续启动复用。退出：在启动窗口输入 `q` 回车或按 Ctrl+C，只关闭本项目专用窗口并保留配置。
- 重新登录：先退出正在运行的正式服务，再双击 `start-chrome-login.cmd`（或运行 `node server\chrome-login.js`）；完成扫码后在登录入口按 Ctrl+C 关闭本次打开的专用窗口，再重新启动正式服务。

### 安卓 App（可选）

- 安装包由 `android/build.sh` 构建（需要 Android SDK build-tools 34、platform 34、JDK 21，以及环境变量 `ANDROID_HOME`、`JAVA_HOME`、`STORE_PASS`）；本机交付包放在 `release/`。
- 首次打开填写电脑启动窗口显示的地址；连接成功后进入“历史连接”，可点“连接”快速重连、“填入”改用该地址或“移除”。
- App 会记住每份连接的配对码，令牌失效时自动用记住的配对码完成配对；电脑端配对码更换后旧设备令牌失效，App 会提示“配对码已变化”并要求输入新配对码。
- 检测到手机网络环境变化（切换 Wi-Fi、移动网络或断网）会回到首页并预填原地址，确认后再连接。连接时先检查电脑服务，连不上、地址错误或服务异常都会显示简短提示，不再出现黑屏。

换网络后地址可能变化：可在项目根目录创建 `server-config.json`，例如 `{ "host": "<电脑局域网 IPv4>" }`，或设置环境变量 `BIND_HOST` 指定监听地址。实际地址与配对码以启动窗口显示为准；配对码保存在本机 `.pair-code`，不会提交到仓库。

## 测试与打包

```bash
npm test
npm run pack:windows -- -OutFile <输出.zip>
npm run check:windows-package -- <解压目录>
```

自动化测试覆盖双 Chrome 适配、公开歌单、手机页面与打包清单，不代表真实 Mac 或真实扬声器验收。Windows 打包脚本会在缺少 `pc-driver/mc.exe` 时先调用 `pc-driver/build.cmd`；检查只核对文件清单和常见私密/测试产物。

## 安全与隐私边界

- 服务只监听一个局域网 IPv4 地址，不监听公网；`/api` 需要配对码换来的随机令牌，配对码错误尝试有频率限制。
- 不读取、不上传账号、密码、Cookie、登录会话；不读取或导出二维码/令牌；不修改音乐软件或系统安全设置。
- 不强制置前窗口、无全局鼠标或键盘注入、不绕过登录/付费/版权/平台验证；仅在官网明确首播提示时按受控规则单次点击官方按钮。
- 退出或关闭终端只关闭本项目启动的专用 Chrome 会话，不结束其他 Chrome 或系统进程，保留专用配置。
- 本仓库不包含 `.pair-code`、`.tokens.json`、`server-config.json`、登录配置目录、签名密钥、安装包或安卓构建产物。

## 目录

- `server/chrome-service.js`：双 Chrome 默认服务入口（配对、接口、窗口与会话管理）
- `server/chrome-login.js`：重新登录入口
- `server/chrome-players.js`、`server/platform/`：专用 Chrome 启动、双站网页适配与平台能力
- `public/`：手机网页
- `pc-driver/`：Windows 本地只读窗口/音频探针源码（`mc.exe` 不提交）
- `docs/MACOS.md`：macOS 支持说明与真机验收清单
- `tests/`、`packaging/`、`tools/`：自动化测试、Windows 打包清单与检查脚本

## 文档

- [macOS 支持说明与真机验收清单](docs/MACOS.md)：依赖、启动/重新登录、静音边界与真机最短步骤。

## 版权

仓库暂未附带开源许可证，也不代表可以任意再分发；代码和文档版权归作者所有，保留所有权利。
