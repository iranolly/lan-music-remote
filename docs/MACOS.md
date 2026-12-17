# macOS 支持说明与真机验收清单

状态（2026-12-17）：**macOS 双 Chrome 适配代码与脚本已完成，并通过本机 Windows 上的自动化、脚本和模拟检查；尚未在真实 Mac 上验证，不算 macOS 验收通过。** 本机没有真实 Mac，不能把 Windows 模拟测试或 Windows 真机音频采样当作 macOS 证据。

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
- 首次启动（专用配置目录尚不存在）普通可见打开两个窗口，方便在官网分别扫码登录。已有专用配置后的正常启动、输入 `r` 重开和手机端重开复用与 Windows 相同的 Chrome 后台窗口路径：`--no-startup-window` 配合 CDP 后台创建目标（不增加全局权限、置前、辅助功能或额外原生依赖）。**该机制在 Windows 已有真实机器证据；在 macOS 上只是代码复用，真实焦点行为未验证，不能宣称一定不抢前台。**
- 重新登录：双击 `start-chrome-login.command` 或运行 `./start.sh --login`。使用同一配置目录、普通可见窗口；不会清空已有登录数据。
- 手机端配对、`/api/state`、`/api/caps`、`/api/play`、队列、重开接口等沿用同一服务代码。服务只监听一个局域网 IPv4 地址；启动窗口会打印实际地址与配对码，手机需连同一 Wi-Fi。首次监听时 macOS 可能弹出防火墙/本地网络询问，请允许 node 接收传入连接；仓库没有 macOS 防火墙脚本。地址选错时可在项目目录创建 `server-config.json`（`{ "host": "<电脑局域网 IPv4>" }`）或设置 `BIND_HOST`。
- 退出与清理：输入 `q` 回车、按 Ctrl+C、`SIGTERM` 或关闭终端窗口（`SIGHUP`）都会调用服务关闭逻辑，只关闭本项目启动的专用 Chrome 会话（通过 CDP `Browser.close`/本次子进程关闭），不杀其它 Chrome 或系统进程，配置目录保留。关掉单个专用窗口后服务保留；电脑输入 `r` 或手机点对应 Tab 的“重开窗口”只重开该站窗口，不自动播放。重新登录入口同样处理 `SIGHUP`，只关闭本次登录入口打开的窗口。

## 3. 播控与静音确认边界（重要）

- 双 Chrome 播放控制、首播官方提示单次点击、队列、进度、单独重开和两站互斥沿用现有代码；在 macOS 上没有新增绕过自动播放/登录/版权限制的开关，也没有新增系统权限。
- **macOS 没有复用 Windows 的默认输出音频采样探针**（`pc-driver/mc.exe` 与 PowerShell/SMTC 仅 Windows 使用）。macOS 切换音源前的“静音确认”只做两次官网页面状态读回（间隔 350ms，要求页面已暂停、状态已知且进度位置不变），返回 `confirmation: 'page-state'`、`systemAudioVerified: false`，`/api/caps` 的 `silenceCheck` 为 `page-state-only`。**这不是 macOS 系统输出音量/音频会话采样，不能表述为“已确认系统静音”或“无重叠音频证据”。** 真实 Mac 上仍需听感或录音确认切换不重叠；Windows 仍保留系统默认输出探针。
- 页面自身的暂停图标、进度读回、首播点击等已由现有自动化/模拟覆盖，但真实 Mac 上的 Chrome 启动、CDP 管道、官网登录、官网按钮命中、真实播放和扬声器出声均未验证。

## 4. 本机可复现验证（Windows，非 Mac 真机）

以下仅证明脚本、纯逻辑和模拟路径，不是 macOS 真机验收：

- 全量 `npm test`（Windows 本机，2026-12-17）：**165 项全部通过，0 失败、0 跳过**；包含新增的 macOS 启动/脚本/路径/静音标签/退出清理/页面状态静音确认测试，以及原有 Windows 双 Chrome、QQ/网易云适配器、接口和 UI 回归。
- `node --test tests/mac-start.test.js`：检查三个 macOS 入口 LF/无 BOM/Shell 语法、Node 缺失与版本过低中文报错、Node 入口分发（服务/登录）、Chrome 通用路径与 `~/Applications` 候选、Chrome 优先于 Edge、`start-chrome-login.command` 复用登录入口；使用本机 Git Bash 的 POSIX `sh` 运行脚本，不是 mac 真机 `Terminal.app`。
- `docs/MACOS.md` 的启动、配置、退出、重开步骤已按同一实现核对。
- 未验证：真实 Mac 上的 `Terminal.app`/Finder 双击、`--no-startup-window` + 后台目标焦点、Chrome CDP 管道、首次登录扫码与重启沿用、防火墙提示、SIGHUP 清理、页面自动播放/官方点击、真实扬声器输出与切源静音。

## 5. 真实 Mac 最短验收清单

前提：一台可用的 Mac（Apple Silicon 或 Intel 均可）；已安装 Node.js 18+ 与 Google Chrome；手机与 Mac 连同一个 Wi-Fi。不需要安装 Edge、QQ 音乐/网易云音乐 Mac 客户端或 Windows 驱动。

1. 取得代码后确认脚本为 LF 且可执行（`git ls-files -s start.sh start.command start-chrome-login.command` 应含 `100755`；若拷贝后权限丢失执行 `chmod +x start.command start.sh start-chrome-login.command`）。
2. 在访达双击 `start.command`（或终端 `./start.sh`）；若首屏报 Node 缺失/过低，按提示安装/升级 Node 18+ 后重试。记录窗口打印的局域网地址与配对码；遇到 macOS 防火墙/本地网络询问时允许 node 接收连接。
3. 手机打开该地址并输入配对码；确认两个专用 Chrome 窗口分别打开网易云音乐与 QQ 音乐官网并可见。首次使用在电脑端两个官网分别登录扫码；确认 `~/Library/Application Support/lan-music-remote/` 下出现 `chrome-netease`、`chrome-qq`，且没有改动日常 Chrome 配置。
4. 输入 `q` 回车退出（再试一次 Ctrl+C 或直接关闭终端窗口）：确认两个本项目 Chrome 窗口关闭、无残留项目进程、日常 Chrome 未受影响、配置目录保留。重新启动并确认两站仍为已登录；关闭其中一个专用窗口后分别试 `r` 重开与手机对应 Tab 的“重开窗口”，确认只重开该站且不会自动播放旧曲。
5. 重新登录：双击 `start-chrome-login.command`（或 `./start.sh --login`），确认两个普通可见窗口使用同一配置打开；按 Ctrl+C 或关闭终端后只关闭这两个登录窗口。
6. 前台观察：在 macOS 菜单栏/终端记录启动、`r` 重开、手机重开前后当前应用；记录现有后台打开路径是否保持前台不变。此项为未验证焦点行为，失败请如实记录，不要用辅助功能/全局权限补丁掩盖。
7. 播控与出声：在手机点两站免费可播歌曲，验证首播、暂停/续播、切歌、拖动进度、播放模式和音量；双向切换音源时用耳朵或录音确认旧音源先停、新音源后响且无重叠（macOS 当前只做网页状态确认，没有系统输出采样）。记录 macOS 版本、Chrome 与 Node 版本、芯片架构及各项结果。
