# 版本管理与发布规范

本文件是 `lan-music-remote` 的版本号、热更新边界和发版约定；代码、测试、打包和更新检查都以这里为准。

## 1. 两个版本号

| 名称 | 唯一来源 | 何时变化 | 用途 |
| --- | --- | --- | --- |
| 电脑端 / 网页版本 `X.Y.Z` | `package.json` 的 `version` | 每次对外发布都要提升 | 电脑端 `/api/update` 比较 GitHub 最新 Release 标签；Windows 打包入口、Release 标签也使用它 |
| 安卓壳版本 `A.B.C` | `android/AndroidManifest.xml` 的 `versionName` 和 `versionCode` | 只有 `android/` 原生壳改动才提升 | 安卓 App 自身版本；`versionCode = A*100 + B*10 + C` |

约定：

- Git 标签统一为 `vX.Y.Z`（电脑端版本），GitHub Release 永远是最新电脑端版本；电脑端更新检查读取 `releases/latest` 的标签。
- 把代码或文档提交、推送到 `main` 只表示进入源码主线，不等于发布；不要因此修改 `package.json` 或安卓版本号。只有执行正式发布流程时才按本节提升版本、打标签并创建 Release。
- `packaging/windows-files.json` 的 `entry` 必须是 `lan-music-remote-X.Y.Z`；Windows 包名为 `lan-music-remote-X.Y.Z-windows.zip`。
- 安卓壳版本必须满足 `A.B.C <= X.Y.Z`，可以滞后于电脑端版本；`versionCode` 必须严格等于安卓壳版本按 `主×100 + 次×10 + 修订` 算出的值。
- 纯前端 / 电脑端发布（只改 `public/`、`server/`、脚本、文档或 Windows 打包内容）**不修改** `android/AndroidManifest.xml`，也**不构建、不上传 APK**。
- 包含安卓原生改动的发布（`android/java/**`、`android/res/**`、`AndroidManifest.xml` 非版本字段、WebView/更新检查/安装桥接等）：把安卓 `versionName` 调到与本次电脑端版本 `X.Y.Z` 相同，`versionCode` 按公式重算，并上传 `lan-music-remote-X.Y.Z-android.apk`。APK 文件名里的版本必须等于 APK 内的 `versionName`，也必须等于该 Release 标签版本。
- 同一版本号的 tag/Release 一旦发布不得复用；本地 `release/` 已有同版本产物时，先确认是否未发布的旧打包，再重新出包，不能覆盖已发布产物。
- 当前 `npm test` 与 `npm run preflight:release` 会按以上规则校验：电脑端版本、安卓壳版本格式/公式/不高于电脑端版本、Windows 打包入口一致。

## 2. 热更新边界

- **已支持热更新**：手机播放界面（歌词、队列、歌单、音量等）全部由电脑端 `public/` 提供。WebView 设置 `LOAD_NO_CACHE`，静态文件返回 `Cache-Control: no-cache`；修改前端后只需发布电脑端，手机重新打开/重连即加载新版。手机页面回到前台时请求 `/api/health`，成功读到版本变化才自动 `location.reload()`，检查失败静默保留当前页面。
- **必须发 APK**：连接首页、原生更新检查/下载/安装、WebView 权限与 JS 桥接等原生壳逻辑。改动这些必须提升安卓壳版本并重新签名安装；Android 不允许普通 App 静默自行安装，仍需系统安装确认。
- 原生壳保持稳定、可变界面放 `public/`；不要把前端逻辑做进 APK。

## 3. 更新检查约定

- **电脑端**：`server/update-check.js` 请求 GitHub `releases/latest`，标签版本高于 `package.json` 时提示；失败静默。
- **安卓 App**：拿当前安装包的 `versionName` 与 GitHub 最近发布里的 APK 资源比较：
  - 有网络且 API 可用时：请求 `releases?per_page=30`，跳过 draft/prerelease，以及没有 `lan-music-remote-<版本>-android.apk` 的纯前端版本，选择版本最高的 APK。
  - `api.github.com` 不可用或限流时：读取 `releases.atom` 的最近发布，按版本从高到低对 `releases/download/<tag>/lan-music-remote-<tagVersion>-android.apk` 发 `HEAD`，只选真实存在（2xx）的 APK；404/410 视为该版本没有 APK 并跳过。
  - 只有找到的 APK 版本高于当前 `versionName` 才显示“发现新版本”和“更新”；网络/接口失败静默，不显示错误、不弹提示；启动、回到前台、网络恢复时重试（成功 10 分钟冷却，失败 60 秒/网络恢复后可重试）。
- 因此：纯前端 / 电脑端版本不带 APK 时，安卓端不会提示更新 App；带 APK 的原生版本发布后，旧 App 会跳过中间没有 APK 的版本，直接提示最新的带 APK 版本。
- 兼容过渡：1.4.0/1.4.1 的旧客户端只认“最新 Release 标签同名 APK”（`lan-music-remote-X.Y.Z-android.apk`），所以 **1.4.2 必须包含签名 APK 1.4.2**；从 1.4.2 起新客户端按上面的规则扫描最近 Release。API 路径最多看最近 30 个 Release，Atom 兜底通常只包含最近 10 个 Release；两次带 APK 的发布之间不要积压太多纯前端版本（建议不超过 8 个），否则旧客户端可能看不到更早的 APK，此时请直接在下一个版本顺带发布对齐版本号的 APK 或在发布说明里提示手动安装。

## 4. 发版步骤

1. 判断改动类型：只改电脑端/前端，或改了安卓原生壳；按第 1 节更新 `package.json`、`packaging/windows-files.json`，必要时更新 `android/AndroidManifest.xml`。
2. 确认 `release/` 里没有同电脑端版本产物，然后运行 `npm run preflight:release`（需联网），得到 `RELEASE_VERSION_OK X.Y.Z`；远端已有同版本 tag/Release 时必须换新版本号。
3. 运行 `npm test` 全绿。
4. 打包 Windows：`npm run pack:windows -- -OutFile release/lan-music-remote-X.Y.Z-windows.zip`，并用 `npm run check:windows-package -- <解压目录>` 检查。
5. 若本次包含安卓原生改动：在 `android/` 目录用原签名库构建 APK（需要 `ANDROID_HOME`、`JAVA_HOME`、`KEYSTORE`、`STORE_PASS`）：

   ```bash
   cd android
   KEYSTORE=/path/to/keystore.jks STORE_PASS=... ANDROID_HOME=... JAVA_HOME=... bash build.sh
   ```

   构建脚本要求已有签名库，不会自动生成新密钥。把产物复制为 `release/lan-music-remote-X.Y.Z-android.apk`，用 `aapt2 dump badging` 核对 `versionName=X.Y.Z`、`versionCode`，用 `apksigner verify --print-certs` 核对与上一版证书 SHA-256 相同。
6. 在 `release/` 生成 `SHA256SUMS-X.Y.Z.txt`（包含 Windows zip；有 APK 时也包含 APK），格式为 `sha256sum` 可校验的 `<hash> *<文件名>`。
7. 提交代码并打标签 `vX.Y.Z`，创建 GitHub Release，上传 Windows zip、本次有构建时的 APK、`SHA256SUMS-X.Y.Z.txt`，发布说明里写清本次是否包含安卓原生更新（建议列出 APK 版本号）。
8. 只改前端的版本：下一次发布继续提升电脑端版本，安卓清单不变，不上传 APK；等下次原生改动时再让安卓壳版本与电脑端版本对齐。

## 5. 签名与密钥

- 签名密钥和口令只保存在仓库外的签名目录（本机在项目上级目录 `../lan-music-remote-signing/`），不提交、不复制进仓库、不写进文档/日志/聊天记录。
- 构建只通过环境变量 `KEYSTORE`、`STORE_PASS`（以及可选的 `KEY_PASS`）传入；`android/keystore.jks` 已被 `.gitignore` 忽略，不得打包进任何发布物。
- 所有安卓版本必须继续使用同一把签名密钥；换密钥会导致已安装用户无法覆盖安装，只能卸载重装。
- 不要把口令写进命令行历史或测试脚本；构建日志只保留签名证书摘要，不输出口令。
