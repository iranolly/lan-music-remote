/**
 * Runs one local recording through a loaded stream in as many pushes as needed.
 *
 * chrome.runtime messages are limited to 64 MiB, so the side panel sends a file in short segments.
 * Resampler and model state carry over between pushes, so the segment length does not change the result.
 */

import { StatefulResampler } from "./resampler.js";

const EMPTY = new Float32Array(0);

function concat(a, b) {
  if (!a.length) return b;
  if (!b.length) return a;
  const out = new Float32Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/** StatefulResampler with its own filter delay removed from the start of the signal. */
class AlignedResampler {
  constructor(srcRate, dstRate) {
    this.rs = new StatefulResampler(srcRate, dstRate);
    this.lead = this.rs.bypass ? 0 : Math.round((this.rs.halfTaps * dstRate) / srcRate);
  }

  push(x) {
    const y = new Float32Array(this.rs.process(x)); // process() returns a view of its scratch buffer
    const drop = Math.min(this.lead, y.length);
    this.lead -= drop;
    return drop ? y.slice(drop) : y;
  }

  flush() {
    return this.rs.bypass ? EMPTY : this.push(new Float32Array(this.rs.halfTaps * 2));
  }
}

export class OfflinePass {
  constructor(stream, spec, sampleRate) {
    this.stream = stream;
    this.spec = spec;
    this.sampleRate = sampleRate;
    this.stereo = spec.kind === "sep";
    this.blockLen = spec.blockFrames * spec.hop;
    const padLeft = spec.nFft - spec.hop;
    this.delay = padLeft + spec.lookaheadFrames * spec.hop; // model delay still to drop from the output
    this.flushFrames = Math.ceil(padLeft / spec.hop) + spec.lookaheadFrames + 2;
    this.inL = new AlignedResampler(sampleRate, spec.sampleRate);
    this.inR = new AlignedResampler(sampleRate, spec.sampleRate);
    this.restL = EMPTY; // input waiting for a full block
    this.restR = EMPTY;
    this.received = 0; // samples at the file rate
    this.fed = 0; // samples at the model rate, including the silence that flushes the model
    this.emitted = 0;
    this.stepMs = 0;
    this.maxComplementErr = 0;
    stream.reset();
  }

  /** Model-rate length of the audio received so far. */
  get length() {
    return Math.round((this.received * this.spec.sampleRate) / this.sampleRate);
  }

  /**
   * Returns the output that is ready: `aL, aR` = clean voice or vocals, `bL, bR` = original or accompaniment.
   * Mono tools return the same array for left and right. After the `last` push all outputs add up to `length`.
   */
  async push(left, right = left, last = false) {
    this.received += left.length;
    let l = this.inL.push(left);
    let r = this.inR.push(right);
    if (last) {
      const total = this.length;
      const { hop, blockFrames } = this.spec;
      const frames = Math.ceil(total / hop) + this.flushFrames;
      const end = Math.ceil(frames / blockFrames) * this.blockLen;
      const finish = (x, tail) => {
        const out = new Float32Array(end - this.fed);
        out.set(concat(x, tail).subarray(0, total - this.fed));
        return out;
      };
      l = finish(l, this.inL.flush());
      r = finish(r, this.inR.flush());
    }
    const out = await this._run(l, r);
    if (!last) return out;
    const keep = out.aL.length - (this.emitted - this.length);
    this.emitted = this.length;
    return mapOutputs(out, (x) => x.slice(0, keep));
  }

  async _run(l, r) {
    this.fed += l.length;
    const inL = concat(this.restL, l);
    const inR = concat(this.restR, r);
    const n = Math.floor(inL.length / this.blockLen) * this.blockLen;
    const aL = new Float32Array(n);
    const bL = new Float32Array(n);
    const aR = this.stereo ? new Float32Array(n) : aL;
    const bR = this.stereo ? new Float32Array(n) : bL;
    for (let off = 0; off < n; off += this.blockLen) {
      const t0 = performance.now();
      const y = await this._step(inL.subarray(off, off + this.blockLen), inR.subarray(off, off + this.blockLen));
      this.stepMs += performance.now() - t0;
      aL.set(y.aL, off);
      bL.set(y.bL, off);
      if (this.stereo) {
        aR.set(y.aR, off);
        bR.set(y.bR, off);
        this._checkComplement(y);
      }
    }
    this.restL = inL.slice(n);
    this.restR = inR.slice(n);
    const drop = Math.min(this.delay, n);
    this.delay -= drop;
    this.emitted += n - drop;
    return mapOutputs({ aL, aR, bL, bR }, (x) => (drop ? x.slice(drop) : x));
  }

  async _step(l, r) {
    const { stream } = this;
    const block = stream.isBlockStateCarry;
    if (this.stereo) {
      const y = block ? await stream.stepBlock(l, r) : await stream.step10ms(l, r);
      return { aL: y.vocL, aR: y.vocR, bL: y.accL, bR: y.accR };
    }
    const mono = new Float32Array(l.length);
    for (let i = 0; i < mono.length; i++) mono[i] = 0.5 * (l[i] + r[i]);
    const y = block ? await stream.stepBlock(mono) : await stream.step10ms(mono);
    return {
      aL: this.spec.kind === "tse" ? y.audio : y,
      bL: block ? stream._rawAlignedBlock : stream._rawAligned,
    };
  }

  /** Vocals plus accompaniment must add up to the delayed input on every emitted frame. */
  _checkComplement(y) {
    const { stream } = this;
    if (!stream.isBlockStateCarry) return;
    const { hop, blockFrames } = this.spec;
    for (let f = 0; f < blockFrames; f++) {
      if (!stream._emitFlags[f]) continue;
      for (let i = f * hop; i < (f + 1) * hop; i++) {
        const mid = stream._rawMAlignedBlock[i];
        const side = stream._rawSAlignedBlock[i];
        this.maxComplementErr = Math.max(
          this.maxComplementErr,
          Math.abs(y.aL[i] + y.bL[i] - (mid + side)),
          Math.abs(y.aR[i] + y.bR[i] - (mid - side))
        );
      }
    }
  }
}

/** Apply `fn` once per distinct array, so mono outputs stay shared between left and right. */
function mapOutputs({ aL, aR, bL, bR }, fn) {
  const a = fn(aL);
  const b = fn(bL);
  return { aL: a, aR: aR === aL ? a : fn(aR), bL: b, bR: bR === bL ? b : fn(bR) };
}
