# macOS 支持说明与真机验收清单

状态（2026-12-17）：**已在真实 Intel Mac（macOS 12.6、Node.js v22.24.0、Google Chrome 116.0.5845.179）上完成双 Chrome 登录、网易云/QQ 播放控制、队列、账号歌单、进度跳转、播放模式、重开与双向切源验证。** 真机发现并修复了 macOS 配置路径、切源静音判定与页面遮挡时首播提示点击问题；焦点行为仍存在已知限制（见第 2 节），不能宣称 macOS 不抢前台。没有使用 Windows 音频探针或系统级鼠标/键盘注入。

> 更新（2026-12-22）：Windows 隔离真实 Chrome 已补充验证两站队列点歌、播放坞播放/暂停、上一首/下一首的受控首播（含 QQ 目标曲置首重载后点击一次并恢复原队列）。这些改动沿用同一个带 `userGesture` 的页面内点击与进度读回逻辑，**尚未在真实 Mac 上复验**；下文 2026-12-17 的真机结论保留为历史实测记录，最新源码能力以 [README](../README.md) 与 [DESIGN](DESIGN.md) 为准。

## 1. 依赖与入口

macOS 默认入口只需要：

- **Node.js 18 或更新版本**（不需要安装 Homebrew；可用官网安装包、Homebrew 或 nvm）。
- **Google Chrome**（只需要 Chrome，不需要 Microsoft Edge、原版 QQ 音乐 Mac / 网易云音乐 Mac 客户端或 Windows 驱动 `mc.exe`）。

Chrome 在 Intel 与 Apple Silicon Mac 上都安装在同一个通用应用路径：`/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`；代码同时会检查当前用户的 `~/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`。默认双 Chrome 入口只选 Google Chrome，不把 Edge 当作必需项。

入口：

- `start.sh`：终端入口；先寻找 `node`，Finder 双击时如果 `PATH` 找不到，会补查 `/opt/homebrew/bin/node`、`/usr/local/bin/node`、`~/.volta/bin/node` 和 `~/.nvm/versions/node/*/bin/node`，不修改系统 PATH。缺失 Node 或版本低于 18 会给出中文错误并退出非零。
- `start.command`：访达双击入口，调用 `start.sh`；失败且处于交互终端时等待一次回车，方便看到中文报错。启动成功或按 `q`/Ctrl+C 正常退出时不等待。
- `start-chrome-login.command`：重新登录入口，调用 `start.sh --login`，运行同一个 `server/chrome-login.js` 与 `openChromePlayer`，复用同一批专用配置目录，但以普通可见窗口打开两站官网登录页，不启用首播点击或非激活启动。
- 仓库内 `start.sh`、`start.command`、`start-chrome-login.command` 保持 LF 换行与可执行位（`100755`）。若通过复制文件或解压工具丢失权限，先运行 `chmod +x start.command start.sh start-chrome-login.command`。

## 2. 配置、登录与窗口行为

- 专用 Chrome 配置目录：`~/Library/Application Support/lan-music-remote/chrome-netease` 和 `chrome-qq`。首次登录后由同一配置保存，后续启动复用；不会使用日常 Chrome 配置目录，也不会读取/导出 Cookie、令牌或二维码。
- 首次启动（专用配置目录尚不存在）普通可见打开两个窗口，方便在官网分别扫码登录。已有专用配置后的正常启动、输入 `r` 重开和手机端重开复用 `--no-startup-window` 配合 CDP 后台创建目标（不增加全局权限、辅助功能或额外原生依赖）。
- **macOS 真机焦点实测（2026-12-17，与 Windows 行为不同）**：`--no-startup-window` + 后台目标在本机仍会把当前应用切到 Google Chrome；若电脑同时开着日常 Chrome，可能把日常窗口带到前台并让专用窗口被完全遮挡（专用页面 `document.visibilityState` 为 `hidden`，且 `--user-data-dir` 不同的专用进程仍可能被遮挡）。此前这会阻断 QQ 官网首播提示的 CDP 鼠标点击；现在首次播放改为带用户手势的受控页面内点击并自动关闭试听告知弹窗，不再依赖窗口可见，但该改动尚未在 macOS 真机复验焦点表现。不能宣称 macOS 一定不抢前台，也不使用辅助功能/全局权限补丁掩盖。
- 重新登录：双击 `start-chrome-login.command` 或运行 `./start.sh --login`。使用同一配置目录、普通可见窗口；不会清空已有登录数据。
- 手机端配对、`/api/state`、`/api/caps`、`/api/play`、队列、重开接口等沿用同一服务代码。服务只监听一个局域网 IPv4 地址；启动窗口会打印实际地址与配对码，手机需连同一 Wi-Fi。首次监听时 macOS 可能弹出防火墙/本地网络询问，请允许 node 接收传入连接；仓库没有 macOS 防火墙脚本。地址选错时可在项目目录创建 `server-config.json`（`{ "host": "<电脑局域网 IPv4>" }`）或设置 `BIND_HOST`。
- 退出与清理：输入 `q` 回车、按 Ctrl+C、`SIGTERM` 或关闭终端窗口（`SIGHUP`）都会调用服务关闭逻辑，只关闭本项目启动的专用 Chrome 会话（通过 CDP `Browser.close`/本次子进程关闭），不杀其它 Chrome 或系统进程，配置目录保留。关掉单个专用窗口后服务保留；电脑输入 `r` 或手机点对应 Tab 的“重开窗口”只重开该站窗口，不自动播放。重新登录入口同样处理 `SIGHUP`，只关闭本次登录入口打开的窗口。

## 3. 播控与静音确认边界（重要）

- 双 Chrome 播放控制、首播官方提示单次点击、队列、进度、单独重开和两站互斥沿用现有代码；在 macOS 上没有新增绕过登录/版权限制的开关，也没有新增系统权限。首播仍优先使用官网页面自身提示：仅在官网明确出现“无法自动播放”提示时，服务自动关闭官网“30秒试听片段”告知弹窗，并通过受控页面内点击（CDP `userGesture: true`）激活官方“开始播放/播放”按钮一次；官网无明确提示时不点击并如实提示。历史真机验证（旧版可见窗口坐标点击）：专用窗口可见且已登录后，QQ 免费曲《小幸运》可成功起播；最新版受控首播已由 Windows 隔离真实 Chrome 覆盖队列点歌、播放坞播放/暂停、上一首/下一首（QQ 目标曲先置首重载，点击一次后恢复原队列），但新版页面内点击、弹窗关闭与 QQ 重载激活流程的 macOS 真机表现仍待复验。
- 真机修复：QQ 页面尚无当前曲目（`known:false, code:'no-track'`）或首播被拦截（`needs-user-gesture`）不会出声，但原先被误判为“页面状态未知”，导致切入网易云返回 `409 other-source-audible` / `pause-other-source-failed`。已把这两类明确安静状态计入 macOS 页面状态静音确认及 QQ `pauseIfPlaying` 安全集合；双向切换实测通过。
- **macOS 没有复用 Windows 的默认输出音频采样探针**（`pc-driver/mc.exe` 仅 Windows 使用）。macOS 切换音源前的“静音确认”只做两次官网页面状态读回（间隔 350ms，要求页面已暂停、明确处于安静状态且进度位置不变），返回 `confirmation: 'page-state'`、`systemAudioVerified: false`，`/api/caps` 的 `silenceCheck` 为 `page-state-only`。**这不是 macOS 系统输出音量/音频会话采样，不能表述为“已确认系统静音”或“无重叠音频证据”。** 真实 Mac 上仍需听感或录音确认切换不重叠；Windows 仍保留系统默认输出探针。
- 真机已验证：专用配置路径（`HOME`/用户目录与 `/var`/`/tmp` 符号链接解析）、日志中配置目录不暴露、登录态重启沿用（`chrome-netease` / `chrome-qq`）、网易云与 QQ 账号歌单读取、整张/单曲播放、暂停/续播、上一首/下一首、进度拖动与读回校验、播放模式、队列、音量、双向切源；QQ VIP/试听曲拖动进度按设计返回 `409 seek-unavailable`（提示仅可试听，进度不假成功）。

## 4. 真机与自动化验证记录

**真实 Intel Mac 真机（2026-12-17，macOS 12.6 x86_64、Node.js v22.24.0、Google Chrome 116.0.5845.179）：**

- `./start.sh` / `start.command`：真实 `Terminal.app` 窗口可启动服务；服务监听当前局域网 IPv4，配对码与地址在窗口打印；两个专用 Chrome 配置（`~/Library/Application Support/lan-music-remote/chrome-netease` 与 `chrome-qq`）首次可见窗口扫码登录后重启沿用登录态。
- 网易云实测：账号“我喜欢的音乐”等 34 张歌单读取；整张播放后队列 68 首、高亮跟随；播放/暂停/续播、上一首/下一首、拖动到 60 秒读回、播放模式切换、手机页面（搜索、我的歌单、队列、更多面板、音量）正常。
- QQ 音乐实测：登录态读取 2 张账号歌单；账号歌单 `9821809044` 三首可读，`/api/play` 第 1/2 首返回 `playing:true, verified:true`，队列 3 首；免费曲《小幸运》播放、暂停/续播、拖动到 60 秒读回、模式切换（列表循环/单曲循环/随机播放）正常；VIP/试听曲《搁浅》可播放但 `/api/seek` 正确返回 `409 seek-unavailable`，不假成功。
- 双向切源：网易云与 QQ 互切均实测成功，旧音源先暂停、新音源经官网提示点击起播；未进行系统音频采样，仍需听感确认无重叠。
- 真机修复项：`server/chrome-players.js`/`tests/chrome-web.test.js` 的 macOS `HOME` 与临时目录真实路径处理；`server/chrome-service.js` 与 `server/qq-web-service.js` 对 `no-track`/`needs-user-gesture` 的页面静音判定；`public/style.css` 队列行垂直内边距 4px→3px（适配 macOS 字体行高，保证移动端测试中下一行不被底部播放坞遮挡）；测试辅助增加 macOS Chrome 路径，`mac-start` 测试在存在系统 Node 时按真实回退逻辑校验。
- **macOS 自动化测试**：`npm test`（真实 Mac，2026-12-17）最终 **165 项：159 通过、0 失败、6 跳过**；`node --test tests/mac-start.test.js` 5/5、`tests/mobile-remote-ux.test.js` 4/4、`tests/chrome-web.test.js` 12/12。注意全量测试在系统负载高时曾出现一次 QQ 首播 E2E 等待竞态（单跑通过），复跑全量通过。
- `node --test tests/mac-start.test.js`：检查三个 macOS 入口 LF/无 BOM/Shell 语法、Node 缺失与版本过低中文报错、Node 入口分发（服务/登录）、Chrome 通用路径与 `~/Applications` 候选、Chrome 优先于 Edge、`start-chrome-login.command` 复用登录入口。
- 仍未验证/边界：Finder 图形双击（已用 `open -a Terminal start.command` 与脚本直接测试）、macOS 防火墙/本地网络弹窗、关闭终端 SIGHUP 清理的完整人工流程、重启后 `r` 与手机重开的焦点；**焦点实测会切到 Chrome，且专用窗口可能被日常 Chrome 遮挡**。真实扬声器输出、切换瞬间无重叠需听感或录音确认；macOS 没有系统输出采样证据。

## 5. 真实 Mac 最短验收清单

前提：一台可用的 Mac（Apple Silicon 或 Intel 均可）；已安装 Node.js 18+ 与 Google Chrome；手机与 Mac 连同一个 Wi-Fi。不需要安装 Edge、QQ 音乐/网易云音乐 Mac 客户端或 Windows 驱动。

1. 取得代码后确认脚本为 LF 且可执行（`git ls-files -s start.sh start.command start-chrome-login.command` 应含 `100755`；若拷贝后权限丢失执行 `chmod +x start.command start.sh start-chrome-login.command`）。
2. 在访达双击 `start.command`（或终端 `./start.sh`）；若首屏报 Node 缺失/过低，按提示安装/升级 Node 18+ 后重试。记录窗口打印的局域网地址与配对码；遇到 macOS 防火墙/本地网络询问时允许 node 接收连接。
3. 手机打开该地址并输入配对码；确认两个专用 Chrome 窗口分别打开网易云音乐与 QQ 音乐官网并可见。首次使用在电脑端两个官网分别登录扫码；确认 `~/Library/Application Support/lan-music-remote/` 下出现 `chrome-netease`、`chrome-qq`，且没有改动日常 Chrome 配置。
4. 输入 `q` 回车退出（再试一次 Ctrl+C 或直接关闭终端窗口）：确认两个本项目 Chrome 窗口关闭、无残留项目进程、日常 Chrome 未受影响、配置目录保留。重新启动并确认两站仍为已登录；关闭其中一个专用窗口后分别试 `r` 重开与手机对应 Tab 的“重开窗口”，确认只重开该站且不会自动播放旧曲。
5. 重新登录：双击 `start-chrome-login.command`（或 `./start.sh --login`），确认两个普通可见窗口使用同一配置打开；按 Ctrl+C 或关闭终端后只关闭这两个登录窗口。
6. 前台观察：在 macOS 菜单栏/终端记录启动、`r` 重开、手机重开前后当前应用；记录现有后台打开路径是否保持前台不变。此项为未验证焦点行为，失败请如实记录，不要用辅助功能/全局权限补丁掩盖。
7. 播控与出声：在手机点两站免费可播歌曲，验证首播、暂停/续播、切歌、拖动进度、播放模式和音量；双向切换音源时用耳朵或录音确认旧音源先停、新音源后响且无重叠（macOS 当前只做网页状态确认，没有系统输出采样）。记录 macOS 版本、Chrome 与 Node 版本、芯片架构及各项结果。
