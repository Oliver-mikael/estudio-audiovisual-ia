import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MP4_AUDIO_CODEC,
  MP4_VIDEO_CODEC,
  VideoExporter,
  buildExportFileName,
  describeExportFormat,
  planAudioCodec,
} from '../engine/exporter';
import { NARRATION_SAMPLE_RATE } from '../engine/audioTrack';
import { Project } from '../types';

const project = (): Project => ({
  id: 'p34',
  title: 'Prueba MP4',
  description: '',
  createdAt: 0,
  updatedAt: 0,
  angles: [],
  sources: [],
  mediaAssets: [],
  script: {
    title: 'g',
    summary: '',
    targetAudience: '',
    tone: 'Divulgativo',
    scenes: [
      {
        id: 's1',
        title: 'Una',
        narrationText: 'Texto',
        visualIntent: 'x',
        cameraMotion: 'Static',
        transition: 'Cut',
        durationSeconds: 0.5,
      },
    ],
  },
  settings: { fps: 10, resolution: { width: 320, height: 180 }, aspectRatio: '16:9' },
});

class DeterministicChunk {
  public readonly type: 'key' | 'delta';
  public readonly timestamp: number;
  public readonly duration: number;
  public readonly byteLength: number;
  private readonly data: Uint8Array;

  constructor(init: { type: 'key' | 'delta'; timestamp: number; duration: number; data: Uint8Array }) {
    this.type = init.type;
    this.timestamp = init.timestamp;
    this.duration = init.duration;
    this.data = new Uint8Array(init.data);
    this.byteLength = this.data.byteLength;
  }

  copyTo(dest: ArrayBuffer | ArrayBufferView): void {
    const out =
      dest instanceof ArrayBuffer
        ? new Uint8Array(dest)
        : new Uint8Array(dest.buffer, dest.byteOffset, dest.byteLength);
    out.set(this.data);
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('exportación MP4/H.264', () => {
  it('pide el perfil avc1.42E01E y nombra el archivo con .mp4', () => {
    expect(MP4_VIDEO_CODEC).toBe('avc1.42E01E');
    expect(buildExportFileName({ ...project(), settings: { fps: 30, resolution: { width: 1280, height: 720 }, aspectRatio: '16:9' } }, 'mp4')).toBe('prueba-mp4-720p.mp4');
  });

  it('prefiere AAC-LC (mp4a.40.2) para el audio del MP4', async () => {
    expect(MP4_AUDIO_CODEC).toBe('mp4a.40.2');
    // En Node no existe AudioEncoder: no hay ningún plan de audio posible, igual
    // que en un navegador sin WebCodecs (el MP4 se rechaza con su propio aviso).
    expect(await planAudioCodec('mp4')).toBeNull();
    expect(await planAudioCodec('webm')).toBeNull();
  });

  it('explica que falta H.264 en WebCodecs cuando el navegador no lo soporta', async () => {
    // En Node no existen VideoEncoder/AudioEncoder: el mismo camino que un navegador sin H.264.
    const mp4 = await describeExportFormat(project(), false, 'mp4');
    expect(mp4.container).toBe('MP4');
    expect(mp4.requestedContainer).toBe('mp4');
    expect(mp4.supported).toBe(false);
    expect(mp4.usedWebCodecs).toBe(false);
    expect(mp4.message).toMatch(/H\.264/);
    expect(mp4.message).toMatch(/WebM/);
    expect(mp4.audioNote).toBeNull();
  });

  it('mantiene WebM como respaldo con MediaRecorder', async () => {
    const webm = await describeExportFormat(project(), false, 'webm');
    expect(webm.container).toBe('WebM');
    expect(webm.supported).toBe(true);
    expect(webm.usedWebCodecs).toBe(false);
    expect(webm.mode).toMatch(/MediaRecorder/);
    expect(webm.message).toBeNull();
  });

  it('detecta y reporta MP4_AUDIO_UNSUPPORTED_MESSAGE cuando AudioEncoder falla el sondeo real de flush()', async () => {
    vi.stubGlobal('VideoEncoder', class {
      static async isConfigSupported(cfg: { codec: string }) {
        return { supported: cfg.codec === MP4_VIDEO_CODEC };
      }
    });
    vi.stubGlobal('VideoFrame', class {});
    vi.stubGlobal('AudioData', class {
      constructor(public init: unknown) {}
      close() {}
    });
    vi.stubGlobal('AudioEncoder', class {
      static async isConfigSupported() {
        return { supported: true };
      }
      configure() {}
      encode() {}
      async flush() {
        throw new Error('NotSupportedError: simulated missing AAC encoder');
      }
      close() {}
    });

    const info = await describeExportFormat(project(), true, 'mp4');
    expect(info.supported).toBe(false);
    expect(info.message).toContain('AAC ni Opus para el MP4');
  });

  it('entrega timestamps y paquetes codificados al muxer MP4 usando dobles WebCodecs deterministas (sin FFmpeg)', async () => {
    const canvasCtx = new Proxy(
      {
        measureText: (t: string) => ({ width: t.length * 8 }),
        createLinearGradient: () => ({ addColorStop() {} }),
        createRadialGradient: () => ({ addColorStop() {} }),
        getImageData: (_x: number, _y: number, w: number, h: number) => ({
          data: new Uint8ClampedArray(Math.max(1, w * h * 4)),
        }),
      } as Record<string, unknown>,
      {
        get(target, prop: string) {
          if (prop in target) return target[prop];
          return () => undefined;
        },
        set(target, prop: string, value) {
          target[prop] = value;
          return true;
        },
      }
    );
    vi.stubGlobal('document', {
      createElement: () => ({
        width: 320,
        height: 180,
        getContext: () => canvasCtx,
        toBlob: (cb: (b: Blob | null) => void) => cb(new Blob([new Uint8Array([1, 2])], { type: 'image/jpeg' })),
      }),
    });

    const videoEncodedTimestamps: number[] = [];
    const audioEncodedTimestamps: number[] = [];

    vi.stubGlobal('EncodedVideoChunk', DeterministicChunk);
    vi.stubGlobal('EncodedAudioChunk', DeterministicChunk);
    vi.stubGlobal('VideoFrame', class {
      timestamp: number;
      duration: number;
      constructor(_canvas: unknown, init: { timestamp: number; duration: number }) {
        this.timestamp = init.timestamp;
        this.duration = init.duration;
      }
      close() {}
    });
    vi.stubGlobal('VideoEncoder', class {
      static async isConfigSupported(cfg: { codec: string }) {
        return { supported: cfg.codec === MP4_VIDEO_CODEC };
      }
      private outputCb: (chunk: DeterministicChunk, meta?: unknown) => void;
      private encoded: Array<{ timestamp: number; duration: number; keyFrame: boolean }> = [];
      encodeQueueSize = 0;
      state = 'configured';
      constructor(init: { output: (chunk: DeterministicChunk, meta?: unknown) => void }) {
        this.outputCb = init.output;
      }
      configure() {}
      encode(frame: { timestamp: number; duration: number }, opts?: { keyFrame?: boolean }) {
        videoEncodedTimestamps.push(frame.timestamp);
        this.encoded.push({
          timestamp: frame.timestamp,
          duration: frame.duration,
          keyFrame: Boolean(opts?.keyFrame) || this.encoded.length === 0,
        });
      }
      async flush() {
        // Minimal valid avcC box (SPS + PPS) and length-prefixed IDR/P slice bytes for mp4-muxer
        const avcC = new Uint8Array([
          0x01, 0x42, 0xe0, 0x1e, 0xff, 0xe1, 0x00, 0x04, 0x67, 0x42, 0xe0, 0x1e, 0x01, 0x00, 0x02,
          0x68, 0xce,
        ]);
        this.encoded.forEach((f, idx) => {
          const nal = f.keyFrame ? new Uint8Array([0, 0, 0, 2, 0x65, 0x88]) : new Uint8Array([0, 0, 0, 2, 0x41, 0x9a]);
          this.outputCb(
            new DeterministicChunk({
              type: f.keyFrame ? 'key' : 'delta',
              timestamp: f.timestamp,
              duration: f.duration,
              data: nal,
            }),
            idx === 0 ? { decoderConfig: { codec: MP4_VIDEO_CODEC, description: avcC } } : undefined
          );
        });
      }
      close() {
        this.state = 'closed';
      }
    });

    vi.stubGlobal('AudioData', class {
      timestamp: number;
      numberOfFrames: number;
      constructor(init: { timestamp: number; numberOfFrames: number }) {
        this.timestamp = init.timestamp;
        this.numberOfFrames = init.numberOfFrames;
      }
      close() {}
    });
    vi.stubGlobal('OfflineAudioContext', class {
      createBuffer(channels: number, frames: number, sampleRate: number) {
        const stored = Array.from({ length: channels }, () => new Float32Array(frames));
        return {
          sampleRate,
          length: frames,
          duration: frames / sampleRate,
          numberOfChannels: channels,
          getChannelData: (ch: number) => stored[Math.min(ch, stored.length - 1)],
        };
      }
      async decodeAudioData() {
        const frames = NARRATION_SAMPLE_RATE / 2; // 0.5 s @ 48 kHz
        const data = new Float32Array(frames).fill(0.1);
        return {
          numberOfChannels: 2,
          length: frames,
          sampleRate: NARRATION_SAMPLE_RATE,
          getChannelData: () => data,
        };
      }
    });
    vi.stubGlobal('AudioEncoder', class {
      static async isConfigSupported(cfg: { codec: string }) {
        return { supported: cfg.codec === MP4_AUDIO_CODEC };
      }
      private outputCb: (chunk: DeterministicChunk, meta?: unknown) => void;
      private encoded: Array<{ timestamp: number; numberOfFrames: number }> = [];
      state = 'configured';
      constructor(init: { output: (chunk: DeterministicChunk, meta?: unknown) => void }) {
        this.outputCb = init.output;
      }
      configure() {}
      encode(ad: { timestamp: number; numberOfFrames: number }) {
        audioEncodedTimestamps.push(ad.timestamp);
        this.encoded.push({ timestamp: ad.timestamp, numberOfFrames: ad.numberOfFrames });
      }
      async flush() {
        this.encoded.forEach((chunk, idx) => {
          this.outputCb(
            new DeterministicChunk({
              type: 'key',
              timestamp: chunk.timestamp,
              duration: Math.round((chunk.numberOfFrames * 1_000_000) / NARRATION_SAMPLE_RATE),
              data: new Uint8Array([0x21, 0x00, 0x49, 0x90]),
            }),
            idx === 0
              ? {
                  decoderConfig: {
                    codec: MP4_AUDIO_CODEC,
                    description: new Uint8Array([0x11, 0x90]),
                    numberOfChannels: 2,
                    sampleRate: NARRATION_SAMPLE_RATE,
                  },
                }
              : undefined
          );
        });
      }
      close() {
        this.state = 'closed';
      }
    });

    const projectWithAudio: Project = {
      ...project(),
      settings: { fps: 24, resolution: { width: 320, height: 180 }, aspectRatio: '16:9' },
      narrationAssetId: 'narration-deterministic',
      mediaAssets: [
        {
          id: 'narration-deterministic',
          name: 'locucion-determinista.wav',
          type: 'audio',
          url: '',
          mimeType: 'audio/wav',
          sizeBytes: 4,
          license: 'Test',
          provenance: 'unit-test',
          durationSeconds: 0.5,
          createdAt: 0,
          fileBlob: new Blob([new Uint8Array([0x52, 0x49, 0x46, 0x46])], { type: 'audio/wav' }),
        },
      ],
    };

    const result = await VideoExporter.exportProjectVideo(projectWithAudio, () => undefined, {
      container: 'mp4',
    });

    expect(result.extension).toBe('mp4');
    expect(result.mimeType).toBe('video/mp4');
    expect(result.usedWebCodecs).toBe(true);
    expect(result.totalFrames).toBe(12);
    expect(videoEncodedTimestamps).toEqual(
      Array.from({ length: 12 }, (_, idx) => Math.round((idx * 1_000_000) / 24))
    );
    expect(audioEncodedTimestamps.length).toBeGreaterThanOrEqual(2);
    expect(audioEncodedTimestamps[0]).toBe(0);
    expect(audioEncodedTimestamps[1]).toBe(0);
    const headerBytes = new Uint8Array(await result.blob.slice(0, 16).arrayBuffer());
    const boxType = String.fromCharCode(headerBytes[4], headerBytes[5], headerBytes[6], headerBytes[7]);
    expect(boxType).toBe('ftyp');
  });
});
