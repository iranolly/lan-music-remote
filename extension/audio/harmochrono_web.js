/**
 * HarmoChrono Browser Streaming Runtime (100% client-side via onnxruntime-web).
 *
 * Implements the causal 48 or 16 kHz STFT, float64 RoPE,
 * X-SSM + PyGQA causal streaming state carry-over, and OLA synthesis matching
 * the PyTorch & Python ONNX runtimes at the configured sample rate.
 *
 * High-speed WebGPU architecture:
 *   - Block-64 FP16 ONNX (`model_block64_fp16.onnx`, 640 ms / WebGPU call):
 *       * 6-step Hillis-Steele parallel prefix scan for X-SSM (zero sequential loops)
 *       * Zero grouped Conv1d ops (pure native WGSL MatMul / elementwise shaders)
 *       * Zero-copy on-GPU state carry-over via `preferredOutputLocation: "gpu-buffer"`
 *         (only `delta_ri` ~524 KB is read back per 640 ms chunk; 0 MB KV/SSM copy!)
 *   - 1-Frame INT8 ONNX (`model_int8.onnx`, 10 ms / WASM SIMD step):
 *       * Pure WASM SIMD EP for devices without WebGPU (zero WebGPU<->WASM fallback ping-pong)
 */

export const SAMPLE_RATE = 48000;
export const N_FFT = 2048;
export const HOP = 480;
export const N_BINS = N_FFT / 2 + 1; // 1025
export const PAD_LEFT = N_FFT - HOP; // 1568 samples (32.67 ms)
export const FLUSH_FRAMES = 4;

// Each stream owns its scratch buffers. Both transforms are unscaled in the
// forward direction. The inverse scales the result by 1/N.
function radix2(n) {
  const reverse = new Uint16Array(n);
  const cos = new Float64Array(n / 2);
  const sin = new Float64Array(n / 2);
  for (let i = 0; i < n; i++) {
    reverse[i] = (reverse[i >> 1] >> 1) | ((i & 1) * (n >> 1));
  }
  for (let i = 0; i < n / 2; i++) {
    cos[i] = Math.cos(-2 * Math.PI * i / n);
    sin[i] = Math.sin(-2 * Math.PI * i / n);
  }
  return (re, im, inverse = false) => {
    const sign = inverse ? -1 : 1;
    for (let i = 0; i < n; i++) {
      const j = reverse[i];
      if (j > i) {
        const tr = re[i], ti = im[i];
        re[i] = re[j]; im[i] = im[j];
        re[j] = tr; im[j] = ti;
      }
    }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1;
      for (let i = 0; i < n; i += size) {
        for (let k = 0; k < half; k++) {
          const idx = k * (n / size);
          const wr = cos[idx], wi = sign * sin[idx];
          const a = i + k, b = a + half;
          const vr = re[b] * wr - im[b] * wi;
          const vi = re[b] * wi + im[b] * wr;
          re[b] = re[a] - vr; im[b] = im[a] - vi;
          re[a] += vr; im[a] += vi;
        }
      }
    }
    if (inverse) {
      for (let i = 0; i < n; i++) {
        re[i] /= n; im[i] /= n;
      }
    }
  };
}

export function createFFT(n) {
  if (n === 2048) return radix2(n);
  if (n !== 640) throw new RangeError("Expected a 640 or 2048 point FFT");
  const fft128 = radix2(128);
  const real = Array.from({ length: 5 }, () => new Float64Array(128));
  const imag = Array.from({ length: 5 }, () => new Float64Array(128));
  const cos = new Float64Array(n);
  const sin = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    cos[k] = Math.cos(-2 * Math.PI * k / n);
    sin[k] = Math.sin(-2 * Math.PI * k / n);
  }
  // x[5m + r] yields five radix-2 transforms. Sum their phases at k mod 128.
  return (re, im, inverse = false) => {
    for (let r = 0; r < 5; r++) {
      for (let m = 0; m < 128; m++) {
        real[r][m] = re[5 * m + r];
        imag[r][m] = im[5 * m + r];
      }
      fft128(real[r], imag[r], inverse);
    }
    for (let k = 0; k < n; k++) {
      const j = k & 127;
      let a = real[0][j], b = imag[0][j];
      for (let r = 1; r < 5; r++) {
        const i = (k * r) % n;
        const wr = cos[i], wi = inverse ? -sin[i] : sin[i];
        a += wr * real[r][j] - wi * imag[r][j];
        b += wi * real[r][j] + wr * imag[r][j];
      }
      re[k] = inverse ? a / 5 : a;
      im[k] = inverse ? b / 5 : b;
    }
  };
}

// ORT Web does not expose the custom metadata map in all supported builds.
// Read ModelProto.metadata_props (field 14), skipping all tensor and graph data.
export function audioMetadata(bytes) {
  const meta = Object.create(null);
  let pos = 0;
  const varint = (end) => {
    let value = 0;
    for (let shift = 0; shift < 64 && pos < end; shift += 7) {
      const v = bytes[pos++];
      value += (v & 127) * 2 ** shift;
      if (!(v & 128)) return value;
    }
    throw new Error("Invalid ONNX metadata length");
  };
  function fields(end, onBytes) {
    while (pos < end) {
      const key = varint(end);
      switch (key & 7) {
        case 0: varint(end); break;
        case 1: pos += 8; break;
        case 5: pos += 4; break;
        case 2: {
          const size = varint(end);
          const stop = pos + size;
          if (stop > end) throw new Error("Truncated ONNX field");
          onBytes(key >>> 3, stop);
          pos = stop;
          break;
        }
        default: throw new Error("Invalid ONNX wire type");
      }
      if (pos > end) throw new Error("Truncated ONNX field");
    }
  }
  const decoder = new TextDecoder();
  fields(bytes.length, (number, end) => {
    if (number !== 14) return;
    let name, value;
    fields(end, (field, stop) => {
      if (field === 1) name = decoder.decode(bytes.subarray(pos, stop));
      if (field === 2) value = decoder.decode(bytes.subarray(pos, stop));
    });
    if (name && value !== undefined) {
      if (Object.hasOwn(meta, name)) throw new Error("Duplicate ONNX metadata");
      meta[name] = value;
    }
  });
  return meta;
}

function streamGeometry(meta, arch, graph, block, shape) {
  const source = graph || {};
  const required = ["sample_rate", "n_fft", "hop_length", "n_bands", "lookahead_frames", "block_frames"];
  const stamped = required.slice(0, 4).some(k => source[k] != null);
  if (stamped && !required.every(k => source[k] != null)) throw new Error("Incomplete ONNX audio metadata");
  const rate = Number(source.sample_rate ?? meta.sample_rate ?? arch.sample_rate ?? SAMPLE_RATE);
  if (![16000, 48000].includes(rate)) throw new Error("Unsupported model rate");
  if (rate === 16000 && !stamped && !required.slice(0, 5).every(k => meta[k] != null)) {
    throw new Error("16 kHz requires explicit model metadata");
  }
  const n = rate === 16000 ? 640 : 2048;
  const hop = rate / 100;
  const bands = rate === 16000 ? 30 : 46;
  const bins = n / 2 + 1;
  const la = Number(source.lookahead_frames ?? meta.lookahead_frames ?? arch.lookahead_frames ?? 2);
  const count = Number(shape?.[1] ?? source.block_frames ?? meta.block_frames ?? (block ? 64 : 1));
  if (!Number.isInteger(la) || la < 0 || la > 8 || !Number.isInteger(count) ||
      count < 1 || (!block && count !== 1)) throw new Error("Invalid block size or lookahead");
  const expected = { sample_rate: rate, n_fft: n, hop_length: hop, n_bins: bins,
                     n_bands: bands, lookahead_frames: la, block_frames: count };
  for (const obj of [meta, arch, source]) {
    for (const [name, value] of Object.entries(expected)) {
      if (obj[name] != null && Number(obj[name]) !== value) throw new Error("Inconsistent " + name);
    }
  }
  if (shape && shape.join(",") !== [1, count, bins, 2].join(",")) {
    throw new Error("Inconsistent audio shape");
  }
  return Object.freeze({sampleRate: rate, nFFT: n, nBins: bins, hop, nBands: bands,
    lookahead: la, blockF: count, padLeft: n - hop, flushFrames: Math.ceil((n - hop) / hop),
    algorithmicDelaySamples: n - hop + la * hop});
}

function periodicHann(N_FFT) {
  const w = new Float32Array(N_FFT);
  for (let n = 0; n < N_FFT; n++) {
    w[n] = 0.5 - 0.5 * Math.cos((2.0 * Math.PI * n) / N_FFT);
  }
  return w;
}

function exactOlaInvEnv(win, HOP) {
  const N_FFT = win.length;
  const env = new Float64Array(HOP);
  for (let k = 0; k < Math.ceil(N_FFT / HOP); k++) {
    const s = k * HOP;
    const e = Math.min(N_FFT, s + HOP);
    for (let i = 0; i < e - s; i++) {
      env[i] += win[s + i] * win[s + i];
    }
  }
  const inv = new Float32Array(HOP);
  for (let i = 0; i < HOP; i++) inv[i] = 1.0 / Math.max(env[i], 1e-12);
  return inv;
}

function numel(shape) {
  return shape.reduce((a, b) => a * b, 1);
}

function bytesContainAscii(u8, str) {
  if (!(u8 instanceof Uint8Array) || u8.length < str.length) return false;
  const pat = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) pat[i] = str.charCodeAt(i);
  const first = pat[0];
  const limit = u8.length - pat.length;
  for (let i = 0; i <= limit; i++) {
    if (u8[i] !== first) continue;
    let ok = true;
    for (let j = 1; j < pat.length; j++) {
      if (u8[i + j] !== pat[j]) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

export async function detectWebGPUCapabilities() {
  if (typeof navigator === "undefined" || !navigator.gpu) {
    return { webgpu: false, shaderF16: false };
  }
  try {
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
    if (!adapter) return { webgpu: false, shaderF16: false };
    return { webgpu: true, shaderF16: adapter.features.has("shader-f16") };
  } catch (_) {
    return { webgpu: false, shaderF16: false };
  }
}

export class HarmoChronoWeb {
  constructor(session, ort, meta = {}, graph = {}) {
    this.sess = session;
    this.ort = ort;
    this.wet = 1.0;

    // Normalize session.inputMetadata (Array in ORT Web >=1.18, Object in older builds)
    const metaByName = {};
    const rawMeta = session.inputMetadata;
    if (Array.isArray(rawMeta)) {
      for (let i = 0; i < rawMeta.length; i++) {
        const m = rawMeta[i];
        if (m && m.name) metaByName[m.name] = m;
      }
    } else if (rawMeta && typeof rawMeta === "object") {
      Object.assign(metaByName, rawMeta);
    }

    const names = session.inputNames;
    this.outNames = session.outputNames;
    const outSet = new Set(this.outNames);

    // Detect Block-64 causal state-carry ONNX vs 1-frame ring-buffer ONNX
    this.isBlockStateCarry = outSet.has("out_conv_0") && outSet.has("out_k_cache_0");
    this.nLayers = names.filter((n) => n.startsWith("ssm_")).length;
    this.nAttn = names.filter((n) => n.startsWith("k_cache_")).length;

    const getShape = (name, fallback) => {
      const m = metaByName[name];
      const dims = m && (Array.isArray(m.shape) ? m.shape : Array.isArray(m.dims) ? m.dims : null);
      if (dims && dims.length > 0 && dims.every((d) => typeof d === "number" && d > 0)) {
        return dims;
      }
      return fallback;
    };

    const rate = Number(graph.sample_rate ?? meta.sample_rate ?? SAMPLE_RATE);
    const preset = (this.nLayers === 8 ? "pro" : "base") + (rate === 16000 ? "_16k" : "");
    const config = meta.models?.[preset] || meta;
    const arch = config.arch_config || {};
    const shape = getShape("x_in_ri", null);
    this.geometry = streamGeometry(config, arch, graph, this.isBlockStateCarry, shape);
    Object.assign(this, this.geometry);
    const {nFFT: N_FFT, nBins: N_BINS, hop: HOP, padLeft: PAD_LEFT, nBands: K} = this;
    const applyShape = getShape("x_apply_ri", null);
    if (applyShape && applyShape.join(",") !== [1, this.blockF, N_BINS, 2].join(",")) {
      throw new Error("Inconsistent apply spectrum");
    }
    for (const name of names) {
      if (/^(conv|ssm|k_cache|v_cache)_/.test(name) && getShape(name, [K])[0] !== K) {
        throw new Error("Unexpected band count in " + name);
      }
    }
    this._fft = createFFT(N_FFT);
    this.win = periodicHann(N_FFT);
    this.invEnv = exactOlaInvEnv(this.win, HOP);
    const C = arch.ssm_inner || (this.nLayers === 8 ? 480 : 384);
    const N = arch.ssm_state || (this.nLayers === 8 ? 8 : 4);
    const Hkv = arch.num_kv_heads || 2;
    const hd = (arch.d_model || (this.nLayers === 8 ? 384 : 320)) / (arch.num_heads || 8);
    const ws = (
      arch.attn_windows ||
      (this.nLayers === 8 ? [0, 0, 64, 0, 160, 0, 256, 0] : [0, 0, 48, 0, 192, 0])
    ).filter((w) => w > 0);

    this.convShape = getShape("conv_0", [K, C, (arch.ssm_conv || 4) - 1]);
    this.ssmShape = getShape("ssm_0", [K, C, N]);
    this.kShapes = [];
    this.vShapes = [];
    this.valShapes = [];
    this.wPasts = [];
    for (let j = 0; j < this.nAttn; j++) {
      const wPast = (ws[j] || 64) - 1;
      const ks = getShape(`k_cache_${j}`, [K, Hkv, wPast, hd]);
      this.kShapes.push(ks);
      this.vShapes.push(getShape(`v_cache_${j}`, ks));
      this.valShapes.push(getShape(`kv_valid_${j}`, [1, 1, 1, ks[2]]));
      this.wPasts.push(ks[2]);
    }
    this.halfHd = getShape("rope_cos", [this.blockF, hd / 2])[1];
    this.invFreq = new Float64Array(this.halfHd);
    for (let i = 0; i < this.halfHd; i++) {
      this.invFreq[i] = Math.pow(10000.0, -i / this.halfHd);
    }

    // Pre-allocated audio / FFT / feed buffers (zero per-step allocations)
    this._fftRe = new Float64Array(N_FFT);
    this._fftIm = new Float64Array(N_FFT);
    this._zeroX = new Float32Array(N_BINS * 2);
    this._xInBuf = new Float32Array(this.blockF * N_BINS * 2);
    this._xApplyBuf = new Float32Array(this.blockF * N_BINS * 2);
    this._rcBuf = new Float32Array(this.blockF * this.halfHd);
    this._rsBuf = new Float32Array(this.blockF * this.halfHd);
    this._rawAligned = new Float32Array(HOP);
    this._rawAlignedBlock = new Float32Array(this.blockF * HOP);
    this._emitFlags = new Uint8Array(this.blockF);
    this._zeroHop = new Float32Array(HOP);

    this.cHist = new Float32Array(PAD_LEFT);
    this.olaDelta = new Float32Array(N_FFT);
    this.rawFifo = new Float32Array(PAD_LEFT + (1 + this.lookahead) * HOP);

    // State tensors
    this.convs = Array.from({ length: this.nLayers }, () => new Float32Array(numel(this.convShape)));
    this.ssms = Array.from({ length: this.nLayers }, () => new Float32Array(numel(this.ssmShape)));
    this.ks = this.kShapes.map((s) => new Float32Array(numel(s)));
    this.vs = this.vShapes.map((s) => new Float32Array(numel(s)));
    this.vals = this.valShapes.map((s) => new Float32Array(numel(s)));
    this.slots = new Int32Array(this.nAttn);

    // Build reusable zero-state tensors + state carry-over mapping for Block mode
    this._zeroStateTensors = {};
    this._statePairs = [];
    this._ownedGpuStates = [];

    this._feeds = {
      x_in_ri: new ort.Tensor("float32", this._xInBuf, [1, this.blockF, N_BINS, 2]),
      x_apply_ri: new ort.Tensor("float32", this._xApplyBuf, [1, this.blockF, N_BINS, 2]),
      rope_cos: new ort.Tensor("float32", this._rcBuf, [this.blockF, this.halfHd]),
      rope_sin: new ort.Tensor("float32", this._rsBuf, [this.blockF, this.halfHd]),
    };

    for (let i = 0; i < this.nLayers; i++) {
      const ct = new ort.Tensor("float32", this.convs[i], this.convShape);
      const st = new ort.Tensor("float32", this.ssms[i], this.ssmShape);
      this._zeroStateTensors[`conv_${i}`] = ct;
      this._zeroStateTensors[`ssm_${i}`] = st;
      this._feeds[`conv_${i}`] = ct;
      this._feeds[`ssm_${i}`] = st;
      if (this.isBlockStateCarry) {
        this._statePairs.push({ inName: `conv_${i}`, outName: `out_conv_${i}` });
        this._statePairs.push({ inName: `ssm_${i}`, outName: `out_ssm_${i}` });
      }
    }
    for (let j = 0; j < this.nAttn; j++) {
      const kt = new ort.Tensor("float32", this.ks[j], this.kShapes[j]);
      const vt = new ort.Tensor("float32", this.vs[j], this.vShapes[j]);
      const valT = new ort.Tensor("float32", this.vals[j], this.valShapes[j]);
      this._zeroStateTensors[`k_cache_${j}`] = kt;
      this._zeroStateTensors[`v_cache_${j}`] = vt;
      this._zeroStateTensors[`kv_valid_${j}`] = valT;
      this._feeds[`k_cache_${j}`] = kt;
      this._feeds[`v_cache_${j}`] = vt;
      this._feeds[`kv_valid_${j}`] = valT;
      if (this.isBlockStateCarry) {
        this._statePairs.push({ inName: `k_cache_${j}`, outName: `out_k_cache_${j}` });
        this._statePairs.push({ inName: `v_cache_${j}`, outName: `out_v_cache_${j}` });
        this._statePairs.push({ inName: `kv_valid_${j}`, outName: `out_kv_valid_${j}` });
      }
    }

    this.activeProvider = "unknown";
    this.gpuResidentState = false;
    this.wasmThreads = 1;
    this.shaderF16 = false;
    this.reset();
  }

  static async create(
    ort,
    onnxUrlOrBytes,
    { configUrl = null, preferWebGPU = true, forceProvider = null, onStatus = null } = {}
  ) {
    let meta = {};
    if (configUrl) {
      try {
        const res = await fetch(configUrl);
        if (res.ok) meta = await res.json();
      } catch (_) {}
    }

    // Configure WASM SIMD + threads cleanly (1 thread when crossOriginIsolated is false)
    if (ort.env?.wasm) {
      ort.env.wasm.simd = true;
      ort.env.wasm.numThreads =
        typeof self !== "undefined" && self.crossOriginIsolated
          ? Math.min(4, (typeof navigator !== "undefined" && navigator.hardwareConcurrency) || 4)
          : 1;
    }

    const isUrl = typeof onnxUrlOrBytes === "string";
    const lowerUrl = isUrl ? onnxUrlOrBytes.toLowerCase() : "";
    const urlBytes = !isUrl && onnxUrlOrBytes instanceof ArrayBuffer
      ? new Uint8Array(onnxUrlOrBytes) : onnxUrlOrBytes;
    const isQuantInt = isUrl ? /int[48]/.test(lowerUrl)
      : bytesContainAscii(urlBytes, "MatMulInteger") || bytesContainAscii(urlBytes, "MatMulNBits");
    const useGPU = forceProvider === "webgpu" || (!forceProvider && preferWebGPU && !isQuantInt);
    const caps = useGPU ? await detectWebGPUCapabilities() : { webgpu: false, shaderF16: false };

    // Critical routing:
    //   - FP16 / FP32 ONNX -> pure WebGPU EP (zero INT8 CPU fallback ping-pong)
    //   - INT8 / INT4 ONNX -> pure WASM SIMD EP
    let targetSource = onnxUrlOrBytes;
    let chosenProvider = "wasm";
    if (forceProvider) {
      chosenProvider = forceProvider;
    } else if (preferWebGPU && caps.webgpu && !isQuantInt) {
      chosenProvider = "webgpu";
      if (!caps.shaderF16 && isUrl && /\/model_fp16\.onnx$/.test(lowerUrl)) {
        targetSource = onnxUrlOrBytes.replace(/model_fp16\.onnx$/, "model.onnx");
      }
    } else {
      chosenProvider = "wasm";
    }

    if (isUrl) {
      const res = await fetch(targetSource);
      if (!res.ok) throw new Error("ONNX download failed (" + res.status + ")");
      targetSource = new Uint8Array(await res.arrayBuffer());
    } else {
      targetSource = urlBytes;
    }
    const isBlockModel = bytesContainAscii(targetSource, "out_k_cache_0");
    const graph = audioMetadata(targetSource);
    // Helper: create session + run 1-time warmup so shader compile & gpu-buffer carry are verified up-front
    const buildAndWarmup = async (provider, useGpuBufferOutputs) => {
      const opts = {
        executionProviders: [provider],
        graphOptimizationLevel: "all",
      };
      if (provider === "webgpu" && useGpuBufferOutputs) {
        opts.preferredOutputLocation = "gpu-buffer";
      }
      if (onStatus) {
        const tag =
          provider === "webgpu" && useGpuBufferOutputs
            ? "WEBGPU (GPU-resident state)"
            : provider.toUpperCase();
        onStatus(`Initializing ${tag} session...`);
      }
      const session = await ort.InferenceSession.create(targetSource, opts);
      let inst;
      try {
        inst = new HarmoChronoWeb(session, ort, meta, graph);
      } catch (error) {
        await session.release?.();
        throw error;
      }
      inst.activeProvider = provider;
      inst.gpuResidentState = provider === "webgpu" && useGpuBufferOutputs && inst.isBlockStateCarry;
      inst.wasmThreads = ort.env?.wasm?.numThreads || 1;
      inst.shaderF16 = caps.shaderF16;

      if (onStatus) {
        onStatus(
          `Compiling ${provider.toUpperCase()} kernels (${inst.blockF > 1 ? `Block-${inst.blockF}` : "10ms"} warmup)...`
        );
      }
      if (inst.isBlockStateCarry) {
        const dummyBlock = new Float32Array(inst.blockF * inst.hop);
        await inst.stepBlock(dummyBlock);
        // Run a 2nd tiny pass during warmup to verify GPU-to-GPU state carry-over & recycle!
        if (inst.gpuResidentState) {
          await inst.stepBlock(dummyBlock);
        }
      } else {
        const dummy = new Float32Array(inst.hop);
        await inst.step10ms(dummy);
        await inst.step10ms(dummy);
      }
      inst.reset();
      return inst;
    };

    if (chosenProvider === "webgpu") {
      if (isBlockModel) {
        try {
          return await buildAndWarmup("webgpu", true);
        } catch (errGpuBuf) {
          if (onStatus) {
            onStatus(`GPU-buffer carry fallback (${errGpuBuf.message}); retrying WebGPU standard...`);
          }
        }
      }
      try {
        return await buildAndWarmup("webgpu", false);
      } catch (errWebGpu) {
        if (onStatus) {
          onStatus(`WebGPU unavailable (${errWebGpu.message}); falling back to WASM...`);
        }
        return await buildAndWarmup("wasm", false);
      }
    }

    return await buildAndWarmup("wasm", false);
  }

  async close() {
    this._disposeGpuStates();
    await this.sess.release?.();
  }

  _disposeGpuStates() {
    if (this._ownedGpuStates && this._ownedGpuStates.length > 0) {
      for (let i = 0; i < this._ownedGpuStates.length; i++) {
        const t = this._ownedGpuStates[i];
        if (t && typeof t.dispose === "function") t.dispose();
      }
      this._ownedGpuStates = [];
    }
  }

  reset() {
    this._disposeGpuStates();
    this.cHist.fill(0);
    this.olaDelta.fill(0);
    this.rawFifo.fill(0);
    for (let i = 0; i < this.nLayers; i++) {
      this.convs[i].fill(0);
      this.ssms[i].fill(0);
      this._feeds[`conv_${i}`] = this._zeroStateTensors[`conv_${i}`];
      this._feeds[`ssm_${i}`] = this._zeroStateTensors[`ssm_${i}`];
    }
    for (let j = 0; j < this.nAttn; j++) {
      this.ks[j].fill(0);
      this.vs[j].fill(0);
      this.vals[j].fill(0);
      this._feeds[`k_cache_${j}`] = this._zeroStateTensors[`k_cache_${j}`];
      this._feeds[`v_cache_${j}`] = this._zeroStateTensors[`v_cache_${j}`];
      this._feeds[`kv_valid_${j}`] = this._zeroStateTensors[`kv_valid_${j}`];
    }
    this.slots.fill(0);
    this.xFifo = [];
    this.framePos = 0;
  }

  /**
   * Process one causal block (`blockF * hop` samples = 640 ms for Block-64) in a SINGLE
   * ONNX Runtime WebGPU/WASM call with zero-copy on-GPU state carry-over.
   */
  async stepBlock(blockSamples) {
    const { nFFT: N_FFT, nBins: N_BINS, hop: HOP, padLeft: PAD_LEFT } = this;
    if (!this.isBlockStateCarry || blockSamples.length !== this.blockF * HOP) {
      throw new Error("Expected one complete native-rate block");
    }
    const B = this.blockF;
    const binStride = N_BINS * 2;
    const twoPi = 2.0 * Math.PI;

    for (let f = 0; f < B; f++) {
      const hopStart = f * HOP;
      // 1. Causal STFT
      for (let i = 0; i < PAD_LEFT; i++) {
        this._fftRe[i] = this.cHist[i] * this.win[i];
        this._fftIm[i] = 0.0;
      }
      for (let i = 0; i < HOP; i++) {
        const idx = hopStart + i;
        const s = idx < blockSamples.length ? blockSamples[idx] : 0.0;
        this._fftRe[PAD_LEFT + i] = s * this.win[PAD_LEFT + i];
        this._fftIm[PAD_LEFT + i] = 0.0;
      }
      this.cHist.copyWithin(0, HOP);
      for (let i = 0; i < HOP; i++) {
        const idx = hopStart + i;
        this.cHist[PAD_LEFT - HOP + i] = idx < blockSamples.length ? blockSamples[idx] : 0.0;
      }
      this._fft(this._fftRe, this._fftIm, false);

      const xOff = f * binStride;
      const xCopy = new Float32Array(binStride);
      for (let b = 0; b < N_BINS; b++) {
        const re = this._fftRe[b];
        const im = this._fftIm[b];
        this._xInBuf[xOff + 2 * b] = re;
        this._xInBuf[xOff + 2 * b + 1] = im;
        xCopy[2 * b] = re;
        xCopy[2 * b + 1] = im;
      }

      // 2. Raw alignment FIFO
      this.rawFifo.copyWithin(0, HOP);
      for (let i = 0; i < HOP; i++) {
        const idx = hopStart + i;
        this.rawFifo[this.rawFifo.length - HOP + i] = idx < blockSamples.length ? blockSamples[idx] : 0.0;
      }
      this._rawAlignedBlock.set(this.rawFifo.subarray(0, HOP), hopStart);

      // 3. Float64 RoPE angles
      const rOff = f * this.halfHd;
      for (let i = 0; i < this.halfHd; i++) {
        const ang = (this.framePos * this.invFreq[i]) % twoPi;
        this._rcBuf[rOff + i] = Math.cos(ang);
        this._rsBuf[rOff + i] = Math.sin(ang);
      }
      this.framePos += 1;

      // 4. Exact lookahead alignment FIFO across blocks
      this.xFifo.push(xCopy);
      if (this.xFifo.length <= this.lookahead) {
        this._xApplyBuf.fill(0.0, xOff, xOff + binStride);
        this._emitFlags[f] = 0;
      } else {
        this._xApplyBuf.set(this.xFifo.shift(), xOff);
        this._emitFlags[f] = 1;
      }
    }

    // 5. Single WebGPU/WASM execution for all `B` frames (640 ms)!
    const res = await this.sess.run(this._feeds);

    // 6. Carry state tensors directly on-GPU into next block's feeds, disposing previous chunk's GPU buffers
    const prevOwned = this._ownedGpuStates;
    const nextOwned = [];
    for (let k = 0; k < this._statePairs.length; k++) {
      const pair = this._statePairs[k];
      const t = res[pair.outName];
      this._feeds[pair.inName] = t;
      nextOwned.push(t);
    }
    this._ownedGpuStates = nextOwned;
    for (let k = 0; k < prevOwned.length; k++) {
      const pt = prevOwned[k];
      if (pt && typeof pt.dispose === "function") pt.dispose();
    }

    // 7. Async readback of ONLY `delta_ri` (524 KB per 640 ms)
    const deltaTensor = res[this.outNames[0]];
    const deltaData =
      typeof deltaTensor.getData === "function"
        ? await deltaTensor.getData()
        : deltaTensor.data;

    // 8. Causal iSTFT & exact OLA synthesis over all `B` frames
    const out = new Float32Array(B * HOP);
    for (let f = 0; f < B; f++) {
      if (!this._emitFlags[f]) continue;
      const dOff = f * binStride;
      this._fftRe[0] = deltaData[dOff];
      this._fftIm[0] = 0.0;
      this._fftRe[N_FFT / 2] = deltaData[dOff + (N_BINS - 1) * 2];
      this._fftIm[N_FFT / 2] = 0.0;
      for (let b = 1; b < N_FFT / 2; b++) {
        const dr = deltaData[dOff + 2 * b];
        const di = deltaData[dOff + 2 * b + 1];
        this._fftRe[b] = dr;
        this._fftIm[b] = di;
        this._fftRe[N_FFT - b] = dr;
        this._fftIm[N_FFT - b] = -di;
      }
      this._fft(this._fftRe, this._fftIm, true);
      for (let i = 0; i < N_FFT; i++) {
        this.olaDelta[i] += this._fftRe[i] * this.win[i];
      }
      const hopStart = f * HOP;
      for (let i = 0; i < HOP; i++) {
        const v = this._rawAlignedBlock[hopStart + i] + this.wet * this.olaDelta[i] * this.invEnv[i];
        out[hopStart + i] = Number.isFinite(v) ? (v > 1.0 ? 1.0 : v < -1.0 ? -1.0 : v) : 0.0;
      }
      this.olaDelta.copyWithin(0, HOP);
      this.olaDelta.fill(0.0, N_FFT - HOP);
    }

    // Dispose `delta_ri` AFTER reading all samples from `deltaData`
    if (deltaTensor && typeof deltaTensor.dispose === "function") deltaTensor.dispose();
    return out;
  }

  /**
   * Process one 10 ms hop (480 samples) using a 1-frame ring-buffer ONNX model (`model_int8.onnx` / `model_fp16.onnx`).
   */
  async step10ms(frame) {
    const { nFFT: N_FFT, nBins: N_BINS, hop: HOP, padLeft: PAD_LEFT } = this;
    if (this.isBlockStateCarry || frame.length > HOP) throw new Error("Expected a 10 ms step");
    // 1. Causal STFT
    for (let i = 0; i < PAD_LEFT; i++) {
      this._fftRe[i] = this.cHist[i] * this.win[i];
      this._fftIm[i] = 0.0;
    }
    for (let i = 0; i < HOP; i++) {
      const s = i < frame.length ? frame[i] : 0.0;
      this._fftRe[PAD_LEFT + i] = s * this.win[PAD_LEFT + i];
      this._fftIm[PAD_LEFT + i] = 0.0;
    }
    this.cHist.copyWithin(0, HOP);
    for (let i = 0; i < HOP; i++) {
      this.cHist[PAD_LEFT - HOP + i] = i < frame.length ? frame[i] : 0.0;
    }
    this._fft(this._fftRe, this._fftIm, false);

    const xCopy = new Float32Array(N_BINS * 2);
    for (let b = 0; b < N_BINS; b++) {
      const re = this._fftRe[b];
      const im = this._fftIm[b];
      this._xInBuf[2 * b] = re;
      this._xInBuf[2 * b + 1] = im;
      xCopy[2 * b] = re;
      xCopy[2 * b + 1] = im;
    }

    // Raw alignment FIFO
    this.rawFifo.copyWithin(0, HOP);
    for (let i = 0; i < HOP; i++) {
      this.rawFifo[this.rawFifo.length - HOP + i] = i < frame.length ? frame[i] : 0.0;
    }
    this._rawAligned.set(this.rawFifo.subarray(0, HOP));

    // Float64 RoPE angles
    const twoPi = 2.0 * Math.PI;
    for (let i = 0; i < this.halfHd; i++) {
      const ang = (this.framePos * this.invFreq[i]) % twoPi;
      this._rcBuf[i] = Math.cos(ang);
      this._rsBuf[i] = Math.sin(ang);
    }
    this.framePos += 1;

    this.xFifo.push(xCopy);
    let emit = false;
    if (this.xFifo.length <= this.lookahead) {
      this._xApplyBuf.set(this._zeroX);
    } else {
      this._xApplyBuf.set(this.xFifo.shift());
      emit = true;
    }

    const res = await this.sess.run(this._feeds);
    const deltaData = res[this.outNames[0]].data;

    // Update conv ring & SSM states in-place
    const [K, C, cpad] = this.convShape;
    for (let i = 0; i < this.nLayers; i++) {
      const uCur = res[this.outNames[1 + i]].data;
      const cv = this.convs[i];
      for (let kc = 0; kc < K * C; kc++) {
        const base = kc * cpad;
        for (let p = 0; p < cpad - 1; p++) cv[base + p] = cv[base + p + 1];
        cv[base + cpad - 1] = uCur[kc];
      }
      this.ssms[i].set(res[this.outNames[1 + this.nLayers + i]].data);
    }

    // Update KV ring buffers O(1) in-place
    const kvBase = 1 + 2 * this.nLayers;
    for (let j = 0; j < this.nAttn; j++) {
      const kCur = res[this.outNames[kvBase + 2 * j]].data;
      const vCur = res[this.outNames[kvBase + 2 * j + 1]].data;
      const [Kj, Hkv, Wp, hd] = this.kShapes[j];
      const sj = this.slots[j];
      const kb = this.ks[j];
      const vb = this.vs[j];
      for (let kh = 0; kh < Kj * Hkv; kh++) {
        const dstOff = (kh * Wp + sj) * hd;
        const srcOff = kh * hd;
        for (let d = 0; d < hd; d++) {
          kb[dstOff + d] = kCur[srcOff + d];
          vb[dstOff + d] = vCur[srcOff + d];
        }
      }
      this.vals[j][sj] = 1.0;
      this.slots[j] = (sj + 1) % Wp;
    }

    if (emit) {
      this._fftRe[0] = deltaData[0];
      this._fftIm[0] = 0.0;
      this._fftRe[N_FFT / 2] = deltaData[(N_BINS - 1) * 2];
      this._fftIm[N_FFT / 2] = 0.0;
      for (let b = 1; b < N_FFT / 2; b++) {
        const dr = deltaData[2 * b];
        const di = deltaData[2 * b + 1];
        this._fftRe[b] = dr;
        this._fftIm[b] = di;
        this._fftRe[N_FFT - b] = dr;
        this._fftIm[N_FFT - b] = -di;
      }
    }

    for (let i = 0; i < this.outNames.length; i++) {
      const t = res[this.outNames[i]];
      if (t && typeof t.dispose === "function") t.dispose();
    }

    if (!emit) return this._zeroHop;

    this._fft(this._fftRe, this._fftIm, true);
    for (let i = 0; i < N_FFT; i++) {
      this.olaDelta[i] += this._fftRe[i] * this.win[i];
    }
    const out = new Float32Array(HOP);
    for (let i = 0; i < HOP; i++) {
      const v = this._rawAligned[i] + this.wet * this.olaDelta[i] * this.invEnv[i];
      out[i] = Number.isFinite(v) ? (v > 1.0 ? 1.0 : v < -1.0 ? -1.0 : v) : 0.0;
    }
    this.olaDelta.copyWithin(0, HOP);
    this.olaDelta.fill(0.0, N_FFT - HOP);
    return out;
  }

  async processBuffer(samples, onProgress = null) {
    const { sampleRate: SAMPLE_RATE, hop: HOP, flushFrames: FLUSH_FRAMES } = this;
    this.reset();
    const origLen = samples.length;
    const audioSec = origLen / SAMPLE_RATE;
    const padRem = (HOP - (origLen % HOP)) % HOP;
    const minFrames = (origLen + padRem) / HOP + FLUSH_FRAMES + this.lookahead;
    const delay = this.algorithmicDelaySamples;

    if (this.isBlockStateCarry) {
      const B = this.blockF;
      const nBlocks = Math.ceil(minFrames / B);
      const totalFrames = nBlocks * B;
      const xp = new Float32Array(totalFrames * HOP);
      xp.set(samples);
      const yAll = new Float32Array(totalFrames * HOP);
      const t0 = performance.now();
      for (let b = 0; b < nBlocks; b++) {
        const blockIn = xp.subarray(b * B * HOP, (b + 1) * B * HOP);
        const yBlock = await this.stepBlock(blockIn);
        yAll.set(yBlock, b * B * HOP);
        if (onProgress) {
          const elapsed = performance.now() - t0;
          const framesDone = (b + 1) * B;
          onProgress((b + 1) / nBlocks, elapsed / framesDone, elapsed);
          await new Promise((r) => setTimeout(r, 0));
        }
      }
      const totalMs = performance.now() - t0;
      this.reset(); // Release GPU state tensors cleanly after clip completes
      const rtf = (totalMs / 1000.0) / Math.max(audioSec, 1e-6);
      return {
        audio: yAll.slice(delay, delay + origLen),
        totalMs,
        audioSec,
        rtf,
        msPer10msFrame: rtf * 10.0,
        blocksRun: nBlocks,
      };
    }

    const totalLen = minFrames * HOP;
    const xp = new Float32Array(totalLen);
    xp.set(samples);
    const yAll = new Float32Array(totalLen);
    const t0 = performance.now();
    for (let f = 0; f < minFrames; f++) {
      const chunk = xp.subarray(f * HOP, (f + 1) * HOP);
      const y = await this.step10ms(chunk);
      yAll.set(y, f * HOP);
      if (onProgress && (f % 20 === 0 || f === minFrames - 1)) {
        const elapsed = performance.now() - t0;
        onProgress((f + 1) / minFrames, elapsed / (f + 1), elapsed);
        await new Promise((r) => setTimeout(r, 0));
      }
    }
    const totalMs = performance.now() - t0;
    const rtf = (totalMs / 1000.0) / Math.max(audioSec, 1e-6);
    return {
      audio: yAll.slice(delay, delay + origLen),
      totalMs,
      audioSec,
      rtf,
      msPer10msFrame: rtf * 10.0,
      blocksRun: minFrames,
    };
  }
}
