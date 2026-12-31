/**
 * HarmoChrono Stereo Mid/Side Vocal & Accompaniment Real-Time Browser Runtime.
 *
 * Exact JS port of `track_b_sep.py:StereoSepStream` (contract: `stereo_sep_v1`),
 * supporting BOTH:
 *   1. Step-1 ring-buffer ONNX (`step10ms`, 10 ms hop)
 *   2. Block-B causal state-carry ONNX (`stepBlock`, B = 1, 2, 4, 8, 16, 64 frames)
 *      with zero-copy GPU-resident state (`preferredOutputLocation: "gpu-buffer"`) on WebGPU!
 *
 * Exact algorithmic delay (before audio buffering):
 *   Step-1:  (PAD_LEFT + lookahead * HOP) / 48000
 *              L=2 -> 52.67 ms, L=4 -> 72.67 ms
 *   Block-B: (PAD_LEFT + (lookahead + B - 1) * HOP) / 48000
 *              L=2, B=4 -> 82.67 ms; L=2, B=8 -> 122.67 ms
 */

import { createFFT, detectWebGPUCapabilities } from "./harmochrono_web.js";

export const SEP_SR = 48000;
export const SEP_N_FFT = 2048;
export const SEP_HOP = 480;
export const SEP_N_BINS = SEP_N_FFT / 2 + 1; // 1025
export const SEP_PAD_LEFT = SEP_N_FFT - SEP_HOP; // 1568

function periodicHann(n) {
  const w = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    w[i] = 0.5 - 0.5 * Math.cos((2.0 * Math.PI * i) / n);
  }
  return w;
}

function exactOlaInvEnv(win, hop) {
  const nFft = win.length;
  const env = new Float64Array(hop);
  for (let k = 0; k < Math.ceil(nFft / hop); k++) {
    const s = k * hop;
    const e = Math.min(nFft, s + hop);
    for (let i = 0; i < e - s; i++) {
      env[i] += win[s + i] * win[s + i];
    }
  }
  const inv = new Float32Array(hop);
  for (let i = 0; i < hop; i++) inv[i] = 1.0 / Math.max(env[i], 1e-12);
  return inv;
}

function numel(shape) {
  return shape.reduce((a, b) => a * b, 1);
}

export class StereoSepWeb {
  constructor(session, ort, { lookaheadFrames = 2 } = {}) {
    this.sess = session;
    this.ort = ort;
    this.sr = SEP_SR;
    this.nFFT = SEP_N_FFT;
    this.hop = SEP_HOP;
    this.nBins = SEP_N_BINS;
    this.padLeft = SEP_PAD_LEFT;
    this.lookahead = Number(lookaheadFrames);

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

    const getShape = (name, fallback) => {
      const m = metaByName[name];
      const dims = m && (Array.isArray(m.shape) ? m.shape : Array.isArray(m.dims) ? m.dims : null);
      if (dims && dims.length > 0 && dims.every((d) => typeof d === "number" && d > 0)) {
        return dims;
      }
      return fallback;
    };

    const names = session.inputNames;
    this.outNames = session.outputNames;
    const outSet = new Set(this.outNames);
    this.isBlockStateCarry = outSet.has("out_conv_0") && outSet.has("out_k_cache_0");
    this.nLayers = names.filter((n) => n.startsWith("ssm_")).length;
    this.nAttn = names.filter((n) => n.startsWith("k_cache_")).length;

    const mInShape = getShape("m_in_ri", [1, 1, this.nBins, 2]);
    this.blockF = mInShape[1] || 1;
    this.algorithmicDelaySamples = this.padLeft + (this.lookahead + this.blockF - 1) * this.hop;
    this.algorithmicDelayMs = (1000.0 * this.algorithmicDelaySamples) / this.sr;

    const K = 46;
    const isPro = this.nLayers === 8;
    const C = isPro ? 480 : 384;
    const N = isPro ? 8 : 4;
    const Hkv = 2;
    const hd = isPro ? 48 : 40;
    const ws = isPro ? [64, 160, 256] : [48, 192];

    this.convShape = getShape("conv_0", [K, C, 3]);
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

    this._fft = createFFT(this.nFFT);
    this.win = periodicHann(this.nFFT);
    this.invEnv = exactOlaInvEnv(this.win, this.hop);

    // Zero-allocation scratch buffers sized for `this.blockF` frames
    const B = this.blockF;
    this._fftRe = new Float64Array(this.nFFT);
    this._fftIm = new Float64Array(this.nFFT);
    this._zeroSpec = new Float32Array(this.nBins * 2);
    this._mInBuf = new Float32Array(B * this.nBins * 2);
    this._sInBuf = new Float32Array(B * this.nBins * 2);
    this._mApplyBuf = new Float32Array(B * this.nBins * 2);
    this._sApplyBuf = new Float32Array(B * this.nBins * 2);
    this._rcBuf = new Float32Array(B * this.halfHd);
    this._rsBuf = new Float32Array(B * this.halfHd);

    this.mHist = new Float32Array(this.padLeft);
    this.sHist = new Float32Array(this.padLeft);
    this.olaVm = new Float32Array(this.nFFT);
    this.olaVs = new Float32Array(this.nFFT);
    const rawDelayLen = this.padLeft + (1 + this.lookahead) * this.hop;
    this.rawMFifo = new Float32Array(rawDelayLen);
    this.rawSFifo = new Float32Array(rawDelayLen);
    this._rawMAlignedBlock = new Float32Array(B * this.hop);
    this._rawSAlignedBlock = new Float32Array(B * this.hop);
    this._emitFlags = new Uint8Array(B);
    this._vocL = new Float32Array(B * this.hop);
    this._vocR = new Float32Array(B * this.hop);
    this._accL = new Float32Array(B * this.hop);
    this._accR = new Float32Array(B * this.hop);
    this._hopM = new Float32Array(this.hop);
    this._hopS = new Float32Array(this.hop);

    // Recurrent state arrays + zero-state reset tensors
    this.convs = Array.from({ length: this.nLayers }, () => new Float32Array(numel(this.convShape)));
    this.ssms = Array.from({ length: this.nLayers }, () => new Float32Array(numel(this.ssmShape)));
    this.ks = this.kShapes.map((s) => new Float32Array(numel(s)));
    this.vs = this.vShapes.map((s) => new Float32Array(numel(s)));
    this.vals = this.valShapes.map((s) => new Float32Array(numel(s)));
    this.slots = new Int32Array(this.nAttn);

    this._zeroStateTensors = {};
    this._statePairs = [];
    this._ownedGpuStates = [];

    const T = ort.Tensor;
    this._feeds = {
      m_in_ri: new T("float32", this._mInBuf, [1, B, this.nBins, 2]),
      s_in_ri: new T("float32", this._sInBuf, [1, B, this.nBins, 2]),
      m_apply_ri: new T("float32", this._mApplyBuf, [1, B, this.nBins, 2]),
      s_apply_ri: new T("float32", this._sApplyBuf, [1, B, this.nBins, 2]),
      rope_cos: new T("float32", this._rcBuf, [B, this.halfHd]),
      rope_sin: new T("float32", this._rsBuf, [B, this.halfHd]),
    };
    for (let i = 0; i < this.nLayers; i++) {
      const ct = new T("float32", this.convs[i], this.convShape);
      const st = new T("float32", this.ssms[i], this.ssmShape);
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
      const kt = new T("float32", this.ks[j], this.kShapes[j]);
      const vt = new T("float32", this.vs[j], this.vShapes[j]);
      const valT = new T("float32", this.vals[j], this.valShapes[j]);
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

    this.provider = "unknown";
    this.gpuResidentState = false;
    this.mFifo = [];
    this.sFifo = [];
    this.framePos = 0;
  }

  static async create(
    ort,
    modelSource,
    { lookaheadFrames = 2, provider = "wasm", wasmThreads = 4, gpuBufferOutputs = true, graphCapture = false } = {}
  ) {
    const caps = await detectWebGPUCapabilities();
    if (ort.env?.wasm) {
      ort.env.wasm.simd = true;
      ort.env.wasm.numThreads = wasmThreads;
    }
    const build = async (useGpuBuf, useCapture) => {
      const opts = {
        executionProviders: [provider],
        graphOptimizationLevel: "all",
      };
      if (provider === "webgpu" && useGpuBuf) {
        opts.preferredOutputLocation = "gpu-buffer";
      }
      if (provider === "webgpu" && useCapture) {
        opts.enableGraphCapture = true;
      }
      const sess = await ort.InferenceSession.create(modelSource, opts);
      const inst = new StereoSepWeb(sess, ort, { lookaheadFrames });
      inst.provider = provider;
      inst.wasmThreads = wasmThreads;
      inst.shaderF16 = caps.shaderF16;
      inst.gpuResidentState = provider === "webgpu" && useGpuBuf && inst.isBlockStateCarry;
      inst.graphCaptured = provider === "webgpu" && useCapture;
      const zL = new Float32Array(inst.blockF * SEP_HOP);
      const zR = new Float32Array(inst.blockF * SEP_HOP);
      if (inst.isBlockStateCarry) {
        await inst.stepBlock(zL, zR);
        await inst.stepBlock(zL, zR);
      } else {
        await inst.step10ms(zL, zR);
        await inst.step10ms(zL, zR);
      }
      inst.reset();
      return inst;
    };
    if (provider === "webgpu" && gpuBufferOutputs) {
      if (graphCapture) {
        try {
          return await build(true, true);
        } catch (_) {}
      }
      try {
        return await build(true, false);
      } catch (_) {
        return await build(false, false);
      }
    }
    return await build(false, false);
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

  async close() {
    this._disposeGpuStates();
    await this.sess.release?.();
  }

  reset() {
    this._disposeGpuStates();
    this.mHist.fill(0);
    this.sHist.fill(0);
    this.olaVm.fill(0);
    this.olaVs.fill(0);
    this.rawMFifo.fill(0);
    this.rawSFifo.fill(0);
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
    this.mFifo = [];
    this.sFifo = [];
    this.framePos = 0;
  }

  _stftChannelOffset(hist, hopArr, outSpec, outOff) {
    const P = this.padLeft;
    const H = this.hop;
    const win = this.win;
    for (let i = 0; i < P; i++) {
      this._fftRe[i] = hist[i] * win[i];
      this._fftIm[i] = 0.0;
    }
    for (let i = 0; i < H; i++) {
      this._fftRe[P + i] = hopArr[i] * win[P + i];
      this._fftIm[P + i] = 0.0;
    }
    hist.copyWithin(0, H);
    hist.set(hopArr, P - H);
    this._fft(this._fftRe, this._fftIm, false);
    const copy = new Float32Array(this.nBins * 2);
    for (let b = 0; b < this.nBins; b++) {
      const re = this._fftRe[b];
      const im = this._fftIm[b];
      outSpec[outOff + 2 * b] = re;
      outSpec[outOff + 2 * b + 1] = im;
      copy[2 * b] = re;
      copy[2 * b + 1] = im;
    }
    return copy;
  }

  _istftAddOffset(deltaSpec, dOff, olaBuf) {
    const N = this.nFFT;
    const win = this.win;
    this._fftRe[0] = deltaSpec[dOff];
    this._fftIm[0] = 0.0;
    this._fftRe[N / 2] = deltaSpec[dOff + (this.nBins - 1) * 2];
    this._fftIm[N / 2] = 0.0;
    for (let b = 1; b < N / 2; b++) {
      const dr = deltaSpec[dOff + 2 * b];
      const di = deltaSpec[dOff + 2 * b + 1];
      this._fftRe[b] = dr;
      this._fftIm[b] = di;
      this._fftRe[N - b] = dr;
      this._fftIm[N - b] = -di;
    }
    this._fft(this._fftRe, this._fftIm, true);
    for (let i = 0; i < N; i++) {
      olaBuf[i] += this._fftRe[i] * win[i];
    }
  }

  /**
   * Process one stereo Block-B chunk (`left[B*480]`, `right[B*480]`) in a single ONNX call
   * with zero-copy on-GPU state carry-over when running WebGPU (`gpu-buffer`).
   */
  async stepBlock(leftBlock, rightBlock) {
    if (!this.isBlockStateCarry) throw new Error("Model is not a Block state-carry ONNX");
    const B = this.blockF;
    const H = this.hop;
    const binStride = this.nBins * 2;
    const twoPi = 2.0 * Math.PI;

    for (let f = 0; f < B; f++) {
      const hopStart = f * H;
      for (let i = 0; i < H; i++) {
        const idx = hopStart + i;
        const l = idx < leftBlock.length ? leftBlock[idx] : 0.0;
        const r = idx < rightBlock.length ? rightBlock[idx] : 0.0;
        this._hopM[i] = 0.5 * (l + r);
        this._hopS[i] = 0.5 * (l - r);
      }
      const xOff = f * binStride;
      const mCopy = this._stftChannelOffset(this.mHist, this._hopM, this._mInBuf, xOff);
      const sCopy = this._stftChannelOffset(this.sHist, this._hopS, this._sInBuf, xOff);

      this.rawMFifo.copyWithin(0, H);
      this.rawMFifo.set(this._hopM, this.rawMFifo.length - H);
      this._rawMAlignedBlock.set(this.rawMFifo.subarray(0, H), hopStart);

      this.rawSFifo.copyWithin(0, H);
      this.rawSFifo.set(this._hopS, this.rawSFifo.length - H);
      this._rawSAlignedBlock.set(this.rawSFifo.subarray(0, H), hopStart);

      const rOff = f * this.halfHd;
      for (let i = 0; i < this.halfHd; i++) {
        const ang = (this.framePos * this.invFreq[i]) % twoPi;
        this._rcBuf[rOff + i] = Math.cos(ang);
        this._rsBuf[rOff + i] = Math.sin(ang);
      }
      this.framePos += 1;

      this.mFifo.push(mCopy);
      this.sFifo.push(sCopy);
      if (this.mFifo.length <= this.lookahead) {
        this._mApplyBuf.fill(0.0, xOff, xOff + binStride);
        this._sApplyBuf.fill(0.0, xOff, xOff + binStride);
        this._emitFlags[f] = 0;
      } else {
        this._mApplyBuf.set(this.mFifo.shift(), xOff);
        this._sApplyBuf.set(this.sFifo.shift(), xOff);
        this._emitFlags[f] = 1;
      }
    }

    const res = await this.sess.run(this._feeds);

    // Zero-copy state carry-over (keeps state tensors permanently in GPU buffers on WebGPU!)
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

    const dVmT = res[this.outNames[0]];
    const dVsT = res[this.outNames[1]];
    const dVm = typeof dVmT.getData === "function" ? await dVmT.getData() : dVmT.data;
    const dVs = typeof dVsT.getData === "function" ? await dVsT.getData() : dVsT.data;

    for (let f = 0; f < B; f++) {
      const hopStart = f * H;
      if (!this._emitFlags[f]) {
        this._vocL.fill(0.0, hopStart, hopStart + H);
        this._vocR.fill(0.0, hopStart, hopStart + H);
        this._accL.fill(0.0, hopStart, hopStart + H);
        this._accR.fill(0.0, hopStart, hopStart + H);
        continue;
      }
      const dOff = f * binStride;
      this._istftAddOffset(dVm, dOff, this.olaVm);
      this._istftAddOffset(dVs, dOff, this.olaVs);
      for (let i = 0; i < H; i++) {
        const mRaw = this._rawMAlignedBlock[hopStart + i];
        const sRaw = this._rawSAlignedBlock[hopStart + i];
        const vm = mRaw + this.olaVm[i] * this.invEnv[i];
        const vs = sRaw + this.olaVs[i] * this.invEnv[i];
        const vl = vm + vs;
        const vr = vm - vs;
        const ml = mRaw + sRaw;
        const mr = mRaw - sRaw;
        const svl = Number.isFinite(vl) ? vl : 0.0;
        const svr = Number.isFinite(vr) ? vr : 0.0;
        this._vocL[hopStart + i] = svl;
        this._vocR[hopStart + i] = svr;
        this._accL[hopStart + i] = ml - svl;
        this._accR[hopStart + i] = mr - svr;
      }
      this.olaVm.copyWithin(0, H);
      this.olaVm.fill(0.0, this.nFFT - H);
      this.olaVs.copyWithin(0, H);
      this.olaVs.fill(0.0, this.nFFT - H);
    }

    if (dVmT && typeof dVmT.dispose === "function") dVmT.dispose();
    if (dVsT && typeof dVsT.dispose === "function") dVsT.dispose();

    return { vocL: this._vocL, vocR: this._vocR, accL: this._accL, accR: this._accR };
  }

  /**
   * Process one stereo 10 ms hop (`left[480]`, `right[480]`) for Step-1 ring-buffer ONNX.
   */
  async step10ms(left, right) {
    if (this.isBlockStateCarry) throw new Error("Use stepBlock() for Block state-carry ONNX");
    const H = this.hop;
    for (let i = 0; i < H; i++) {
      const l = i < left.length ? left[i] : 0.0;
      const r = i < right.length ? right[i] : 0.0;
      this._hopM[i] = 0.5 * (l + r);
      this._hopS[i] = 0.5 * (l - r);
    }

    const mCopy = this._stftChannelOffset(this.mHist, this._hopM, this._mInBuf, 0);
    const sCopy = this._stftChannelOffset(this.sHist, this._hopS, this._sInBuf, 0);

    this.rawMFifo.copyWithin(0, H);
    this.rawMFifo.set(this._hopM, this.rawMFifo.length - H);
    this._rawMAlignedBlock.set(this.rawMFifo.subarray(0, H), 0);

    this.rawSFifo.copyWithin(0, H);
    this.rawSFifo.set(this._hopS, this.rawSFifo.length - H);
    this._rawSAlignedBlock.set(this.rawSFifo.subarray(0, H), 0);

    const twoPi = 2.0 * Math.PI;
    for (let i = 0; i < this.halfHd; i++) {
      const ang = (this.framePos * this.invFreq[i]) % twoPi;
      this._rcBuf[i] = Math.cos(ang);
      this._rsBuf[i] = Math.sin(ang);
    }
    this.framePos += 1;

    this.mFifo.push(mCopy);
    this.sFifo.push(sCopy);
    let emit = false;
    if (this.mFifo.length <= this.lookahead) {
      this._mApplyBuf.set(this._zeroSpec);
      this._sApplyBuf.set(this._zeroSpec);
    } else {
      this._mApplyBuf.set(this.mFifo.shift());
      this._sApplyBuf.set(this.sFifo.shift());
      emit = true;
    }

    const res = await this.sess.run(this._feeds);
    const dVm = res[this.outNames[0]].data;
    const dVs = res[this.outNames[1]].data;

    const [K, C, cpad] = this.convShape;
    for (let i = 0; i < this.nLayers; i++) {
      const uCur = res[this.outNames[2 + i]].data;
      const cv = this.convs[i];
      for (let kc = 0; kc < K * C; kc++) {
        const base = kc * cpad;
        for (let p = 0; p < cpad - 1; p++) cv[base + p] = cv[base + p + 1];
        cv[base + cpad - 1] = uCur[kc];
      }
      this.ssms[i].set(res[this.outNames[2 + this.nLayers + i]].data);
    }

    const kvBase = 2 + 2 * this.nLayers;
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
      this._istftAddOffset(dVm, 0, this.olaVm);
      this._istftAddOffset(dVs, 0, this.olaVs);
    }

    for (let i = 0; i < this.outNames.length; i++) {
      const t = res[this.outNames[i]];
      if (t && typeof t.dispose === "function") t.dispose();
    }

    if (!emit) {
      this._vocL.fill(0);
      this._vocR.fill(0);
      this._accL.fill(0);
      this._accR.fill(0);
      return { vocL: this._vocL, vocR: this._vocR, accL: this._accL, accR: this._accR, emit: false };
    }

    for (let i = 0; i < H; i++) {
      const mRaw = this._rawMAlignedBlock[i];
      const sRaw = this._rawSAlignedBlock[i];
      const vm = mRaw + this.olaVm[i] * this.invEnv[i];
      const vs = sRaw + this.olaVs[i] * this.invEnv[i];
      const vl = vm + vs;
      const vr = vm - vs;
      const ml = mRaw + sRaw;
      const mr = mRaw - sRaw;
      const svl = Number.isFinite(vl) ? vl : 0.0;
      const svr = Number.isFinite(vr) ? vr : 0.0;
      this._vocL[i] = svl;
      this._vocR[i] = svr;
      this._accL[i] = ml - svl;
      this._accR[i] = mr - svr;
    }
    this.olaVm.copyWithin(0, H);
    this.olaVm.fill(0.0, this.nFFT - H);
    this.olaVs.copyWithin(0, H);
    this.olaVs.fill(0.0, this.nFFT - H);

    return { vocL: this._vocL, vocR: this._vocR, accL: this._accL, accR: this._accR, emit: true };
  }
}
