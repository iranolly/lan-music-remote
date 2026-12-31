# HarmoChrono WebGPU 本机实时分离实现

仅包含本次 HarmoChrono 本机 WebGPU FP32 Block-64 实现相关代码，不包含其他分支或无关项目文件。

## 组成

- `extension/`：HarmoChrono Studio 扩展源码（本机适配版）
  - 默认音乐分离模型：`sep_base_48k_b64_fp32`
  - 只使用扩展内置本地模型文件，不走 Hugging Face
  - 默认打开 Music Splitter，Files 可直接处理本地音频文件
  - 增加 `Option+Shift+H` 打开当前标签页侧边栏
  - `blockFrames=64`、`algorithmicDelayMs=682.67`
- `launcher/`：Chrome for Testing 138 启动脚本
- `tools/convert_fp16_onnx_to_fp32.py`：将官方 `block64_fp16` 模型转为 FP32

## 不包含的文件

按“只要代码”的要求，以下大文件/运行数据未纳入源码：

- `extension/models/sep_base_48k_block64_fp32.onnx`（约 56 MB）
  - 来源：官方 `sep_base_48k/model_block64_fp16.onnx` 经 `tools/convert_fp16_onnx_to_fp32.py` 转换
  - SHA-256：`97afc41c5d46ea8a501d5bc97b3a15952dbddbe9ef374b62719033c060b8f074`
- `extension/vendor/ort/`（`npm ci && npm run sync-ort` 重新生成）
- Chrome for Testing 138 浏览器二进制、专用 profile、测试音频、结果日志

## 环境与运行（本机）

- macOS 12.6，Chrome for Testing 138（系统 Chrome 116 创建 ORT Web WebGPU 会话会卡住）
- 扩展启动参数：`--enable-unsafe-webgpu --ignore-gpu-blocklist --enable-features=WebGPU --load-extension=...`
- 模型放置：`extension/models/sep_base_48k_block64_fp32.onnx`
- 运行 ORT 依赖：

```bash
cd extension
npm ci
npm run sync-ort
```

- 启动：修改 `launcher/` 中的路径常量，或直接参考 `launcher/harmochrono-launch.mjs` 启动 CFT 138 并打开扩展面板。

## 实测性能

- iMac17,1 / AMD Radeon R9 M395X / CFT 138 WebGPU FP32 GPU-resident state
- 60 秒持续：RTF 0.9495，overrun 0%
- 扩展内微基准：RTF 0.928–0.937x
- 本地文件 12 秒：RTF 0.941x，`compErr 6.0e-8`
- 实时捕获 18 秒：RTF 0.933x，dropped 0，underruns 0，估算路径延迟约 1.33 s
