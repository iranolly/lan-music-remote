# 原唱 / 伴唱切换路径探索（2026-12-30）

> 调研与隔离探测记录，未改产品代码，未在真实登录窗口切歌。
> 2026-12-31 更新：用户明确不要“伴奏版音源”方案（下文路径 1 只留作记录）；已用专用配置副本对路径 2（页面/标签页音频采集 + 本地 DSP）做了隔离真机验证，结果见“六、2026-12-31 隔离验证”。

## 结论

1. **平台伴奏版曲目切换（纯网页路径，推荐先验证）**：QQ/网易云目录里本身有可当普通歌曲播放的伴奏版。手机加“伴唱”按钮，后端按当前曲目匹配伴奏版并切过去续播，再点切回原唱。不装新软件、不碰音频链路。限制：不是每首歌都有，时长/前奏可能差 1–4 秒，切歌有短暂中断。
2. **网页内 Web Audio 实时消音（任意歌可用，但音质是“消音伴奏”）**：在专用 Chrome 页面里接管播放器输出，插入原唱/伴唱混合。两站接入点都已查明；中置消除会连带削掉中央低音，真实歌曲残留混响，做不到官方声伴分离的音质。
3. **换到带原生伴唱的音源（质量最好，代价最大）**：QQ 音乐桌面客户端有官方“伴唱”，但要装客户端、需超级会员、只覆盖部分“伴唱”歌曲，并且要用 UIA 操作桌面窗口，和当前“只操作专用 Chrome 页面、不操作其他应用”的边界冲突。
4. 不建议：上传歌曲到第三方分离服务；系统级键鼠/全局自动化其他软件。

## 一、现状核实

| 位置 | 原唱/伴唱能力 | 证据 |
|---|---|---|
| QQ 音乐网页播放器 | 无原生伴唱开关 | 2025-12-28 拉取的现代播放器 JS（player/common/Page chunks）没有“伴唱/原唱/纯人声/人声分离”字符串；只有旧枚举 `Accompaniment=15`，播放器 UI 未使用 |
| 网易云网页播放器 | 无 | 2025-12-19 拉取的 ne-core/ne-frame 无相关字符串；播放链路是 MSE + `<audio>`（blob 地址） |
| QQ 音乐 PC 客户端 | 有“伴唱”（2024 版起，PC 21.21+） | 公开报道：原唱/纯人声/纯伴奏可切，可调人声与伴奏比例；每首 30 秒试用，完整需超级会员；入口在歌曲详情页“伴”。PC 仅部分“伴唱”歌曲支持；移动/鸿蒙版宣称全曲库 |
| 网易云 PC / 网页 | 无原生伴唱；移动端（2025-02）有“人声比例调节” | 优设文章截图是手机 App；2025-09 对比文称网易云不支持伴唱 |
| 本机 | 网易云 PC 3.1.45 已安装；未找到 QQ 音乐桌面客户端（仅残留 AppData 配置） | 注册表 App Paths / 安装目录 |

## 二、路径 1：平台伴奏版曲目切换

### 目录探测（公开搜索接口，无需登录）

- **QQ**：搜“歌名 伴奏”，结果里伴奏类版本带 `version === 8`（UGC/K歌类标识，混有翻唱、合唱、消音版，需过滤）。
  - 16 首华语热歌样本中 **11 首**找到“署名原唱 + 标题含伴奏 + 非升/降调/钢琴/翻唱等 + 与原曲时长差 ≤4s”的版本：
    晴天 (KTV版伴奏)—周杰伦 269s（原 269s）、稻香 (原版伴奏)—周杰伦 223s（原 223s）、体面 (伴奏)—于文文 282s（原 282s）、演员 (伴奏)—薛之谦 261s（原 261s）、七里香 (KTV版伴奏)—周杰伦 297s（原 299s）、青花瓷 (伴奏)—周杰伦 241s（原 239s）、起风了 (伴奏)—买辣椒也用券 328s（原 325s）、后来 (MV版伴奏)—刘若英 337s（原 341s）、最炫民族风 (伴奏)—凤凰传奇 266s（原 263s）、平凡之路 (伴奏)—朴树 301s（原 302s）、凉凉 (伴奏)—杨宗纬 333s（原 330s）。
  - 不搜“伴奏”的普通搜索里，`version=8` 每页 30 条只有 0–2 条，必须专门搜。
  - 曲目信息自带 `ksong` 字段（全民K歌关联 id/mid），但不能直接取伴奏音频。
- **网易云**：搜“歌名 伴奏”能搜到不少伴奏上传，但多为翻唱/改编/时长不符。
  - 署名原唱且同长的例子：起风了 (伴奏)—买辣椒也用券 326s（原 325s）、后来 (伴奏)—刘若英 341s（原 341s）。
  - 其余样本（晴天、青花瓷、稻香、七里香、孤勇者等）首页没有原唱官方伴奏。
  - 连续请求会触发“操作频繁”限流（本次探测 16 次连查后全部限流）。
- **未验证**：登录后的 QQ/网易云账号在网页播放器里能否播放这些伴奏版（权限/付费/VIP）；切过去再切回的实际听感和对齐。

### 实现要点

- 匹配：用当前曲目歌名 + 歌手搜“歌名 伴奏”；QQ 过滤 `version===8`，两站都剔除“升调/降调/变速/钢琴/吉他/翻唱/合唱/片段”等；同歌手优先，|时长差| ≤2s 优先（≤4s 次之）；结果按曲目缓存。
- 切换：记录当前曲目、位置、播放状态和队列快照（复用现有 QQ 队列备份恢复、网易云队列替换恢复逻辑）；播伴奏版并从对齐位置续播（先按原位置）；再点切回原曲同位续播；切歌/退出伴唱时自动回原曲。
- 队列/界面：伴奏版不进入可见队列（或临时替换当前项并恢复）；歌词继续用原曲歌词；状态增加 `accompaniment: { available, active, matchedId, offset }`；无匹配返回 `no-accompaniment` 并保持原唱。
- 风险：切歌中断 1–3 秒；版本结构不一致导致错位；伴奏版可能无权限播放；QQ `version=8` 混入 UGC 翻唱；网易云搜索限流。

## 三、路径 2：网页内 Web Audio 实时消音 / 声伴混合

### 接入点

- **QQ**：现代播放器加载 `https://y.qq.com/lib/commercial/h5/qma/qma.js`，使用 `AudioContext` + `AudioWorkletNode`，最终接到 `.destination`。可在页面加载前用 CDP `Page.addScriptToEvaluateOnNewDocument` 包住 `AudioContext` / `AudioNode.prototype.connect`，把接到 destination 的链路插入自建处理节点；由服务经 CDP 控制开关与比例。
- **网易云**：`MediaSource` + `<audio>`，`src` 是 `URL.createObjectURL` 的 blob（同源），可用 `createMediaElementSource(audioEl)` 接入后再插入处理节点（需处理元素重建/换源）。
- 不需要 Chrome 扩展。实测 Chrome 159 的 `chrome.tabCapture.getMediaStreamId`（扩展经 CDP `Extensions.loadUnpacked` 加载）会报 `Extension has not been invoked for the current page (see activeTab permission)` —— 需要用户手势/activeTab，不适合手机一键触发。

### 中置消除合成测试（OfflineAudioContext）

输入：中央 1kHz 当“人声”，左 220Hz / 右 330Hz 当伴奏，中央 80Hz 当“贝斯”。

| 模式 | 80Hz | 220Hz | 330Hz | 1000Hz |
|---|---|---|---|---|
| 原声（左声道） | -16.5 dB | -16.5 dB | — | -16.5 dB |
| 直接 L−R | -120 dB | -16.5 dB | -16.5 dB | -120 dB |
| L−R 高通 150Hz + 保留中央低频 | -15.2 dB | -16.9 dB | -14.6 dB | -49.4 dB |

结论：中置消除能去掉中央人声，但会一起削掉中央低音；保留低频后 1kHz 约降 33 dB。真实歌曲人声有混响/和声/立体声处理，消不干净；单声道歌无法处理。这属于“消音伴奏”，不是官方声伴分离。

### 若要接近官方“伴唱”质量

需上 AI 声伴分离（本地模型，如 MDX-Net / BS-Roformer / Demucs 系 ONNX）。实时流式需要 GPU（本机 RTX 3090 可行，普通用户机器不保证）；离线按曲生成后缓存可降低实时压力，但要解决与网页播放器的同步/音频来源。TME 启明星“音乐分离”云服务是 QQ 伴唱同源技术，但需要 appid/appkey 商务接入并上传音频（成本/合规门槛）。

## 四、路径 3：换到带原生伴唱的音源

| 选项 | 能力 | 代价 / 冲突 |
|---|---|---|
| QQ 音乐 Windows 客户端 | 原唱 / 纯人声 / 纯伴奏 + 比例 | 装客户端 + 登录；30 秒试用 / 超级会员；仅部分“伴唱”歌曲；需 UIA 操作桌面客户端，与当前“不操作其他应用”边界冲突；旧记录中 UIA Invoke 对 QQ 客户端控件无效/不稳；Mac 版是否支持未确认 |
| 全民K歌 PC 客户端 | 演唱页原生“原唱”开关（KTV 专用伴奏轨） | 另一套曲库/账号/录制流程；同样要 UIA；海外 IP 原唱受限 |
| 网易云 PC 3.1.45 | 未发现原生伴唱 | 不能作为桌面路径 |
| TME 启明星音乐分离 API | 官方声伴分离 | 需申请 appid/appkey；上传音频、费用、合规 |

## 五、2026-12-31 隔离验证（路径 2，真机 Chrome 159，Win11）

环境：系统主音量已设为 1%（scalar 0.01）。验证使用专用 Chrome 配置的**临时副本**（`tmp/verify-profiles/netease`、`qq`），不碰正式配置；真实 Chrome 159，经 CDP 连接。

### 1. 网易云：页面内直接接管 `<audio>` 不可行（已实测失败）

- 网页播放器实际是 `<audio>` 直接加载跨域 CDN 地址（`https://m804.music.126.net/...`，无 CORS 响应头）。
- `AudioContext.createMediaElementSource(audio)` 接入后：播放位置照常前进，但 Web Audio 输出全为 0，系统音频探针也读不到该进程的声音峰值 —— **会把声音变成静音**。
- `audio.captureStream()` 直接抛 `SecurityError: Cannot capture from element with cross-origin data`。
- 结论：网易云不能走“页面内 Web Audio 接管媒体元素”，必须走标签页级采集。

### 2. 标签页音频采集：可行（网易云真机全链路验证通过）

做法：本地 MV3 扩展（`tabCapture` + `offscreen` + 隐藏的 `action`）经 CDP 注入浏览器：

1. `Extensions.loadUnpacked({ path })` 加载扩展；
2. `Target.getTargets({ filter: [{ type: 'tab' }] })` 取到标签页级 targetId（普通 `getTargets` 不返回 `tab`，必须带 filter）；
3. `Extensions.triggerAction({ id, targetId: tabTargetId })` 触发扩展 action（等效用户点击，授予 activeTab，**不需要任何键鼠/前台操作**）；
4. 扩展 service worker 调 `chrome.tabCapture.getMediaStreamId({ targetTabId })`，offscreen 文档用 `getUserMedia` 拿到标签页音频流；
5. offscreen AudioContext：`MediaStreamSource → dry/wet 混合 → destination`，由 service worker 消息切换模式。

不带 `triggerAction` 直接调 `getMediaStreamId` 会报 `Extension has not been invoked for the current page (see activeTab permission)`（service worker 和扩展页两种调用都试过，`host_permissions` 也不解决）。

实测（网易云真实页面，播放《起风了》买辣椒也用券）：

- `triggerAction` → `startCapture` 返回 `{ ok: true, tracks: 1, state: 'running' }`；播放位置持续推进（3s→5s→56s），切模式不打断播放；
- 系统音频探针（`pc-driver/mc.exe audio`）在采集期间仍读到 Chrome 进程峰值 0.22–0.30 → 声音经扩展输出，人能听到；
- 采集到的 RMS 示例：原声模式 `inL=0.077 inR=0.066 outRms=0.064`；切到伴唱模式（湿声）`outRms=0.079`，干湿增益按预期切换；
- 用 `MediaRecorder` 在 offscreen 里同时录了 45–53 秒原声与湿声，转成 mp3 供人工听感验收：`tmp/ktv-samples/qifengle-original.mp3`、`tmp/ktv-samples/qifengle-accompaniment.mp3`（湿声 = `highpass(L−R, 150Hz) + 0.7×lowpass((L+R)/2, 150Hz)`，保留低频）。

### 3. QQ 音乐：链路验证到注入点，播放验证被登录挡住

- **登录已失效**：正式的 `chrome-qq` 专用配置和副本里 `loggedIn=false`（页面显示“登录”），当前无法播放 QQ 曲目；需要用户在专用窗口重新扫码登录后才能补 QQ 真机播放验证。
- 已确认的部分：QQ 现代播放器（QMA）用 `AudioContext`，页面加载前注入 `AudioNode.prototype.connect` 钩子，能截到 `masterGain → destination` 并插入自建节点（`state: running`，无报错）；`/lib/commercial/h5/qma/qma.js` 里也是 `masterGain.connect(ctx.destination)`。
- 标签页采集本身与站点无关（网易云已验证），QQ 登录恢复后应走同一套扩展采集；仍需真机确认 QQ 页面 + 该账号能否播放、采集后声音是否正常。

### 4. 未验证 / 风险

- 只验证了 Windows + Chrome 159；macOS 的扩展加载/`tabCapture` 未测。
- 未测页面刷新/跳转后 activeTab 与采集流是否保持（产品里需要在 `reload`/换源/重开窗口后按需重新 `triggerAction` + 重新开始采集）。
- 湿声只是中置消除（保留低频），能压掉中央人声，但会有残留混响/和声、中央乐器/军鼓变薄；是否达到可用的“伴唱”听感需要用户听 `tmp/ktv-samples` 两个 mp3 判断；要明显更好需要本机 AI 声伴分离（本机有 RTX 3090，可另做原型验证时延与音质）。
- 未测长时间运行、内存/CPU 占用与歌词/进度显示延迟。
- 验证脚本在 `tmp/verify-*.js`、扩展在 `tmp/explore-ext/`（均未进入产品代码）。

### 4.1 QQ 侧补验证（2026-12-31 00:47，登录后）

- 用户重新登录 QQ 专用配置后，用其副本 `tmp/verify-profiles/qq2` 验证：`adapter.start` 后 `loggedIn=true`；页面自动续播《说谎》（林宥嘉，264s）。
- 同一套扩展链路：`Extensions.loadUnpacked` → `Target.getTargets({filter:[{type:'tab'}]})` → `Extensions.triggerAction` → `startCapture` 返回 `{ok:true, tracks:1, state:'running'}`。
- 播放位置持续推进（4.7s→8.0s→9.0s），系统音频探针读到 Chrome 进程峰值 0.006–0.031；扩展侧测量到原始音频 RMS（inL/inR 约 0.002–0.014，随歌曲段变化）；`setMode('accompaniment')` 后 `outRms` 变为湿声、`dryGain=0/wetGain=1`，`outRms=0.01259`，OS 峰值仍在 → QQ 标签页采集 + 干湿切换跑通。
- 备注：验证脚本里直接调用 `qqWeb.select(mid, {officialPromptClick:true})` 未带队列上下文，返回 `queue-required`；因此本次只验证“采集 + 混音 + 当前曲播放”，QQ 选歌/队列仍依赖产品现有接口（未在本次改动）。

### 5. Web Audio 参数对比样本（2026-12-31，v2）

- 源：重新采集的 12 秒原声 `tmp/ktv-samples/source-12s.wav`（《起风了》45–57 秒，经标签页采集）。
- 用 OfflineAudioContext 按产品同一套 Web Audio 节点（Biquad Q=0.7071 + Gain）离线渲染 14 个变体，全部归一到原声 RMS，脚本 `tmp/render-ktv-variants.js`。
- 参数族：低切 20/80/120/150/200Hz + 低频回补 0.4/0.7/1.0；人声频段（120–4500Hz）回补 mid 0.15/0.30/0.45；高频（>4500Hz）回补 0.25；立体声中置衰减 k=0.65/0.85（含/不含低频回补）。
- 输出：`tmp/ktv-samples/v2/*.mp3`、`params.md`（参数/增益/峰值表）、`index.html`（可直接浏览器试听对比页）。
- 待用户听完后选定参数组，再决定是否内置到产品。


## 六、建议下一步（2026-12-31 更新）

1. 用户已否掉路径 1（伴奏版音源），不再做匹配伴奏曲目切换。
2. 路径 2 的采集与干湿切换已跑通；先请用户听 `tmp/ktv-samples/qifengle-original.mp3` 与 `qifengle-accompaniment.mp3`，判断中置消除的“消音伴奏”是否够用。
3. 若够用：把扩展采集 + offscreen DSP 接入产品（专用 Chrome 用 CDP `Extensions.loadUnpacked` 加载随包扩展，点“伴唱”时 `triggerAction` + `getMediaStreamId` 开始采集，切换模式/比例；处理 re-open/reload/换源后的重建）。
4. 若不够用：在本机（RTX 3090）做 AI 声伴分离原型，量时延/资源/音质，再定是否内置到产品（普通用户机器未必有 GPU，需评估降级）。
5. QQ 侧等专用窗口重新登录后补真机验证（同一套标签页采集，不依赖 QMA 内部实现；QMA 注入钩子也已确认可拦截）。
6. 路径 3 除非愿意恢复桌面客户端自动化边界并承担超级会员，否则不建议。

## 附：探测脚本（tmp/，本地一次性）

- `tmp/probe-accompaniment-search.js`、`tmp/probe-accompaniment-search-qq.js`：两站“歌名 伴奏”搜索
- `tmp/probe-qq-version8.js`、`tmp/probe-accompaniment-hitrate.js`：QQ `version=8` 与命中率
- `tmp/probe-qq-ksong.js`：QQ `ksong` 字段
- `tmp/probe-center-cancel.js`：OfflineAudioContext 合成测试
- `tmp/probe-tabcapture-poc.js`、`tmp/probe-tabcapture-extpage.js`、`tmp/probe-tabcapture-trigger.js`：tabCapture 权限/triggerAction 验证
- `tmp/explore-ext/`：验证用 MV3 扩展（tabCapture + offscreen DSP + 录制）
- `tmp/verify-cdp.js`、`tmp/verify-ne-tabcapture.js`、`tmp/verify-ne-sample.js`、`tmp/ktv-hook.js`、`tmp/verify-qq-step2.js`：隔离真机验证脚本
- `tmp/ktv-samples/qifengle-original.mp3`、`qifengle-accompaniment.mp3`：人工听感对比样本（8 秒）
- `tmp/explore-uisdc-netease.jpg`：网易云“人声比例调节”为移动端截图
- `tmp/set-volume.ps1`：系统音量设置（已把主音量设为 1%）

## 七、产品化落地（2026-12-31）

用户选定 a2（`lowCut 80Hz, bassGain 1.0`）后，已把采集与混音接入产品主代码：

- 扩展：`extension/ktv/`（MV3，`tabCapture` + `offscreen` + `tabs`；无 `host_permissions`，不向播放页注入脚本）。service worker 只在本机服务经 CDP `Extensions.triggerAction` 触发后运行，按来源域名找到专用窗口标签页取流；offscreen 用 a2 参数和补偿增益 1.203 实时合成伴唱并输出到系统默认设备。
- 服务端：`server/karaoke.js` 管理每来源的扩展加载/触发/采集/停止与状态；`server/platform/qq-web-cdp.js` 增加 `Extensions.loadUnpacked` / `triggerAction` / `evaluateInTarget` / `Page.enable` + `Page.frameNavigated` 订阅；`server/index.js` 新增 `POST /api/karaoke`、`/api/state.karaoke`、`/api/caps.karaoke`；`server/chrome-service.js` 负责官网暂停/续播重启和失败回滚。
- 前端：`public/index.html` + `style.css` + `app.js` 在歌词栏上方（歌名与作者之间）加入紧凑的原唱/伴唱图标按钮（麦克风/音符，伴唱态用强调色）；仅歌词展开时滑出，收起时宽度/透明度归零并让出布局；展开时歌名列获得主要宽度；两站各自显示开关状态，失败提示并回到真实状态。

### 7.1 真机联调记录（Windows 11 + Chrome 159 + 产品 `--remote-debugging-pipe` 会话）

- 真实 Chrome（临时配置、`nonActivating` 后台窗口）加载产品扩展，分别在 `https://music.163.com/` 与 `https://y.qq.com/` 页面注入立体声测试音（左/右声道由页面 `AudioContext` 产生）：
  - 中置 1kHz（应消掉）：输入 0.1769，输出 0.00136（约 -42 dB）；
  - 中置 50Hz（应保留低频）：输入 0.1765，输出 0.2569；
  - 反相 1kHz（L=+sin, R=-sin，应保留侧信号）：输出 0.4269；
  - 停止伴唱后 offscreen 页面关闭，标签页本身仍在播放；再次开启可重新建流。两站都通过。
- 关键发现记录：
  1. **页面已在出声时新开 tabCapture 会得到静音流**：合成 Web Audio、合成 `<audio>` 和真实 QQ 页面均复现（`in=0`，标签页被静音但采集流无数据）。解决办法：采集建立后若页面正在播放，用该站官网自己的控件暂停再续播一次（等待约 250ms），之后采集流正常收到声音；若切换时页面本来就是暂停的，则直接开启采集，后续播放会自动被采集。
  2. **页面整页重载后旧 tabCapture 流仍显示 live 但不再传声**：扩展 `startForHost` 会先释放旧流并重试取新流；服务端订阅 `Page.frameNavigated`，在重载约 500ms 后自动重新采集并按需重启播放。真实 QQ 页面验证：重载后 offscreen target 更换（旧 `47A0D132` → 新 `16434FBF`），页面自动续播《说谎》，新采集输入 0.00907、输出 0.01502。
- 真实产品服务（`createChromeService` + 生产配置副本，副本验证后已删除）：
  - QQ：生产配置登录态下播放《说谎》，歌曲中途请求伴唱成功（约 2.0s，含官网暂停/续播读回）；采集输入 0.00554、输出 0.01371（采样曲目不同段落数值会有变化）；关闭伴唱后 offscreen 关闭、页面继续播放。
  - 网易云：生产配置登录态下播放《花桥》，歌曲中途请求伴唱成功（约 1.2s）；采集输入 0.01542、输出 0.00630；页面重载后通过 `/api/play` 继续播放，自动重采集输入 0.04299、输出 0.06648；关闭伴唱后 offscreen 关闭。
- 自动化：`tests/karaoke.test.js`（管理器生命周期/失败回滚/重载重采集/接口与 Chrome 服务接线）、`tests/karaoke-ui.test.js`（歌词展开才显示、真实接口切换与失败回退、切源独立、决胜屏/窄屏/横屏布局与过渡动画）。

### 7.2 仍未验证 / 注意

- macOS 的 Chrome 扩展加载与 `tabCapture` 尚未真机复验（同一套 Chrome/CDP 接口，但 `Extensions.loadUnpacked` 在 macOS 上未测）。
- 真实伴唱听感仍取决于 a2 中置消除本身（保留低频、去中置人声）；试听样本在 `tmp/ktv-samples/v2/`。系统主音量此前已设为 1%，试听时请先调大音量。
- 开启伴唱时若正在播放，会通过官网暂停/续播短暂重启一次声音（约零点几秒），可能听到一次短暂停顿；这是绕过 Chrome 上述 tabCapture 静音行为所必需。切换歌曲/重载后同理。
- 长时间开启伴唱的 CPU/内存占用未单独测量；扩展只在伴唱开启期间运行。

## 八、Service Worker 休眠导致切不回原唱（2026-12-31 修复）

### 1. 根因（真实 Chrome 探针已确认）

- MV3 扩展 service worker 空闲约 30 秒后被 Chrome 终止；开启伴唱后 offscreen 文档继续持有 tabCapture 采集流，但 SW 会休眠。
- 原关闭逻辑先 `Extensions.triggerAction` 尝试唤醒，再轮询 SW target（上限 2 秒）。实测 `Extensions.triggerAction` 不能唤醒休眠的 SW（加不加 `chrome.action.onClicked` 监听都一样），2 秒超时后返回 `stop-failed`，状态保留 `on: true`。
- 同一原因也会让 SW 休眠后的下一次「开启伴唱」在等待 SW 时超时。

### 2. 修复

- `server/karaoke.js`：关闭时不再依赖 SW。先按 `chrome-extension://<id>/offscreen.html` 在 target 列表里找到 offscreen 文档（伴唱期间它一直存活），直接在该文档调用 `self.lmrStopCapture()` 停止采集流并关闭 AudioContext，再用 `Target.closeTarget` 关闭文档；文档不存在视为采集流已随之结束。只有直接停止失败时，才唤醒 SW 走原 `self.stopCapture()` 兜底；两条路径都失败才返回 `stop-failed` 并保持 `on: true`（不假成功）。
- `server/platform/qq-web-cdp.js`：新增 `startServiceWorker`：在当前播放器页面会话发 `ServiceWorker.startWorker`（浏览器会话上该命令报 `wasn't found`，页面会话可用）。另新增 `closeTarget`。开启伴唱仍先 `triggerAction` 授予 activeTab，再 `startWorker` 唤醒休眠的 SW；失败则退回原轮询。
- `extension/ktv/offscreen.js`：暴露 `self.lmrStopCapture()` 作为直接停止入口；`sw.js` 的 `stopCapture()` 保留作兜底。

### 3. 验证

- 自动化：`tests/karaoke.test.js` 新增用例覆盖「SW 休眠后直接停 offscreen 并关闭文档」「开启时 SW 已休眠经 startWorker 唤醒」「直接停止失败唤醒 SW 兜底 / 均失败保留 on:true」「offscreen 不存在视为已停止」。
- 真实 Chrome 159（Windows 11，临时隔离配置）回归：`LMR_REAL_CHROME_IDLE=1 node --test tests/karaoke-idle-real.test.js`，网易云与 QQ 均通过：开启 → 等 40 秒（确认 SW target 已消失）→ 关闭耗时约 4ms、返回 ok、offscreen 文档关闭、页面测试音仍 running、再次开启（约 77ms）与关闭正常、`chrome.tabCapture.getCapturedTabs()` 无 active 采集。旧逻辑在该状态下会等待 2 秒超时，探针确认 `triggerAction` 在 SW 休眠后不会产生 SW target。
- 仍未验证：iMac（macOS 12.6，Chrome 150）真机与扬声器听感复验；需同步本次改动后在 iMac 运行同一 opt-in 测试，或手动「开启伴唱 → 等 40 秒以上 → 切回原唱」。

## 九、开启伴唱不再把当前曲从头重播（2026-12-31）

### 1. 原因

- 为让 Chrome 的 `tabCapture` 在标签页已播放时也能收到声音，开启伴唱会把官网播放“暂停约 250ms 再续播”（`server/chrome-service.js` 的 `restartSourceForKaraoke()`）。
- 续播原来走 `ne.act('play')` / `qqWeb.act('play', { officialPromptClick: true })`。网易云在页面未用户激活（`activated !== true`，例如整页重载后）时，`act('play')` 会回退到 `playItem('song', 当前id)` 重新走当前曲播放流程，进度回到 0；QQ 同类情况下也会走首播提示/恢复路径。iMac（Chrome 150）实测表现为开启伴唱后歌曲从头重播。

### 2. 修复

- `server/platform/netease-web.js`：新增 `resumeInPlace()`：只对当前暂停曲目点一次官网播放栏的“播放”并确认进度续走；页面未激活时改用一次带 CDP 用户手势（`Runtime.evaluate` `userGesture: true`）的页面内播放控件点击。**不走 `playItem`、不点详情页首播按钮**；点不到控件或仍未续播时如实失败。
- `server/platform/qq-web.js`：`act('play', { inPlace: true })` 走 `resumeInPlace()`：直接对媒体元素 `play()`（未激活页面用一次带用户手势的页面内 `play()`），不走官方首播提示点击、不重载/不改队列，并校验进度推进。
- `server/chrome-service.js`：`restartSourceForKaraoke()` 的续播与失败恢复 `resumeSourceAfterKaraokeFailure()` 都改用上述原地续播；不再有回退到重新播放当前曲的路径。续播失败仍撤掉采集并保持暂停提示，不假成功。

### 3. 验证

- 自动化：`tests/netease-chrome.test.js` 新增「伴唱重启声音：原地续播当前曲，不走 playItem 重播」（未激活页面用一次手势点击续播、已激活直接点控件、手势失败如实失败且不重播）；`tests/qq-web-adapter.test.js` 新增「inPlace 原地续播当前曲，不走首播提示或重载页面」。`tests/karaoke.test.js`、`tests/netease-chrome.test.js`、`tests/qq-web-adapter.test.js` 共 59 项通过。
- 真实网易云页面（Chrome 159，临时配置副本）：未激活暂停页调用 `resumeInPlace()` 只发一次手势 `act play`，无 `play-item`/`browse`/首播点击；播放到 3 秒暂停后再次原地续播，位置从 3 秒继续到 4 秒，不归零。
- 仍未验证：iMac Chrome 150 真机复验（同步后开启伴唱应原地续播）；QQ 真机页面上的 inPlace 续播只由单元测试覆盖。

