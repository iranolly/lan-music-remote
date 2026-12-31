# HarmoChrono 本机实时分离（WebGPU FP32 Block-64）

## 启动
- 双击桌面 **`HarmoChrono 实时分离.app`**
- 使用专用 Chrome for Testing 138（`~/harmo-imac-test/chrome-cft-138`）和专用 profile（`~/harmo-imac-test/harmochrono-profile`），不会改动系统 Chrome 与 `lan-music-remote`。
- 本应用首次启动后模型已缓存；如页面提示未加载，点一次 **Load Music Splitter / Download Music Splitter**，模型 100% 来自本机内置文件，不需要联网。

## 本地音频文件分离（Files）
1. 打开后点 **Files** 标签。
2. 选择/拖入 `.wav` / `.mp3` 等音频文件。
3. 确认模型为 **Sep Base 48k · B64 FP32**，点 **Process File**。
4. 完成后可试听并导出 **Mix WAV / Vocals WAV / Music WAV**。

实测：12 秒 44.1 kHz 双声道文件处理耗时 11.3 秒，RTF 0.941x，重复伴奏误差 6.0e-8。

## 网页音乐实时分离（Live）
1. 在 Chrome for Testing 里打开并播放音乐所在标签页。
2. 点击工具栏的 **HarmoChrono** 图标打开侧边栏；如果图标在拼图菜单里，先把它固定。也可以按快捷键 **Option+Shift+H**。
3. 点 **Capture current tab**。
4. 点 **Load Music Splitter**（首次为 **Download Music Splitter**，从本机扩展目录读取 56 MB 模型并写入本地缓存，约 2.5–4 秒）。
5. 选择预设 **Karaoke**（保留伴奏）/ **Vocals**（保留人声）等；若电源未自动打开，点一下电源开关。
6. 结束实时处理点 **Stop capture**。

实测（本机 iMac17,1 / AMD R9 M395X / CFT 138，48 kHz 实时捕获）：RTF 约 0.925–0.937x，28 个块期间 dropped=0、underruns=0，界面估算路径延迟约 1.32–1.33 秒。

## 重要说明
- 模型：`sep_base_48k_block64_fp32.onnx`（官方 block64 权重转 FP32），SHA-256：`97afc41c5d46ea8a501d5bc97b3a15952dbddbe9ef374b62719033c060b8f074`
- 延迟：Block-64 需积累 640 ms 音频，推理约 600 ms，加上算法块延迟（界面 Delay 682.67 ms，含 63 跳块收集），端到端约 1.3 秒；RTF < 1 表示可持续跑赢实时播放，但不是低延迟方案。
- 性能余量约 20 ms/块（3%）：请接 AC 电源，尽量关闭高负载后台程序；长时间使用请观察性能面板的 **Underruns / Drops**。如果长时间高负载下降级，可停止捕获后重新开始。
- 当前构建使用专用 Chrome profile，首次可能没有固定扩展图标；用拼图菜单固定一次即可。若快捷键无效，仍用图标点击。
- 重置：关闭应用后删除 `~/harmo-imac-test/harmochrono-profile`，下次启动再点一次 Download Music Splitter 即可。
- 不要用系统自带 Chrome 116 加载此扩展：该版本创建 ORT Web GPU 会话会卡住；本应用固定使用 Chrome for Testing 138。
