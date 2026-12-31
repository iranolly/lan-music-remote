/**
 * Stateful anti-aliasing windowed-sinc sample-rate converter for real-time audio streams.
 *
 * Handles arbitrary Chrome AudioContext rates (44.1 kHz, 48 kHz, 96 kHz) <-> Model rates (16 kHz, 48 kHz)
 * with continuous phase across AudioWorklet 128-sample render quanta and zero block-edge clicks.
 */

export class StatefulResampler {
  constructor(srcRate, dstRate, { taps = 16 } = {}) {
    this.srcRate = Number(srcRate);
    this.dstRate = Number(dstRate);
    this.bypass = this.srcRate === this.dstRate;
    this.ratio = this.srcRate / this.dstRate; // input samples per output sample
    this.halfTaps = Math.max(4, taps | 0);
    this.cutoff = Math.min(0.95, 0.92 * Math.min(1.0, this.dstRate / this.srcRate));
    // Pre-computed Kaiser/Blackman-windowed sinc table (256 fractional phases)
    this.nPhases = 256;
    this.kernelLen = this.halfTaps * 2;
    this.table = new Float32Array(this.nPhases * this.kernelLen);
    this._buildTable();

    // Persistent tail buffer of length `kernelLen` for seamless chunk boundaries
    this.hist = new Float32Array(this.kernelLen);
    this.phase = 0.0; // fractional position in [0, 1) relative to current block
    this._scratchIn = new Float32Array(4096);
    this._scratchOut = new Float32Array(4096);
  }

  _buildTable() {
    const H = this.halfTaps;
    const L = this.kernelLen;
    const fc = this.cutoff;
    for (let p = 0; p < this.nPhases; p++) {
      const frac = p / this.nPhases;
      const base = p * L;
      let sum = 0.0;
      for (let k = 0; k < L; k++) {
        const x = k - H + 1 - frac;
        const t = x * fc;
        const sinc = Math.abs(t) < 1e-8 ? 1.0 : Math.sin(Math.PI * t) / (Math.PI * t);
        // Blackman window over [-H, H]
        const u = (k - frac) / (L - 1);
        const win =
          u < 0.0 || u > 1.0
            ? 0.0
            : 0.42 - 0.5 * Math.cos(2.0 * Math.PI * u) + 0.08 * Math.cos(4.0 * Math.PI * u);
        const w = sinc * win * fc;
        this.table[base + k] = w;
        sum += w;
      }
      const inv = sum > 1e-9 ? 1.0 / sum : 1.0;
      for (let k = 0; k < L; k++) this.table[base + k] *= inv;
    }
  }

  reset() {
    this.hist.fill(0);
    this.phase = 0.0;
  }

  /**
   * Resample `input` chunk (`Float32Array`) and return a `Float32Array` view of output samples.
   * Note: returned subarray shares internal scratch buffer; copy before next call if persisting.
   */
  process(input) {
    if (this.bypass) return input;
    const nIn = input.length;
    const L = this.kernelLen;
    const total = L + nIn;
    if (this._scratchIn.length < total) {
      this._scratchIn = new Float32Array(total * 2);
    }
    this._scratchIn.set(this.hist, 0);
    this._scratchIn.set(input, L);

    const maxOut = Math.ceil(nIn / this.ratio) + 4;
    if (this._scratchOut.length < maxOut) {
      this._scratchOut = new Float32Array(maxOut * 2);
    }

    const H = this.halfTaps;
    const ratio = this.ratio;
    const nPhases = this.nPhases;
    const tbl = this.table;
    const buf = this._scratchIn;
    let pos = this.phase;
    let outIdx = 0;

    // Emit all outputs whose full kernel support fits in [0, total)
    const limit = nIn;
    while (pos < limit) {
      const idx = Math.floor(pos);
      const frac = pos - idx;
      let phaseBin = Math.floor(frac * nPhases);
      if (phaseBin >= nPhases) phaseBin = nPhases - 1;
      const base = phaseBin * L;
      // Center kernel around `idx + H` inside `buf` (`idx` starts at 0 -> `start = idx + 1`)
      const start = idx + 1;
      let acc = 0.0;
      for (let k = 0; k < L; k++) {
        acc += buf[start + k] * tbl[base + k];
      }
      this._scratchOut[outIdx++] = acc;
      pos += ratio;
    }

    this.phase = pos - nIn;
    // Save last `L` samples into `hist`
    this.hist.set(buf.subarray(total - L, total), 0);
    return this._scratchOut.subarray(0, outIdx);
  }
}
