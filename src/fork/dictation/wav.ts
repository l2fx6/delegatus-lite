/* What whisper.cpp reads directly: 16 kHz mono 16-bit PCM in a WAV. The
   browser records at the device rate (44.1 or 48 kHz), so the composer
   resamples here and the server needs no ffmpeg. Shared by the browser and
   the route, so it stays free of DOM and Node APIs. */

export const WHISPER_RATE = 16_000;

/** Linear resampling with a box average when shrinking: speech sits far
    below 8 kHz, so this is plenty for recognition and costs nothing. */
export function resample(input: Float32Array, fromRate: number, toRate = WHISPER_RATE): Float32Array {
  if (fromRate === toRate || input.length === 0) return input.slice();
  const ratio = fromRate / toRate;
  const length = Math.floor(input.length / ratio);
  const out = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const start = i * ratio;
    const end = Math.min(input.length, start + ratio);
    if (ratio > 1) {
      let sum = 0;
      let count = 0;
      for (let j = Math.floor(start); j < end; j++) {
        sum += input[j];
        count++;
      }
      out[i] = count ? sum / count : 0;
    } else {
      const left = Math.floor(start);
      const right = Math.min(left + 1, input.length - 1);
      const frac = start - left;
      out[i] = input[left] * (1 - frac) + input[right] * frac;
    }
  }
  return out;
}

/** Float samples (−1..1) → a 16-bit mono WAV. A quiet recording is raised,
    at most eightfold, so a laptop microphone across the desk still reads. */
export function encodeWav(samples: Float32Array, rate = WHISPER_RATE): Uint8Array {
  let peak = 0;
  for (const value of samples) peak = Math.max(peak, Math.abs(value));
  const gain = peak > 0 && peak < 0.5 ? Math.min(0.9 / peak, 8) : 1;
  const bytes = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(bytes.buffer);
  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const value = Math.max(-1, Math.min(1, samples[i] * gain));
    view.setInt16(44 + i * 2, value < 0 ? value * 0x8000 : value * 0x7fff, true);
  }
  return bytes;
}

export function isWav(bytes: Uint8Array): boolean {
  if (bytes.length < 44) return false;
  const tag = (offset: number) => String.fromCharCode(...bytes.subarray(offset, offset + 4));
  return tag(0) === "RIFF" && tag(8) === "WAVE";
}
