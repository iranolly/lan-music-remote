/**
 * Transparent stereo soft-knee peak limiter & gain smoother for HarmoChrono Studio.
 *
 * Prevents digital clipping when users boost Vocals / Music sliders up to 150%
 * or mix wet/dry signals, with zero per-call heap allocations.
 */

export class StereoPeakLimiter {
  constructor(sampleRate = 48000, { ceiling = 0.96, threshold = 0.82, releaseMs = 80.0 } = {}) {
    this.sampleRate = sampleRate;
    this.ceiling = ceiling;
    this.threshold = threshold;
    this.releaseCoeff = Math.exp(-1.0 / (Math.max(1.0, releaseMs) * 0.001 * sampleRate));
    this.env = 0.0;
    this.lastGain = 1.0;
  }

  reset() {
    this.env = 0.0;
    this.lastGain = 1.0;
  }

  /**
   * Process stereo buffers in-place. Returns minimum gain reduction applied in this block.
   */
  processInPlace(left, right) {
    const n = Math.min(left.length, right.length);
    const thr = this.threshold;
    const ceil = this.ceiling;
    const rel = this.releaseCoeff;
    let env = this.env;
    let minGain = 1.0;

    for (let i = 0; i < n; i++) {
      const aL = Math.abs(left[i]);
      const aR = Math.abs(right[i]);
      const peak = aL > aR ? aL : aR;
      if (peak > env) {
        env = peak; // instant attack to catch hard transients
      } else {
        env = env * rel + peak * (1.0 - rel);
      }

      let gain = 1.0;
      if (env > thr) {
        // Soft-knee saturation curve converging smoothly toward `ceiling`
        const over = env - thr;
        const kneeRoom = ceil - thr;
        const target = thr + kneeRoom * Math.tanh(over / Math.max(1e-6, kneeRoom));
        gain = target / env;
      }

      let l = left[i] * gain;
      let r = right[i] * gain;
      // Final hard safety clamp at +/-0.995
      if (l > 0.995) l = 0.995;
      else if (l < -0.995) l = -0.995;
      if (r > 0.995) r = 0.995;
      else if (r < -0.995) r = -0.995;
      left[i] = l;
      right[i] = r;
      if (gain < minGain) minGain = gain;
    }

    this.env = env;
    this.lastGain = minGain;
    return minGain;
  }
}
