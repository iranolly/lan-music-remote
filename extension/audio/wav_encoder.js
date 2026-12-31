/**
 * Pure-JS 16-bit PCM WAV encoder for Local Audio Sandbox export.
 * Strictly used for user-selected local files — NEVER for tabCapture streams.
 */

function writeAscii(view, offset, str) {
  for (let i = 0; i < str.length; i++) {
    view.setUint8(offset + i, str.charCodeAt(i));
  }
}

/**
 * Encode mono or stereo Float32Arrays to a standard RIFF/WAVE PCM16 ArrayBuffer.
 */
export function encodeWavPcm16(left, right = null, sampleRate = 48000) {
  const channels = right ? 2 : 1;
  const numFrames = right ? Math.min(left.length, right.length) : left.length;
  const bytesPerSample = 2;
  const dataSize = numFrames * channels * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  writeAscii(view, 0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(view, 8, "WAVE");
  writeAscii(view, 12, "fmt ");
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, 1, true);  // AudioFormat = 1 (PCM)
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * bytesPerSample, true);
  view.setUint16(32, channels * bytesPerSample, true);
  view.setUint16(34, 16, true); // BitsPerSample
  writeAscii(view, 36, "data");
  view.setUint32(40, dataSize, true);

  let off = 44;
  if (channels === 2) {
    for (let i = 0; i < numFrames; i++) {
      const l = Math.max(-1.0, Math.min(1.0, left[i]));
      const r = Math.max(-1.0, Math.min(1.0, right[i]));
      view.setInt16(off, l < 0 ? Math.round(l * 32768) : Math.round(l * 32767), true);
      off += 2;
      view.setInt16(off, r < 0 ? Math.round(r * 32768) : Math.round(r * 32767), true);
      off += 2;
    }
  } else {
    for (let i = 0; i < numFrames; i++) {
      const s = Math.max(-1.0, Math.min(1.0, left[i]));
      view.setInt16(off, s < 0 ? Math.round(s * 32768) : Math.round(s * 32767), true);
      off += 2;
    }
  }
  return buffer;
}

/**
 * Compact JSON-safe Int16 base64 transport for Chrome MV3 runtime messaging.
 */
export function packPcm16Base64(f32) {
  const i16 = new Int16Array(f32.length);
  for (let i = 0; i < f32.length; i++) {
    const s = Math.max(-1.0, Math.min(1.0, f32[i]));
    i16[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
  }
  const u8 = new Uint8Array(i16.buffer);
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < u8.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, u8.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

export function unpackPcm16Base64(b64) {
  const bin = atob(b64);
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  const i16 = new Int16Array(u8.buffer, u8.byteOffset, Math.floor(u8.byteLength / 2));
  const f32 = new Float32Array(i16.length);
  for (let i = 0; i < i16.length; i++) f32[i] = i16[i] / 32768.0;
  return f32;
}
