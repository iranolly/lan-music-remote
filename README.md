# 局域网音乐遥控

> **状态：开发中，未发布正式版本。** 这是一份公开源码快照，不包含安装包、APK、签名密钥、
> 配对码/令牌、个人设置或测试附件。Windows 本机网页做过有限实测；整单播放、待播队列、
> 真实手机和真实 Mac 仍未完成或未验证。

在 Windows 或 Mac 上运行一个 Node.js 小程序，手机用同一个 Wi-Fi 打开网页或用安卓 App，
查看电脑上 QQ 音乐 / 网易云音乐官方客户端正在播放的歌曲，并按平台能力遥控播放。
声音只从电脑上的官方客户端发出，不转播、不下载、不做云服务。

## 当前实测范围（Windows 本机）

- Windows 11 本机网页（Edge）：配对、QQ 音乐的当前歌曲/歌手/播放状态/时间、播放/暂停/
  上一首/下一首。控制走 Windows 系统媒体会话（SMTC）。
- 两家官方公开歌单搜索、歌单详情；也支持粘贴官方公开分享链接打开单张歌单（不需要登录）。
  公开搜索不保证搜齐所有公开歌单。
- 安卓 App 只在 Pixel 5 / Android 14 模拟器里安装验证过；**没有连接真实手机**。
- 网易云只读显示状态；只有客户端真的注册了系统媒体会话时才启用播放控制。本机暂停时没有
  会话，所以这条条件控制路径**未实测**。
- macOS 只有代码和命令级单元测试，**没有在真实 Mac 上验证**。

## 未完成 / 未验证

- **整单播放**：Windows 两家都没有找到不点击界面、不抢焦点的公开入口；网易云协议能播但会
  显示客户端窗口。macOS 只在检测到 URL Scheme 时尝试，未实测。
- **待播队列（当前播放列表）**：两家都没有公开的队列读写接口。界面会提示不可用，不会用
  自建列表冒充原生队列。
- **真实手机 / 真实 Mac**：安卓只测过模拟器；macOS 没有测试机，不算验收通过。
- 其它未完成项：QQ 拖动进度（接口返回成功但位置不变）、播放模式切换、账号歌单读取
  （需要登录会话或官方授权，本项目不读取会话）。

## 从源码运行

需要 Node.js 18 以上；不需要数据库或其它服务。

### Windows

Windows 依赖 `pc-driver/mc.exe`（只读窗口枚举/音频电平工具）。这个可执行文件不提交到仓库，
第一次运行前先构建：

```bat
pc-driver\build.cmd
```

需要 Windows 自带的 .NET Framework 4 C# 编译器。然后双击 `start.cmd`，或在命令行运行：

```bat
node server\index.js
```

窗口会显示局域网地址和 6 位配对码，例如：

```text
电脑访问: http://192.168.0.125:8787/
手机访问: http://192.168.0.125:8787/  （同一 Wi-Fi）
配对码: 123456
```

实际地址以窗口显示为准；配对码首次启动时生成，保存在本机 `.pair-code`，不会提交到仓库。
手机浏览器打开“手机访问”地址，输入配对码即可。第一次运行 Windows 可能弹防火墙询问：
选择“允许访问”，只勾选专用网络。也可以右键以管理员身份运行一次 `allow-firewall.cmd`
（只给本程序加 8787 入站、仅专用网络）。

换网络后地址可能变化：在项目根目录建 `server-config.json`，写 `{ "host": "192.168.0.125" }`
可固定；或用环境变量 `BIND_HOST`。

### macOS

安装官方 QQ 音乐 Mac / 网易云音乐 Mac，然后运行 `./start.sh`（没有执行权限时先
`chmod +x start.sh`），或在访达里双击 `start.command`。macOS 只做客户端运行检测和
URL Scheme 歌单入口，不显示歌名/播放状态，也不提供普通播放控制；而且还没有真机验证。

### 安卓

仓库不含 APK。构建需要 Android SDK（build-tools 34、platform 34）、JDK 21 和 Python，
并设置签名口令：

```bash
export ANDROID_HOME=/path/to/android-sdk
export JAVA_HOME=/path/to/jdk-21
export STORE_PASS='本机签名口令'
cd android
./build.sh
```

输出为 `android/LanMusicRemote.apk`。`keystore.jks`、`*.apk` 和 `*.idsig` 都不提交。

## 测试

```bash
npm test
```

包含 Windows/macOS 适配层、公开歌单解析和 Windows 打包清单的单元测试，不启动播放器、
模拟器或虚拟机。打包检查：

```bash
npm run pack:windows -- -OutFile <输出.zip>
npm run check:windows-package -- <解压目录>
```

打包脚本会在缺少 `pc-driver/mc.exe` 时先调用 `pc-driver/build.cmd`。检查只核对文件清单和
常见私密/测试产物，不等于功能验收。

## 安全与隐私边界

- 服务只监听一个局域网 IPv4 地址，不监听公网；`/api` 需要配对码换来的随机令牌，配对码错误
  尝试有频率限制。
- 不读取、不上传账号、密码、Cookie、登录会话；不修改音乐软件的安全设置。
- 不模拟鼠标、不点击客户端窗口、不抢焦点、不发送普通键盘按键。Windows QQ 控制只走系统媒体
  会话；macOS 只用官方 URL Scheme + `open -g`。
- 不登录私人账号、不绕过登录/付费/内容权限/平台反爬或验证。
- 本仓库不包含 `.pair-code`、`.tokens.json`、`server-config.json`、签名密钥、安装包、
  安卓构建产物或测试附件。

## 目录

- `server/index.js` 本机服务（配对、接口、公开歌单）
- `server/platform/` 按系统分开的播放器控制（Windows / macOS / 其它）
- `public/` 手机网页（安卓 App 里也是这套）
- `pc-driver/` 只读桌面状态工具源码（`Driver.cs`、`Audio.cs`、`smtc.ps1`、`build.cmd`）
- `android/` 安卓工程与构建脚本（不含 APK/签名库）
- `docs/` 设计、能力边界、实测记录、macOS 说明、公开歌单说明
- `tests/` 可公开运行的单元测试
- `packaging/`、`tools/` Windows 打包清单与检查脚本

## 文档

- `docs/DESIGN.md` 设计、能力边界、验收清单
- `docs/TESTLOG.md` 实测记录与证据
- `docs/MACOS.md` macOS 公开入口、实现边界与真机验收清单
- `docs/SUPPLEMENT-2026-12-13.md` 网易云控制与账号歌单的补充结论
- `docs/PUBLIC-PLAYLISTS-2026-12-14.md` 公开歌单/分享链接的边界与测试
- `docs/NETEASE-FOREGROUND-2026-12-13.md` 网易云前台/后台实验记录

## 版权

仓库暂未附带开源许可证，也不代表可以任意再分发；代码和文档版权归作者所有，保留所有权利。
