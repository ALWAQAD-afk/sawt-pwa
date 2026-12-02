"use strict";

importScripts("./vendor/lame.min.js");

function clampBitrateForSampleRate(sampleRate, bitrate) {
  // MPEG-1 (32/44.1/48 kHz): 32..320 kbps
  // MPEG-2 (16/22.05/24 kHz): 8..160 kbps
  // MPEG-2.5 (8/11.025/12 kHz): 8..64 kbps
  if (sampleRate <= 12000) {
    return Math.min(Math.max(bitrate, 16), 64);
  }
  if (sampleRate <= 24000) {
    return Math.min(Math.max(bitrate, 24), 160);
  }
  return Math.min(Math.max(bitrate, 32), 320);
}

function trimSilence(channels, sampleRate) {
  const threshold = 0.008; // ~ -42 dBFS
  const len = channels[0].length;
  const pad = Math.min(Math.floor(sampleRate * 0.12), Math.floor(len * 0.05));
  let start = 0;
  let end = len - 1;

  outerStart: for (let i = 0; i < len; i++) {
    for (let c = 0; c < channels.length; c++) {
      if (Math.abs(channels[c][i]) > threshold) {
        start = i;
        break outerStart;
      }
    }
  }

  outerEnd: for (let i = len - 1; i >= start; i--) {
    for (let c = 0; c < channels.length; c++) {
      if (Math.abs(channels[c][i]) > threshold) {
        end = i;
        break outerEnd;
      }
    }
  }

  start = Math.max(0, start - pad);
  end = Math.min(len - 1, end + pad);

  // If almost everything is silent, keep original to avoid empty output
  if (end - start < Math.min(sampleRate * 0.2, len * 0.2)) {
    return channels;
  }

  return channels.map((ch) => ch.subarray(start, end + 1));
}

function normalizePeak(channels) {
  let peak = 0;
  for (let c = 0; c < channels.length; c++) {
    const ch = channels[c];
    for (let i = 0; i < ch.length; i++) {
      const v = Math.abs(ch[i]);
      if (v > peak) peak = v;
    }
  }
  if (peak < 0.0001) return channels;
  const target = 0.89125; // -1 dBFS
  const gain = target / peak;
  if (Math.abs(gain - 1) < 0.02) return channels;

  return channels.map((ch) => {
    const out = new Float32Array(ch.length);
    for (let i = 0; i < ch.length; i++) {
      const s = ch[i] * gain;
      out[i] = s > 1 ? 1 : s < -1 ? -1 : s;
    }
    return out;
  });
}

function floatToInt16(float32) {
  const out = new Int16Array(float32.length);
  for (let i = 0; i < float32.length; i++) {
    let s = float32[i];
    if (s > 1) s = 1;
    else if (s < -1) s = -1;
    out[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
  }
  return out;
}

function encodeMp3(channels, sampleRate, bitrate, jobId) {
  const numChannels = channels.length >= 2 ? 2 : 1;
  const safeBitrate = clampBitrateForSampleRate(sampleRate, bitrate);
  const encoder = new lamejs.Mp3Encoder(numChannels, sampleRate, safeBitrate);

  const left16 = floatToInt16(channels[0]);
  const right16 = numChannels === 2 ? floatToInt16(channels[1]) : null;

  const blockSize = 1152;
  const chunks = [];
  let totalBytes = 0;
  const totalSamples = left16.length;
  let lastReported = -1;

  for (let i = 0; i < totalSamples; i += blockSize) {
    const l = left16.subarray(i, i + blockSize);
    const mp3buf = numChannels === 2
      ? encoder.encodeBuffer(l, right16.subarray(i, i + blockSize))
      : encoder.encodeBuffer(l);

    if (mp3buf.length > 0) {
      const u8 = new Uint8Array(mp3buf.buffer, mp3buf.byteOffset, mp3buf.byteLength).slice();
      chunks.push(u8);
      totalBytes += u8.byteLength;
    }

    const pct = Math.min(99, Math.floor((i / totalSamples) * 100));
    if (pct !== lastReported && pct % 2 === 0) {
      lastReported = pct;
      self.postMessage({ type: "progress", jobId, percent: pct });
    }
  }

  const endBuf = encoder.flush();
  if (endBuf.length > 0) {
    const u8 = new Uint8Array(endBuf.buffer, endBuf.byteOffset, endBuf.byteLength).slice();
    chunks.push(u8);
    totalBytes += u8.byteLength;
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    merged.set(chunks[i], offset);
    offset += chunks[i].byteLength;
  }

  return {
    buffer: merged.buffer,
    mime: "audio/mpeg",
    ext: "mp3",
    actualBitrate: safeBitrate,
    duration: totalSamples / sampleRate,
  };
}

function encodeWav(channels, sampleRate, bitDepth, jobId) {
  const numChannels = channels.length >= 2 ? 2 : 1;
  const totalSamples = channels[0].length;
  const bytesPerSample = bitDepth === 8 ? 1 : 2;
  const dataSize = totalSamples * numChannels * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeStr = (off, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
  };

  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * numChannels * bytesPerSample, true);
  view.setUint16(32, numChannels * bytesPerSample, true);
  view.setUint16(34, bitDepth, true);
  writeStr(36, "data");
  view.setUint32(40, dataSize, true);

  let pos = 44;
  const stepReport = Math.max(1, Math.floor(totalSamples / 25));

  if (bitDepth === 8) {
    for (let i = 0; i < totalSamples; i++) {
      for (let c = 0; c < numChannels; c++) {
        let s = channels[c][i];
        if (s > 1) s = 1;
        else if (s < -1) s = -1;
        view.setUint8(pos++, Math.round((s + 1) * 127.5));
      }
      if (i % stepReport === 0) {
        self.postMessage({ type: "progress", jobId, percent: Math.min(99, Math.floor((i / totalSamples) * 100)) });
      }
    }
  } else {
    for (let i = 0; i < totalSamples; i++) {
      for (let c = 0; c < numChannels; c++) {
        let s = channels[c][i];
        if (s > 1) s = 1;
        else if (s < -1) s = -1;
        view.setInt16(pos, s < 0 ? Math.round(s * 32768) : Math.round(s * 32767), true);
        pos += 2;
      }
      if (i % stepReport === 0) {
        self.postMessage({ type: "progress", jobId, percent: Math.min(99, Math.floor((i / totalSamples) * 100)) });
      }
    }
  }

  return {
    buffer,
    mime: "audio/wav",
    ext: "wav",
    actualBitrate: Math.round((sampleRate * numChannels * bitDepth) / 1000),
    duration: totalSamples / sampleRate,
  };
}

self.onmessage = function (event) {
  const { jobId, channelBuffers, sampleRate, format, bitrate, trim, normalize } = event.data;

  try {
    let channels = channelBuffers.map((buf) => new Float32Array(buf));

    if (trim) {
      channels = trimSilence(channels, sampleRate);
    }

    if (normalize) {
      channels = normalizePeak(channels);
    }

    let result;
    if (format === "wav16") {
      result = encodeWav(channels, sampleRate, 16, jobId);
    } else if (format === "wav8") {
      result = encodeWav(channels, sampleRate, 8, jobId);
    } else {
      result = encodeMp3(channels, sampleRate, bitrate || 128, jobId);
    }

    self.postMessage({ type: "progress", jobId, percent: 100 });
    self.postMessage(
      {
        type: "done",
        jobId,
        buffer: result.buffer,
        mime: result.mime,
        ext: result.ext,
        actualBitrate: result.actualBitrate,
        duration: result.duration,
        sampleRate,
        channels: channels.length,
      },
      [result.buffer]
    );
  } catch (err) {
    self.postMessage({
      type: "error",
      jobId,
      message: err && err.message ? err.message : String(err),
    });
  }
};
