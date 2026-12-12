import 'fake-indexeddb/auto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGuidedProject, approveEdlProposal } from '../services/guided/guidedProduction';
import { saveMediaAssetBlob, saveProjectToStorage, getProjectFromStorage, deleteMediaAssetBlob } from '../services/storage/db';
import { edlToProject } from '../engine/edl/edlToProject';
import { projectToEdl } from '../engine/edl/projectAdapter';
import {
  buildEdlAudioPreviewProject,
  clearEdlBlobUrlCache,
  computeEdlClipSourceFrame,
  edlDurationSeconds,
  evaluateEdlFrameAt,
  resolveEdlMediaAssets,
} from '../engine/edl/edlPreview';
import { EdlCanvasRenderer } from '../engine/edl/edlCanvasRenderer';
import {
  buildEffectiveExportEdl,
  prepareEdlExportBundle,
  shouldUseEdlRenderPipeline,
} from '../engine/edl/edlExportBridge';
import { createTimebase, framesToSeconds } from '../engine/edl/timebase';
import {
  DecodedAudioLike,
  NARRATION_SAMPLE_RATE,
  prepareProjectAudio,
} from '../engine/audioTrack';
import { VideoExporter, describeExportFormat } from '../engine/exporter';
import { CanvasRenderEngine } from '../engine/renderEngine';
import { effectiveSettings } from '../engine/capabilities';
import type { MediaAsset, Project } from '../types';
import type { EDLDocument } from '../types/edl';

// ---------------------------------------------------------------------------
// Rasterizador Canvas 2D determinista en memoria (RGBA real, sin dependencias GUI)
// ---------------------------------------------------------------------------

interface SoftwareCanvasState {
  alpha: number;
  fillStyle: string;
  strokeStyle: string;
  lineWidth: number;
  font: string;
  textAlign: string;
  textBaseline: string;
  filter: string;
  tx: number;
  ty: number;
  scaleX: number;
  scaleY: number;
  rotation: number;
}

interface DrawCallLog {
  op: string;
  text?: string;
  filter?: string;
  alpha?: number;
  rect?: [number, number, number, number];
}

function parseColor(css: string): [number, number, number, number] {
  const s = css.trim().toLowerCase();
  if (s.startsWith('#')) {
    const hex = s.slice(1);
    if (hex.length === 6) {
      return [
        parseInt(hex.slice(0, 2), 16),
        parseInt(hex.slice(2, 4), 16),
        parseInt(hex.slice(4, 6), 16),
        255,
      ];
    }
  }
  const rgba = s.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/);
  if (rgba) {
    return [
      Math.round(Number(rgba[1])),
      Math.round(Number(rgba[2])),
      Math.round(Number(rgba[3])),
      rgba[4] !== undefined ? Math.round(Number(rgba[4]) * 255) : 255,
    ];
  }
  return [15, 23, 42, 255];
}

interface SoftwareBitmap {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

function createSolidBitmap(
  width: number,
  height: number,
  r: number,
  g: number,
  b: number,
  a = 255
): SoftwareBitmap {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const o = i * 4;
    data[o] = r;
    data[o + 1] = g;
    data[o + 2] = b;
    data[o + 3] = a;
  }
  return { width, height, data };
}

function createSoftwareCanvas(width = 320, height = 180) {
  let w = width;
  let h = height;
  let pixels = new Uint8ClampedArray(w * h * 4);
  const stack: SoftwareCanvasState[] = [];
  const logs: DrawCallLog[] = [];
  let clipRect: { x: number; y: number; w: number; h: number } | null = null;
  let pathBounds: { x: number; y: number; w: number; h: number } | null = null;

  let state: SoftwareCanvasState = {
    alpha: 1,
    fillStyle: '#000000',
    strokeStyle: '#000000',
    lineWidth: 1,
    font: '16px sans-serif',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    filter: 'none',
    tx: 0,
    ty: 0,
    scaleX: 1,
    scaleY: 1,
    rotation: 0,
  };

  const blendPixel = (px: number, py: number, r: number, g: number, b: number, srcA: number) => {
    const ix = Math.floor(px);
    const iy = Math.floor(py);
    if (ix < 0 || iy < 0 || ix >= w || iy >= h) return;
    if (clipRect) {
      if (
        ix < clipRect.x ||
        iy < clipRect.y ||
        ix >= clipRect.x + clipRect.w ||
        iy >= clipRect.y + clipRect.h
      ) {
        return;
      }
    }
    const a = Math.max(0, Math.min(1, srcA * state.alpha));
    if (a <= 0) return;
    const off = (iy * w + ix) * 4;
    const inv = 1 - a;
    pixels[off] = Math.round(r * a + pixels[off] * inv);
    pixels[off + 1] = Math.round(g * a + pixels[off + 1] * inv);
    pixels[off + 2] = Math.round(b * a + pixels[off + 2] * inv);
    pixels[off + 3] = Math.min(255, Math.round(a * 255 + pixels[off + 3] * inv));
  };

  const applyFilterRgb = (r: number, g: number, b: number): [number, number, number] => {
    const f = state.filter || 'none';
    if (f === 'none') return [r, g, b];
    if (f.includes('grayscale(1)')) {
      const lum = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
      return [lum, lum, lum];
    }
    if (f.includes('sepia(')) {
      return [
        Math.min(255, Math.round(r * 0.8 + g * 0.25)),
        Math.min(255, Math.round(r * 0.2 + g * 0.72)),
        Math.min(255, Math.round(b * 0.65)),
      ];
    }
    if (f.includes('brightness(')) {
      const m = f.match(/brightness\(([\d.]+)\)/);
      const k = m ? Number(m[1]) : 1;
      return [
        Math.min(255, Math.round(r * k)),
        Math.min(255, Math.round(g * k)),
        Math.min(255, Math.round(b * k)),
      ];
    }
    return [r, g, b];
  };

  const transformPoint = (x: number, y: number): [number, number] => {
    const sx = x * state.scaleX;
    const sy = y * state.scaleY;
    const cos = Math.cos(state.rotation);
    const sin = Math.sin(state.rotation);
    return [state.tx + sx * cos - sy * sin, state.ty + sx * sin + sy * cos];
  };

  const fillTransformedRect = (rx: number, ry: number, rw: number, rh: number, r: number, g: number, b: number, a: number) => {
    const corners = [
      transformPoint(rx, ry),
      transformPoint(rx + rw, ry),
      transformPoint(rx, ry + rh),
      transformPoint(rx + rw, ry + rh),
    ];
    const minX = Math.max(0, Math.floor(Math.min(...corners.map((c) => c[0]))));
    const maxX = Math.min(w, Math.ceil(Math.max(...corners.map((c) => c[0]))));
    const minY = Math.max(0, Math.floor(Math.min(...corners.map((c) => c[1]))));
    const maxY = Math.min(h, Math.ceil(Math.max(...corners.map((c) => c[1]))));
    for (let y = minY; y < maxY; y++) {
      for (let x = minX; x < maxX; x++) {
        blendPixel(x, y, r, g, b, a);
      }
    }
  };

  const ctx: Record<string, unknown> = {
    get globalAlpha() {
      return state.alpha;
    },
    set globalAlpha(v: number) {
      state.alpha = Number.isFinite(v) ? v : 1;
    },
    get fillStyle() {
      return state.fillStyle;
    },
    set fillStyle(v: unknown) {
      if (typeof v === 'string') {
        state.fillStyle = v;
      } else if (v && typeof v === 'object' && 'primary' in v) {
        state.fillStyle = String((v as { primary: string }).primary);
      }
    },
    get strokeStyle() {
      return state.strokeStyle;
    },
    set strokeStyle(v: string) {
      state.strokeStyle = v;
    },
    get lineWidth() {
      return state.lineWidth;
    },
    set lineWidth(v: number) {
      state.lineWidth = v;
    },
    get font() {
      return state.font;
    },
    set font(v: string) {
      state.font = v;
    },
    get textAlign() {
      return state.textAlign;
    },
    set textAlign(v: string) {
      state.textAlign = v;
    },
    get textBaseline() {
      return state.textBaseline;
    },
    set textBaseline(v: string) {
      state.textBaseline = v;
    },
    get filter() {
      return state.filter;
    },
    set filter(v: string) {
      state.filter = v || 'none';
    },
    save() {
      stack.push({ ...state });
    },
    restore() {
      const prev = stack.pop();
      if (prev) state = prev;
      clipRect = null;
    },
    translate(x: number, y: number) {
      state.tx += x * state.scaleX;
      state.ty += y * state.scaleY;
    },
    scale(x: number, y: number) {
      state.scaleX *= x;
      state.scaleY *= y;
    },
    rotate(rad: number) {
      state.rotation += rad;
    },
    clearRect(rx: number, ry: number, rw: number, rh: number) {
      const x0 = Math.max(0, Math.floor(rx));
      const y0 = Math.max(0, Math.floor(ry));
      const x1 = Math.min(w, Math.ceil(rx + rw));
      const y1 = Math.min(h, Math.ceil(ry + rh));
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const off = (y * w + x) * 4;
          pixels[off] = 0;
          pixels[off + 1] = 0;
          pixels[off + 2] = 0;
          pixels[off + 3] = 0;
        }
      }
    },
    fillRect(rx: number, ry: number, rw: number, rh: number) {
      const [r, g, b, a] = parseColor(state.fillStyle);
      const [fr, fg, fb] = applyFilterRgb(r, g, b);
      fillTransformedRect(rx, ry, rw, rh, fr, fg, fb, a / 255);
      logs.push({ op: 'fillRect', rect: [rx, ry, rw, rh], filter: state.filter, alpha: state.alpha });
    },
    strokeRect(rx: number, ry: number, rw: number, rh: number) {
      logs.push({ op: 'strokeRect', rect: [rx, ry, rw, rh] });
    },
    beginPath() {
      pathBounds = null;
    },
    rect(rx: number, ry: number, rw: number, rh: number) {
      pathBounds = { x: rx, y: ry, w: rw, h: rh };
    },
    roundRect(rx: number, ry: number, rw: number, rh: number) {
      pathBounds = { x: rx, y: ry, w: rw, h: rh };
    },
    clip() {
      if (pathBounds) {
        clipRect = {
          x: Math.round(state.tx + pathBounds.x),
          y: Math.round(state.ty + pathBounds.y),
          w: Math.round(pathBounds.w * state.scaleX),
          h: Math.round(pathBounds.h * state.scaleY),
        };
      }
    },
    fill() {
      if (pathBounds) {
        const [r, g, b, a] = parseColor(state.fillStyle);
        const [fr, fg, fb] = applyFilterRgb(r, g, b);
        fillTransformedRect(pathBounds.x, pathBounds.y, pathBounds.w, pathBounds.h, fr, fg, fb, a / 255);
      }
    },
    stroke() {},
    moveTo() {},
    lineTo() {},
    createLinearGradient() {
      const stops: string[] = [];
      return {
        addColorStop(_offset: number, color: string) {
          stops.push(color);
        },
        get primary() {
          return stops[1] || stops[0] || '#1e1b4b';
        },
      };
    },
    measureText(text: string) {
      return { width: text.length * 10 };
    },
    fillText(text: string, x: number, y: number) {
      logs.push({ op: 'fillText', text, alpha: state.alpha });
      // Pintar un trazo determinista visible en el canvas para detectar subtítulos/textos en los píxeles
      const [r, g, b, a] = parseColor(state.fillStyle);
      const [tx, ty] = transformPoint(x, y);
      const boxW = Math.min(w - 8, Math.max(12, text.length * 4));
      const boxH = 4;
      const startX = state.textAlign === 'center' ? tx - boxW / 2 : tx;
      for (let py = Math.floor(ty - boxH / 2); py < Math.ceil(ty + boxH / 2); py++) {
        for (let px = Math.floor(startX); px < Math.ceil(startX + boxW); px++) {
          blendPixel(px, py, r, g, b, a / 255);
        }
      }
    },
    drawImage(source: unknown, dx: number, dy: number, dw: number, dh: number) {
      let srcBmp: SoftwareBitmap | null = null;
      if (source && typeof source === 'object') {
        if ('_bitmap' in source) {
          srcBmp = (source as { _bitmap: () => SoftwareBitmap })._bitmap();
        } else if ('__softwareBitmap' in source) {
          srcBmp = (source as { __softwareBitmap: SoftwareBitmap }).__softwareBitmap;
        }
      }
      if (!srcBmp) return;

      const corners = [
        transformPoint(dx, dy),
        transformPoint(dx + dw, dy),
        transformPoint(dx, dy + dh),
        transformPoint(dx + dw, dy + dh),
      ];
      const minX = Math.max(0, Math.floor(Math.min(...corners.map((c) => c[0]))));
      const maxX = Math.min(w, Math.ceil(Math.max(...corners.map((c) => c[0]))));
      const minY = Math.max(0, Math.floor(Math.min(...corners.map((c) => c[1]))));
      const maxY = Math.min(h, Math.ceil(Math.max(...corners.map((c) => c[1]))));

      const destW = Math.max(1, dw * state.scaleX);
      const destH = Math.max(1, dh * state.scaleY);
      const originX = state.tx + dx * state.scaleX;
      const originY = state.ty + dy * state.scaleY;

      for (let py = minY; py < maxY; py++) {
        const v = Math.max(0, Math.min(0.9999, (py - originY) / destH));
        const sy = Math.floor(v * srcBmp.height);
        for (let px = minX; px < maxX; px++) {
          const u = Math.max(0, Math.min(0.9999, (px - originX) / destW));
          const sx = Math.floor(u * srcBmp.width);
          const sOff = (sy * srcBmp.width + sx) * 4;
          const [fr, fg, fb] = applyFilterRgb(
            srcBmp.data[sOff],
            srcBmp.data[sOff + 1],
            srcBmp.data[sOff + 2]
          );
          blendPixel(px, py, fr, fg, fb, srcBmp.data[sOff + 3] / 255);
        }
      }
      logs.push({ op: 'drawImage', filter: state.filter, alpha: state.alpha, rect: [dx, dy, dw, dh] });
    },
  };

  let onRequestFrame: (() => void) | null = null;
  const canvasObj = {
    get width() {
      return w;
    },
    set width(next: number) {
      const nw = Math.max(2, Math.round(next));
      if (nw !== w) {
        w = nw;
        pixels = new Uint8ClampedArray(w * h * 4);
      }
    },
    get height() {
      return h;
    },
    set height(next: number) {
      const nh = Math.max(2, Math.round(next));
      if (nh !== h) {
        h = nh;
        pixels = new Uint8ClampedArray(w * h * 4);
      }
    },
    getContext(kind: string) {
      return kind === '2d' ? ctx : null;
    },
    toBlob(cb: (blob: Blob | null) => void, type = 'image/jpeg') {
      cb(new Blob([pixels.slice(0, 64)], { type }));
    },
    captureStream() {
      const track = {
        requestFrame() {
          onRequestFrame?.();
        },
        stop() {},
      };
      return {
        getVideoTracks: () => [track],
      };
    },
    setFrameCaptureListener(cb: () => void) {
      onRequestFrame = cb;
    },
    _bitmap(): SoftwareBitmap {
      return { width: w, height: h, data: new Uint8ClampedArray(pixels) };
    },
    _logs: logs,
  };

  return canvasObj;
}

// ---------------------------------------------------------------------------
// Helpers reales ffmpeg + muxer para probar WebCodecs (MP4) y MediaRecorder (WebM)
// ---------------------------------------------------------------------------

function splitAnnexBH264(buf: Buffer) {
  const nalus: Buffer[] = [];
  let i = 0;
  while (i < buf.length) {
    let sc = -1;
    for (let j = i; j < buf.length - 3; j++) {
      if (
        buf[j] === 0 &&
        buf[j + 1] === 0 &&
        (buf[j + 2] === 1 || (buf[j + 2] === 0 && buf[j + 3] === 1))
      ) {
        sc = j;
        break;
      }
    }
    if (sc < 0) break;
    const scLen = buf[sc + 2] === 1 ? 3 : 4;
    let next = buf.length;
    for (let j = sc + scLen; j < buf.length - 3; j++) {
      if (
        buf[j] === 0 &&
        buf[j + 1] === 0 &&
        (buf[j + 2] === 1 || (buf[j + 2] === 0 && buf[j + 3] === 1))
      ) {
        next = j;
        break;
      }
    }
    nalus.push(buf.subarray(sc + scLen, next));
    i = next;
  }

  let sps: Buffer = Buffer.alloc(0);
  let pps: Buffer = Buffer.alloc(0);
  const frames: Buffer[][] = [];
  let current: Buffer[] = [];
  for (const nalu of nalus) {
    const nalType = nalu[0] & 0x1f;
    if (nalType === 7) sps = nalu;
    else if (nalType === 8) pps = nalu;
    else if (nalType === 5 || nalType === 1) {
      if (current.length > 0) frames.push(current);
      current = [nalu];
    }
  }
  if (current.length > 0) frames.push(current);

  const avcC = Buffer.from([
    1,
    sps[1],
    sps[2],
    sps[3],
    0xff,
    0xe1,
    (sps.length >> 8) & 0xff,
    sps.length & 0xff,
    ...sps,
    1,
    (pps.length >> 8) & 0xff,
    pps.length & 0xff,
    ...pps,
  ]);
  return { avcC, frames };
}

function splitAdtsAac(buf: Buffer): Buffer[] {
  const packets: Buffer[] = [];
  let offset = 0;
  while (offset + 7 <= buf.length) {
    const frameLength =
      ((buf[offset + 3] & 0x03) << 11) |
      (buf[offset + 4] << 3) |
      ((buf[offset + 5] & 0xe0) >> 5);
    if (frameLength <= 7 || offset + frameLength > buf.length) break;
    packets.push(buf.subarray(offset + 7, offset + frameLength));
    offset += frameLength;
  }
  return packets;
}

class HarnessEncodedVideoChunk {
  public readonly type: 'key' | 'delta';
  public readonly timestamp: number;
  public readonly duration: number;
  public readonly byteLength: number;
  private readonly bytes: Uint8Array;

  constructor(init: { type: 'key' | 'delta'; timestamp: number; duration: number; data: Uint8Array }) {
    this.type = init.type;
    this.timestamp = init.timestamp;
    this.duration = init.duration;
    this.bytes = new Uint8Array(init.data);
    this.byteLength = this.bytes.byteLength;
  }

  public copyTo(dest: ArrayBuffer | ArrayBufferView): void {
    const out =
      dest instanceof ArrayBuffer
        ? new Uint8Array(dest)
        : new Uint8Array(dest.buffer, dest.byteOffset, dest.byteLength);
    out.set(this.bytes);
  }
}

class HarnessEncodedAudioChunk extends HarnessEncodedVideoChunk {}

function installDomAndAudioHarnesses(
  imageBitmapsByUrl: Record<string, SoftwareBitmap>,
  decodedAudioByAssetName: Record<string, DecodedAudioLike>,
  videoMockByUrl: Record<string, { duration: number; width: number; height: number; color: [number, number, number] }> = {},
  options: { enableWebCodecs: boolean; fpsRateStr?: string } = { enableWebCodecs: true }
) {
  const createdCanvases: ReturnType<typeof createSoftwareCanvas>[] = [];
  const tempFiles: string[] = [];
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eai-d1-'));
  tempFiles.push(tmpDir);

  const origCreateElement = globalThis.document?.createElement?.bind(globalThis.document);
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      if (tag === 'canvas') {
        const c = createSoftwareCanvas(320, 180);
        createdCanvases.push(c);
        return c;
      }
      if (tag === 'video') {
        const listeners: Record<string, Array<() => void>> = {};
        let currentTime = 0;
        let src = '';
        const vEl = {
          muted: false,
          playsInline: false,
          preload: 'auto',
          crossOrigin: 'anonymous',
          readyState: 4,
          get src() {
            return src;
          },
          set src(val: string) {
            src = val;
          },
          get duration() {
            return videoMockByUrl[src]?.duration ?? 2;
          },
          get videoWidth() {
            return videoMockByUrl[src]?.width ?? 160;
          },
          get videoHeight() {
            return videoMockByUrl[src]?.height ?? 90;
          },
          get currentTime() {
            return currentTime;
          },
          set currentTime(val: number) {
            currentTime = val;
            (listeners['seeked'] ?? []).forEach((fn) => fn());
          },
          get __softwareBitmap(): SoftwareBitmap {
            const c = videoMockByUrl[src]?.color ?? [20, 140, 220];
            // Cambia ligeramente intensidad con currentTime para distinguir frames/loops
            const shift = Math.round((currentTime * 30) % 40);
            return createSolidBitmap(160, 90, Math.min(255, c[0] + shift), c[1], c[2]);
          },
          addEventListener(ev: string, fn: () => void) {
            listeners[ev] = listeners[ev] ?? [];
            listeners[ev].push(fn);
          },
          removeEventListener(ev: string, fn: () => void) {
            listeners[ev] = (listeners[ev] ?? []).filter((f) => f !== fn);
          },
          load() {
            queueMicrotask(() => (listeners['loadeddata'] ?? []).forEach((fn) => fn()));
          },
          pause() {},
          removeAttribute() {
            src = '';
          },
        };
        return vEl;
      }
      return origCreateElement ? origCreateElement(tag) : {};
    },
  });

  vi.stubGlobal(
    'Image',
    class {
      public crossOrigin = '';
      public onload: (() => void) | null = null;
      public onerror: (() => void) | null = null;
      public naturalWidth = 0;
      public naturalHeight = 0;
      public width = 0;
      public height = 0;
      public __softwareBitmap: SoftwareBitmap = createSolidBitmap(8, 8, 255, 0, 255);
      private _src = '';
      get src() {
        return this._src;
      }
      set src(val: string) {
        this._src = val;
        const bmp = imageBitmapsByUrl[val];
        if (bmp) {
          this.__softwareBitmap = bmp;
          this.naturalWidth = bmp.width;
          this.naturalHeight = bmp.height;
          this.width = bmp.width;
          this.height = bmp.height;
          queueMicrotask(() => this.onload?.());
        } else {
          queueMicrotask(() => this.onerror?.());
        }
      }
    }
  );

  // AudioContext y OfflineAudioContext mínimos para prepareProjectAudio + MediaRecorder
  class HarnessAudioBuffer {
    public readonly sampleRate: number;
    public readonly length: number;
    public readonly numberOfChannels: number;
    public readonly duration: number;
    private readonly channels: Float32Array[];

    constructor(init: { length: number; numberOfChannels: number; sampleRate: number }) {
      this.length = init.length;
      this.numberOfChannels = init.numberOfChannels;
      this.sampleRate = init.sampleRate;
      this.duration = init.length / init.sampleRate;
      this.channels = Array.from({ length: init.numberOfChannels }, () => new Float32Array(init.length));
    }

    getChannelData(ch: number) {
      return this.channels[Math.min(ch, this.channels.length - 1)];
    }

    copyFromChannel(dest: Float32Array, ch: number, startInChannel = 0) {
      const src = this.getChannelData(ch);
      dest.set(src.subarray(startInChannel, startInChannel + dest.length));
    }
  }

  class HarnessAudioContext {
    sampleRate = NARRATION_SAMPLE_RATE;
    createBuffer(channels: number, length: number, sampleRate: number) {
      return new HarnessAudioBuffer({ numberOfChannels: channels, length, sampleRate });
    }
    async decodeAudioData(buf: ArrayBuffer) {
      const tag = new TextDecoder().decode(new Uint8Array(buf).subarray(0, 64));
      const matchKey = Object.keys(decodedAudioByAssetName).find((k) => tag.includes(k));
      const decoded = matchKey ? decodedAudioByAssetName[matchKey] : null;
      if (!decoded) {
        throw new Error('Unsupported test audio buffer');
      }
      const ab = new HarnessAudioBuffer({
        numberOfChannels: decoded.numberOfChannels,
        length: decoded.length,
        sampleRate: decoded.sampleRate ?? NARRATION_SAMPLE_RATE,
      });
      for (let ch = 0; ch < decoded.numberOfChannels; ch++) {
        ab.getChannelData(ch).set(decoded.getChannelData(ch));
      }
      return ab;
    }
    createMediaStreamDestination() {
      return { stream: { getAudioTracks: () => [{ kind: 'audio', stop() {} }] } };
    }
    createBufferSource() {
      return {
        buffer: null as HarnessAudioBuffer | null,
        connect() {},
        start() {},
        stop() {},
      };
    }
    async close() {}
  }

  vi.stubGlobal('AudioBuffer', HarnessAudioBuffer);
  vi.stubGlobal('AudioContext', HarnessAudioContext);
  vi.stubGlobal('OfflineAudioContext', HarnessAudioContext);

  if (options.enableWebCodecs) {
    vi.stubGlobal('EncodedVideoChunk', HarnessEncodedVideoChunk);
    vi.stubGlobal('EncodedAudioChunk', HarnessEncodedAudioChunk);
    vi.stubGlobal(
      'VideoFrame',
      class {
        public readonly timestamp: number;
        public readonly duration: number;
        public readonly bitmap: SoftwareBitmap;
        constructor(canvas: ReturnType<typeof createSoftwareCanvas>, init: { timestamp: number; duration: number }) {
          this.timestamp = init.timestamp;
          this.duration = init.duration;
          this.bitmap = canvas._bitmap();
        }
        close() {}
      }
    );
    vi.stubGlobal(
      'VideoEncoder',
      class {
        static async isConfigSupported(cfg: { codec: string }) {
          return { supported: cfg.codec === 'avc1.42E01E' || cfg.codec === 'vp8' };
        }
        private outputCb: (chunk: HarnessEncodedVideoChunk, meta?: unknown) => void;
        private width = 320;
        private height = 180;
        private frames: Array<{ bitmap: SoftwareBitmap; timestamp: number; duration: number }> = [];
        public encodeQueueSize = 0;

        constructor(init: { output: (c: HarnessEncodedVideoChunk, m?: unknown) => void }) {
          this.outputCb = init.output;
        }
        configure(cfg: { width: number; height: number }) {
          this.width = cfg.width;
          this.height = cfg.height;
        }
        encode(frame: { bitmap: SoftwareBitmap; timestamp: number; duration: number }) {
          this.frames.push({ bitmap: frame.bitmap, timestamp: frame.timestamp, duration: frame.duration });
        }
        async flush() {
          if (this.frames.length === 0) return;
          const rawPath = path.join(tmpDir, 'video.rgba');
          const h264Path = path.join(tmpDir, 'video.h264');
          const raw = Buffer.alloc(this.width * this.height * 4 * this.frames.length);
          this.frames.forEach((f, idx) => {
            raw.set(f.bitmap.data, idx * this.width * this.height * 4);
          });
          fs.writeFileSync(rawPath, raw);
          const rateArg = options.fpsRateStr ?? '24000/1001';
          execFileSync(
            'ffmpeg',
            [
              '-y',
              '-f',
              'rawvideo',
              '-pix_fmt',
              'rgba',
              '-s',
              `${this.width}x${this.height}`,
              '-r',
              rateArg,
              '-i',
              rawPath,
              '-c:v',
              'libx264',
              '-profile:v',
              'baseline',
              '-g',
              '12',
              '-bf',
              '0',
              '-pix_fmt',
              'yuv420p',
              '-f',
              'h264',
              h264Path,
            ],
            { stdio: 'pipe' }
          );
          const { avcC, frames: h264Frames } = splitAnnexBH264(fs.readFileSync(h264Path));
          h264Frames.forEach((nalList, idx) => {
            const isKey = (nalList[0][0] & 0x1f) === 5;
            const total = nalList.reduce((sum, n) => sum + 4 + n.length, 0);
            const avcc = Buffer.alloc(total);
            let off = 0;
            for (const n of nalList) {
              avcc.writeUInt32BE(n.length, off);
              n.copy(avcc, off + 4);
              off += 4 + n.length;
            }
            const srcFrame = this.frames[idx] ?? this.frames[this.frames.length - 1];
            this.outputCb(
              new HarnessEncodedVideoChunk({
                type: isKey ? 'key' : 'delta',
                timestamp: srcFrame.timestamp,
                duration: srcFrame.duration,
                data: avcc,
              }),
              idx === 0
                ? { decoderConfig: { codec: 'avc1.42E01E', description: avcC } }
                : undefined
            );
          });
        }
        close() {}
      }
    );

    vi.stubGlobal(
      'AudioData',
      class {
        public readonly numberOfFrames: number;
        public readonly numberOfChannels: number;
        public readonly sampleRate: number;
        public readonly timestamp: number;
        public readonly data: Float32Array;
        constructor(init: {
          numberOfFrames: number;
          numberOfChannels: number;
          sampleRate: number;
          timestamp: number;
          data: Float32Array;
        }) {
          this.numberOfFrames = init.numberOfFrames;
          this.numberOfChannels = init.numberOfChannels;
          this.sampleRate = init.sampleRate;
          this.timestamp = init.timestamp;
          this.data = new Float32Array(init.data);
        }
        close() {}
      }
    );
    vi.stubGlobal(
      'AudioEncoder',
      class {
        static async isConfigSupported(cfg: { codec: string }) {
          return { supported: cfg.codec === 'mp4a.40.2' || cfg.codec === 'opus' };
        }
        private outputCb: (chunk: HarnessEncodedAudioChunk, meta?: unknown) => void;
        private chunks: Array<{ numberOfFrames: number; numberOfChannels: number; data: Float32Array }> = [];
        constructor(init: { output: (c: HarnessEncodedAudioChunk, m?: unknown) => void }) {
          this.outputCb = init.output;
        }
        configure() {}
        encode(ad: { numberOfFrames: number; numberOfChannels: number; data: Float32Array }) {
          this.chunks.push(ad);
        }
        async flush() {
          const totalFrames = this.chunks.reduce((s, c) => s + c.numberOfFrames, 0);
          if (totalFrames === 0) return;
          const pcm = Buffer.alloc(totalFrames * 2 * 4);
          let framePos = 0;
          for (const c of this.chunks) {
            for (let i = 0; i < c.numberOfFrames; i++) {
              const l = c.data[i];
              const r = c.numberOfChannels > 1 ? c.data[c.numberOfFrames + i] : l;
              pcm.writeFloatLE(l, framePos * 8);
              pcm.writeFloatLE(r, framePos * 8 + 4);
              framePos++;
            }
          }
          const pcmPath = path.join(tmpDir, 'audio.f32');
          const aacPath = path.join(tmpDir, 'audio.aac');
          fs.writeFileSync(pcmPath, pcm);
          execFileSync(
            'ffmpeg',
            [
              '-y',
              '-f',
              'f32le',
              '-ar',
              String(NARRATION_SAMPLE_RATE),
              '-ac',
              '2',
              '-i',
              pcmPath,
              '-c:a',
              'aac',
              '-b:a',
              '192k',
              '-f',
              'adts',
              aacPath,
            ],
            { stdio: 'pipe' }
          );
          const packets = splitAdtsAac(fs.readFileSync(aacPath));
          packets.forEach((pkt, idx) => {
            const ts = Math.round((idx * 1024 * 1_000_000) / NARRATION_SAMPLE_RATE);
            const dur = Math.round((1024 * 1_000_000) / NARRATION_SAMPLE_RATE);
            this.outputCb(
              new HarnessEncodedAudioChunk({
                type: 'key',
                timestamp: ts,
                duration: dur,
                data: pkt,
              }),
              idx === 0
                ? {
                    decoderConfig: {
                      codec: 'mp4a.40.2',
                      description: new Uint8Array([0x11, 0x90]),
                      numberOfChannels: 2,
                      sampleRate: NARRATION_SAMPLE_RATE,
                    },
                  }
                : undefined
            );
          });
        }
        close() {}
      }
    );
  } else {
    vi.stubGlobal('VideoEncoder', undefined);
    vi.stubGlobal('VideoFrame', undefined);
    vi.stubGlobal('AudioEncoder', undefined);
    vi.stubGlobal('AudioData', undefined);
    vi.stubGlobal('MediaStream', class {
      constructor(public tracks: unknown[]) {}
    });
    vi.stubGlobal(
      'MediaRecorder',
      class {
        static isTypeSupported(mime: string) {
          return mime.includes('video/webm');
        }
        public mimeType = 'video/webm;codecs=vp8';
        public ondataavailable: ((ev: { data: Blob }) => void) | null = null;
        public onstop: (() => void) | null = null;
        private capturedFrames: SoftwareBitmap[] = [];
        constructor(_stream: { tracks: unknown[] }) {}
        start() {
          const primaryCanvas = createdCanvases[0];
          primaryCanvas?.setFrameCaptureListener(() => {
            this.capturedFrames.push(primaryCanvas._bitmap());
          });
        }
        stop() {
          const w = this.capturedFrames[0]?.width ?? 320;
          const h = this.capturedFrames[0]?.height ?? 180;
          const rawPath = path.join(tmpDir, 'mr.rgba');
          const webmPath = path.join(tmpDir, 'mr.webm');
          const raw = Buffer.alloc(w * h * 4 * Math.max(1, this.capturedFrames.length));
          this.capturedFrames.forEach((f, idx) => {
            raw.set(f.data, idx * w * h * 4);
          });
          fs.writeFileSync(rawPath, raw);
          execFileSync(
            'ffmpeg',
            [
              '-y',
              '-f',
              'rawvideo',
              '-pix_fmt',
              'rgba',
              '-s',
              `${w}x${h}`,
              '-r',
              options.fpsRateStr ?? '24',
              '-i',
              rawPath,
              '-c:v',
              'libvpx',
              '-pix_fmt',
              'yuv420p',
              '-b:v',
              '500k',
              '-f',
              'webm',
              webmPath,
            ],
            { stdio: 'pipe' }
          );
          const bytes = fs.readFileSync(webmPath);
          this.ondataavailable?.({ data: new Blob([bytes], { type: 'video/webm' }) });
          this.onstop?.();
        }
      }
    );
  }

  return {
    createdCanvases,
    tmpDir,
    cleanup: () => {
      for (const f of tempFiles) {
        fs.rmSync(f, { recursive: true, force: true });
      }
    },
  };
}

function makeAudioTagBlob(tag: string): Blob {
  return new Blob([new TextEncoder().encode(tag)], { type: 'audio/wav' });
}

function makeSineDecoded(freq: number, amplitude: number, durationSeconds: number): DecodedAudioLike {
  const length = Math.round(durationSeconds * NARRATION_SAMPLE_RATE);
  const left = new Float32Array(length);
  const right = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const v = Math.sin((2 * Math.PI * freq * i) / NARRATION_SAMPLE_RATE) * amplitude;
    left[i] = v;
    right[i] = v * 0.9;
  }
  return {
    sampleRate: NARRATION_SAMPLE_RATE,
    length,
    numberOfChannels: 2,
    getChannelData: (ch: number) => (ch === 0 ? left : right),
  };
}

function meanChannelDiff(
  a: SoftwareBitmap,
  b: Uint8Array | Uint8ClampedArray
): { meanAbsDiff: number; centerDiff: number } {
  let sum = 0;
  const total = a.width * a.height * 3;
  for (let i = 0; i < a.width * a.height; i++) {
    const o = i * 4;
    sum += Math.abs(a.data[o] - b[o]);
    sum += Math.abs(a.data[o + 1] - b[o + 1]);
    sum += Math.abs(a.data[o + 2] - b[o + 2]);
  }
  // Región central libre de bordes / badges HUD (40%..80% alto, 25%..75% ancho)
  let cSum = 0;
  let cCount = 0;
  for (let y = Math.floor(a.height * 0.4); y < Math.floor(a.height * 0.72); y++) {
    for (let x = Math.floor(a.width * 0.25); x < Math.floor(a.width * 0.75); x++) {
      const o = (y * a.width + x) * 4;
      cSum += Math.abs(a.data[o] - b[o]) + Math.abs(a.data[o + 1] - b[o + 1]) + Math.abs(a.data[o + 2] - b[o + 2]);
      cCount += 3;
    }
  }
  return {
    meanAbsDiff: sum / total,
    centerDiff: cCount > 0 ? cSum / cCount : 0,
  };
}

// ---------------------------------------------------------------------------
// Fixture de EDL + Project completo (V1, V2, trim <1s, speed, loop, NTSC, P0)
// ---------------------------------------------------------------------------

function buildParityFixture(fpsRational = { num: 24000, den: 1001 }) {
  const tb = createTimebase(fpsRational);
  const fps =
    fpsRational.den === 1
      ? fpsRational.num
      : fpsRational.num === 24000
      ? 23.976
      : fpsRational.num === 30000
      ? 29.97
      : 59.94;

  const base = createGuidedProject({
    title: 'Paridad Real D1',
    ideaPrompt: 'Escena uno con color cálido. Escena dos con overlay.',
    targetDurationSeconds: 2,
    directorProfile: 'dynamic',
    fps,
    populateInitialScenes: false,
  });

  const img1Blob = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' });
  const img2Blob = new Blob([new Uint8Array([4, 5, 6, 7])], { type: 'image/png' });
  const brollBlob = new Blob([new Uint8Array([8, 9, 10, 11, 12])], { type: 'image/png' });
  const vidLoopBlob = new Blob([new Uint8Array([13, 14, 15, 16, 17, 18])], { type: 'video/mp4' });
  const narrBlob = makeAudioTagBlob('AUDIO_NARR');
  const musicBlob = makeAudioTagBlob('AUDIO_MUSIC');
  const sfxBlob = makeAudioTagBlob('AUDIO_SFX');

  const assets: MediaAsset[] = [
    {
      id: 'asset-img1',
      name: 'escena1.png',
      type: 'image',
      url: 'blob:http://localhost:3000/expired-1',
      fileBlob: img1Blob,
      mimeType: 'image/png',
      sizeBytes: img1Blob.size,
      width: 320,
      height: 180,
      license: 'Owned',
      provenance: 'Studio',
      createdAt: 1000,
    },
    {
      id: 'asset-img2',
      name: 'escena2.png',
      type: 'image',
      url: 'blob:http://localhost:3000/expired-2',
      fileBlob: img2Blob,
      mimeType: 'image/png',
      sizeBytes: img2Blob.size,
      width: 320,
      height: 180,
      license: 'Owned',
      provenance: 'Studio',
      createdAt: 1001,
    },
    {
      id: 'asset-broll',
      name: 'broll_v2.png',
      type: 'image',
      url: 'blob:http://localhost:3000/expired-3',
      fileBlob: brollBlob,
      mimeType: 'image/png',
      sizeBytes: brollBlob.size,
      width: 160,
      height: 90,
      license: 'Owned',
      provenance: 'Studio',
      createdAt: 1002,
    },
    {
      id: 'asset-vid-short',
      name: 'loop_clip.mp4',
      type: 'video',
      url: 'blob:http://localhost:3000/expired-4',
      fileBlob: vidLoopBlob,
      mimeType: 'video/mp4',
      sizeBytes: vidLoopBlob.size,
      width: 160,
      height: 90,
      durationSeconds: 1.0,
      license: 'Owned',
      provenance: 'Studio',
      createdAt: 1003,
    },
    {
      id: 'asset-narr',
      name: 'locucion.wav',
      type: 'audio',
      url: 'blob:http://localhost:3000/expired-5',
      fileBlob: narrBlob,
      mimeType: 'audio/wav',
      sizeBytes: narrBlob.size,
      durationSeconds: 2.0,
      license: 'Owned',
      provenance: 'Studio',
      createdAt: 1004,
    },
    {
      id: 'asset-music',
      name: 'musica.wav',
      type: 'audio',
      url: 'blob:http://localhost:3000/expired-6',
      fileBlob: musicBlob,
      mimeType: 'audio/wav',
      sizeBytes: musicBlob.size,
      durationSeconds: 1.0,
      license: 'Owned',
      provenance: 'Studio',
      createdAt: 1005,
    },
    {
      id: 'asset-sfx',
      name: 'sfx.wav',
      type: 'audio',
      url: 'blob:http://localhost:3000/expired-7',
      fileBlob: sfxBlob,
      mimeType: 'audio/wav',
      sizeBytes: sfxBlob.size,
      durationSeconds: 0.5,
      license: 'Owned',
      provenance: 'Studio',
      createdAt: 1006,
    },
  ];

  // 48 frames @ 24000/1001 = ~2.002s (incluye recorte sub-segundo de 18 frames y 30 frames)
  const f1 = 18; // 0.75s (<1s)
  const f2 = 30; // 1.25s
  const totalFrames = f1 + f2;

  const project: Project = {
    ...base,
    mediaAssets: assets,
    narrationAssetId: 'asset-narr',
    musicAssetId: 'asset-music',
    settings: {
      ...base.settings,
      fps,
      fpsRational,
      resolution: { width: 640, height: 360 },
      aspectRatio: '16:9',
      musicVolume: 0.5,
      introHookEnabled: true,
      introHookText: 'HOOK',
      subtitleFontFamily: 'sans-serif',
      subtitleColor: '#fde047',
      audioMixer: {
        masterVolume: 0.9,
        duckingEnabled: true,
        duckLevel: 0.25,
        muteOriginalVideoAudio: false,
      },
    },
    script: {
      ...base.script,
      scenes: [
        {
          id: 'sc-1',
          title: 'Plano Uno',
          narrationText: 'Inicio',
          visualIntent: 'Escena roja',
          cameraMotion: 'Zoom In',
          transition: 'Cut',
          durationSeconds: framesToSeconds(f1, tb),
          imageAssetId: 'asset-img1',
          subtitles: [{ text: 'Subtitulo Uno', startSeconds: 0, durationSeconds: framesToSeconds(f1, tb), animation: 'Fade' }],
        },
        {
          id: 'sc-2',
          title: 'Plano Dos',
          narrationText: 'Cierre',
          visualIntent: 'Escena azul',
          cameraMotion: 'Static',
          transition: 'Fade',
          transitionDurationSeconds: framesToSeconds(12, tb),
          durationSeconds: framesToSeconds(f2, tb),
          imageAssetId: 'asset-img2',
          sfxAssetId: 'asset-sfx',
          subtitles: [{ text: 'Subtitulo Dos', startSeconds: 0, durationSeconds: framesToSeconds(f2, tb), animation: 'SlideUp' }],
        },
      ],
    },
    timeline: {
      activeTrackId: 'track-v1',
      tracks: [
        {
          id: 'track-v1',
          name: 'Video 1 (Base)',
          type: 'video',
          order: 0,
          isMuted: false,
          isLocked: false,
          isVisible: true,
          clips: [
            {
              id: 'clip-v1-1',
              name: 'Plano Uno',
              trackId: 'track-v1',
              sceneId: 'sc-1',
              assetId: 'asset-img1',
              type: 'image',
              startMs: 0,
              durationMs: Math.round(framesToSeconds(f1, tb) * 1000),
              offsetMs: Math.round(framesToSeconds(6, tb) * 1000),
              sourceOutMs: Math.round(framesToSeconds(18, tb) * 1000),
              speed: 1.5,
              loopSource: false,
              filterPreset: 'vivid',
              transform: { x: 4, y: -2, scale: 1.05, rotation: 0 },
            },
            {
              id: 'clip-v1-2',
              name: 'Plano Dos',
              trackId: 'track-v1',
              sceneId: 'sc-2',
              assetId: 'asset-img2',
              type: 'image',
              startMs: Math.round(framesToSeconds(f1, tb) * 1000),
              durationMs: Math.round(framesToSeconds(f2, tb) * 1000),
              offsetMs: 0,
              speed: 1,
              loopSource: false,
              filterPreset: 'cinematic',
              transition: {
                id: 'tr-v1-wipe',
                type: 'wipe-left',
                durationMs: Math.round(framesToSeconds(12, tb) * 1000),
                easing: 'ease-in-out',
                fromClipId: 'clip-v1-1',
                toClipId: 'clip-v1-2',
              },
            },
          ],
          transitions: [
            {
              id: 'tr-v1-wipe',
              type: 'wipe-left',
              durationMs: Math.round(framesToSeconds(12, tb) * 1000),
              easing: 'ease-in-out',
              fromClipId: 'clip-v1-1',
              toClipId: 'clip-v1-2',
            },
          ],
        },
        {
          id: 'track-v2',
          name: 'Video 2 (Overlays)',
          type: 'video',
          order: 1,
          isMuted: false,
          isLocked: false,
          isVisible: true,
          clips: [
            {
              id: 'clip-v2-overlay',
              name: 'Overlay B-Roll',
              trackId: 'track-v2',
              sceneId: 'sc-2',
              assetId: 'asset-broll',
              type: 'image',
              startMs: Math.round(framesToSeconds(26, tb) * 1000),
              durationMs: Math.round(framesToSeconds(16, tb) * 1000),
              offsetMs: 0,
              opacity: 0.9,
              transform: { x: 100, y: -70, scale: 0.4, rotation: 0 },
              animations: [
                {
                  property: 'scale',
                  keyframes: [
                    { id: 'kf1', timeOffsetMs: 0, value: 0.38, easing: 'linear' },
                    { id: 'kf2', timeOffsetMs: 600, value: 0.44, easing: 'linear' },
                  ],
                },
              ],
            },
          ],
        },
        { id: 'track-a1', name: 'Audio 1', type: 'audio', order: 2, isMuted: false, isLocked: false, isVisible: true, clips: [] },
        { id: 'track-a2', name: 'Audio 2', type: 'audio', order: 3, isMuted: false, isLocked: false, isVisible: true, clips: [] },
        { id: 'track-a3', name: 'Audio 3', type: 'audio', order: 4, isMuted: false, isLocked: false, isVisible: true, clips: [] },
        { id: 'track-t1', name: 'Texto 1', type: 'text', order: 5, isMuted: false, isLocked: false, isVisible: true, clips: [] },
      ],
    },
  };

  const edl = projectToEdl(project);
  return { project, edl, tb, totalFrames };
}

let activeHarnessCleanup: (() => void) | null = null;

beforeEach(async () => {
  vi.restoreAllMocks();
  clearEdlBlobUrlCache();
  for (const id of [
    'asset-img1',
    'asset-img2',
    'asset-broll',
    'asset-vid-short',
    'asset-narr',
    'asset-music',
    'asset-sfx',
  ]) {
    await deleteMediaAssetBlob(id).catch(() => undefined);
  }
});

afterEach(() => {
  activeHarnessCleanup?.();
  activeHarnessCleanup = null;
  vi.unstubAllGlobals();
});

describe('Fase D.1 — Paridad entre Preview EDL y VideoExporter', () => {
  it('1. detecta automáticamente proyectos EDL/V2/trim/speed/loop/NTSC y conserva ruta clásica simple', () => {
    const { project } = buildParityFixture();
    expect(shouldUseEdlRenderPipeline(project)).toBe(true);

    const classic = createGuidedProject({
      title: 'Clásico',
      ideaPrompt: 'Simple.',
      targetDurationSeconds: 3,
      fps: 30,
      populateInitialScenes: true,
    });
    // Sin lastAppliedEdl ni V2 ni NTSC ni trims: usa ruta clásica heredada
    const simple: Project = {
      ...classic,
      settings: { fps: 30, resolution: { width: 1280, height: 720 }, aspectRatio: '16:9' },
      timeline: undefined,
    };
    expect(shouldUseEdlRenderPipeline(simple)).toBe(false);
    expect(CanvasRenderEngine).toBeDefined();
  });

  it('2. preserva loopSource, sourceOutFrame, V2, sub-segundo, speed, transforms y NTSC en roundtrip edlToProject → projectToEdl', () => {
    const { edl, project } = buildParityFixture({ num: 30000, den: 1001 });
    // Introducir clip de vídeo en bucle explícito con recorte sub-segundo
    const edlWithLoop: EDLDocument = structuredClone(edl);
    edlWithLoop.sequence.videoTracks[1].clips.push({
      id: 'clip-v2-loop-video',
      trackId: 'track-v2',
      kind: 'video',
      name: 'Loop Short Video',
      sceneId: 'sc-1',
      mediaRefId: 'asset-vid-short',
      binding: 'timeline-clip',
      startFrame: 0,
      durationFrames: 24,
      sourceInFrame: 3,
      sourceOutFrame: 15,
      playbackRate: 1.5,
      loopSource: true,
      transform: { x: -20, y: 15, scale: 0.4, rotation: 5, opacity: 0.85 },
      colorGrade: { filterPreset: 'noir', brightness: 1.1, contrast: 1.05, saturation: 1 },
      provenance: { actorType: 'auto-director', actorId: 'test', createdAtIso: '1970-01-01T00:00:00.000Z', confidence: 1 },
      rationale: { summary: 'Loop B-roll', ruleOrCriterion: 'test' },
    });
    const converted = edlToProject(edlWithLoop, approveEdlProposal(project, edlWithLoop).project, {
      requireApproved: false,
      verifyHash: false,
    });
    expect(converted.success).toBe(true);
    const recomputed = projectToEdl(converted.project);

    const loopClip = recomputed.sequence.videoTracks[1].clips.find((c) => c.id === 'clip-v2-loop-video')!;
    expect(loopClip.loopSource).toBe(true);
    expect(loopClip.sourceInFrame).toBe(3);
    expect(loopClip.sourceOutFrame).toBe(15);
    expect(loopClip.playbackRate).toBe(1.5);
    expect(loopClip.colorGrade?.filterPreset).toBe('noir');
    expect(recomputed.sequence.fpsRational).toEqual({ num: 30000, den: 1001 });

    // Verificar computeEdlClipSourceFrame con loopSource true vs false
    expect(computeEdlClipSourceFrame(loopClip, 10)).toBe(3 + (Math.floor(10 * 1.5) % 12));
    const clampedClip = { ...loopClip, loopSource: false };
    expect(computeEdlClipSourceFrame(clampedClip, 50)).toBe(14);
  });

  it('3. soporta frecuencias racionales exactas 23.976 (24000/1001), 29.97 (30000/1001) y 59.94 (60000/1001) en exportación y móvil', async () => {
    for (const rational of [
      { num: 24000, den: 1001 },
      { num: 30000, den: 1001 },
      { num: 60000, den: 1001 },
    ]) {
      const { project, edl } = buildParityFixture(rational);
      const effectiveEdl = buildEffectiveExportEdl(project);
      expect(effectiveEdl.sequence.fpsRational).toEqual(rational);
      expect(effectiveEdl.sequence.durationFrames).toBe(edl.sequence.durationFrames);
      const info = await describeExportFormat(project, true, 'webm');
      expect(info.fpsRational).toEqual(rational);
      expect(info.usesEdlPipeline).toBe(true);
    }

    // En móvil Android: 1080p@60 se recorta a 720p@30/1 y se avisa antes de exportar; 23.976 se mantiene
    vi.stubGlobal('navigator', {
      userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/126.0 Mobile Safari/537.36',
      maxTouchPoints: 5,
    });
    const high = buildParityFixture({ num: 24000, den: 1001 }).project;
    high.settings.resolution = { width: 1920, height: 1080 };
    high.settings.fps = 60;
    high.settings.fpsRational = { num: 60, den: 1 };
    const mobileEff = effectiveSettings(high);
    expect(mobileEff.resolution).toEqual({ width: 1280, height: 720 });
    expect(mobileEff.fpsRational).toEqual({ num: 30, den: 1 });

    const mobileInfo = await describeExportFormat(high, true, 'webm');
    expect(mobileInfo.mobileLimited).toBe(true);
    expect(mobileInfo.limitations?.some((m) => m.includes('Límite móvil'))).toBe(true);
    expect(mobileInfo.limitations?.some((m) => m.includes('MediaRecorder'))).toBe(true);
  });

  it('4. garantiza paridad exacta de mezcla de audio P0 (A1+A2 ducking+A3+V1) entre Preview EDL y VideoExporter tras recarga de IndexedDB', async () => {
    const { project, edl } = buildParityFixture();
    const approved = approveEdlProposal(project, edl, { nowMs: 1700000001000 });
    const converted = edlToProject(edl, approved.project, { nowMs: 1700000002000 });
    expect(converted.success).toBe(true);

    // Guardar blobs y proyecto en IndexedDB y simular recarga (sin fileBlob en memoria ni URLs vivas)
    for (const asset of converted.project.mediaAssets) {
      await saveMediaAssetBlob(asset);
    }
    const stripped: Project = {
      ...converted.project,
      mediaAssets: converted.project.mediaAssets.map((a) => ({
        ...a,
        fileBlob: undefined,
        url: 'blob:http://localhost:3000/dead-after-reload',
      })),
    };
    await saveProjectToStorage(stripped);
    const reloaded = await getProjectFromStorage(stripped.id);
    expect(reloaded).not.toBeNull();

    const signals: Record<string, DecodedAudioLike> = {
      'asset-narr': makeSineDecoded(440, 0.5, 2.0),
      'asset-music': makeSineDecoded(220, 0.4, 1.0),
      'asset-sfx': makeSineDecoded(880, 0.3, 0.5),
    };
    const decodeAsset = async (a: MediaAsset) => signals[a.id] ?? null;

    // 1) Ruta Preview EDL directa sobre el EDL aprobado
    const previewMedia = await resolveEdlMediaAssets(edl, reloaded!.mediaAssets);
    expect(previewMedia.missingRefs).toHaveLength(0);
    const previewAudioProj = buildEdlAudioPreviewProject(edl, previewMedia.hydratedAssets);
    const previewDuration = edlDurationSeconds(edl);
    const previewAudio = await prepareProjectAudio(previewAudioProj, previewDuration, { decodeAsset });
    expect(previewAudio).not.toBeNull();

    // 2) Ruta VideoExporter sobre el Project recargado
    const exportBundle = await prepareEdlExportBundle(reloaded!);
    expect(exportBundle.missingRefs).toHaveLength(0);
    const exportAudio = await prepareProjectAudio(
      exportBundle.audioProject,
      edlDurationSeconds(exportBundle.edl),
      { decodeAsset }
    );
    expect(exportAudio).not.toBeNull();

    expect(exportAudio!.stems?.frames).toBe(previewAudio!.stems?.frames);
    expect(exportAudio!.mixerState).toEqual(previewAudio!.mixerState);

    let maxDiff = 0;
    for (let ch = 0; ch < exportAudio!.buffer.numberOfChannels; ch++) {
      const a = previewAudio!.buffer.getChannelData(ch);
      const b = exportAudio!.buffer.getChannelData(ch);
      for (let i = 0; i < a.length; i++) {
        maxDiff = Math.max(maxDiff, Math.abs(a[i] - b[i]));
      }
    }
    expect(maxDiff).toBe(0);
  });

  it('5. ejecuta exportación REAL de vídeo MP4 (H.264 + AAC) a 23.976 fps tras recarga IndexedDB y verifica con ffprobe/ffmpeg frente al Preview EDL', async () => {
    const { project, edl, tb, totalFrames } = buildParityFixture({ num: 24000, den: 1001 });
    const approved = approveEdlProposal(project, edl, { nowMs: 1700000003000 });
    const converted = edlToProject(edl, approved.project, { nowMs: 1700000004000 });
    expect(converted.success).toBe(true);

    // Persistir todos los blobs reales en IndexedDB y limpiar blobs/URLs en memoria para validar recuperación real
    for (const asset of converted.project.mediaAssets) {
      await saveMediaAssetBlob(asset);
    }
    const reloadedProject: Project = {
      ...converted.project,
      mediaAssets: converted.project.mediaAssets.map((a) => ({
        ...a,
        fileBlob: undefined,
        url: '',
      })),
    };

    // Mapas de URL vivos creados dinámicamente
    const urlByAssetId: Record<string, string> = {};
    const urlToBitmap: Record<string, SoftwareBitmap> = {};
    const bitmapsById: Record<string, SoftwareBitmap> = {
      'asset-img1': createSolidBitmap(640, 360, 210, 45, 45), // Rojo cálido (V1 clip 1)
      'asset-img2': createSolidBitmap(640, 360, 35, 90, 215), // Azul profundo (V1 clip 2)
      'asset-broll': createSolidBitmap(320, 180, 40, 210, 110), // Verde brillante (V2 overlay)
    };
    const origCreateObjectUrl = URL.createObjectURL;
    URL.createObjectURL = ((blob: Blob) => {
      const matched = converted.project.mediaAssets.find((a) => a.sizeBytes === blob.size);
      const id = matched?.id ?? `unknown-${blob.size}`;
      const u = `blob:test-live/${id}`;
      urlByAssetId[id] = u;
      if (bitmapsById[id]) urlToBitmap[u] = bitmapsById[id];
      return u;
    }) as typeof URL.createObjectURL;

    const harness = installDomAndAudioHarnesses(
      urlToBitmap,
      {
        AUDIO_NARR: makeSineDecoded(440, 0.55, 2.0),
        AUDIO_MUSIC: makeSineDecoded(220, 0.45, 1.0),
        AUDIO_SFX: makeSineDecoded(880, 0.35, 0.5),
      },
      {},
      { enableWebCodecs: true, fpsRateStr: '24000/1001' }
    );
    activeHarnessCleanup = harness.cleanup;

    try {
      const progressEvents: string[] = [];
      const result = await VideoExporter.exportProjectVideo(
        reloadedProject,
        (_pct, msg) => progressEvents.push(msg),
        { container: 'mp4' }
      );

      expect(result.extension).toBe('mp4');
      expect(result.mimeType).toBe('video/mp4');
      expect(result.usedWebCodecs).toBe(true);
      expect(result.usedEdlRenderer).toBe(true);
      expect(result.totalFrames).toBe(totalFrames);
      expect(result.fpsRational).toEqual({ num: 24000, den: 1001 });
      expect(result.audioCodec).toContain('AAC-LC');
      expect(result.musicAssetName).toBe('musica.wav');
      expect(result.narrationAssetName).toBe('locucion.wav');
      expect(result.sfxAssetNames).toEqual(['sfx.wav']);
      expect(result.blob.size).toBeGreaterThan(1500);

      // Escribir el MP4 real exportado en disco y verificar con ffprobe y ffmpeg
      const outMp4 = path.join(harness.tmpDir, 'exported_real.mp4');
      const mp4Bytes = Buffer.from(await result.blob.arrayBuffer());
      fs.writeFileSync(outMp4, mp4Bytes);

      const probe = JSON.parse(
        execFileSync('ffprobe', [
          '-v',
          'error',
          '-show_streams',
          '-show_format',
          '-of',
          'json',
          outMp4,
        ]).toString()
      );
      const videoStream = probe.streams.find((s: { codec_type: string }) => s.codec_type === 'video');
      const audioStream = probe.streams.find((s: { codec_type: string }) => s.codec_type === 'audio');

      expect(videoStream.codec_name).toBe('h264');
      expect(videoStream.width).toBe(640);
      expect(videoStream.height).toBe(360);
      expect(Number(videoStream.nb_frames)).toBe(totalFrames);
      expect(Number(videoStream.duration)).toBeCloseTo(framesToSeconds(totalFrames, tb), 2);

      expect(audioStream.codec_name).toBe('aac');
      expect(Number(audioStream.sample_rate)).toBe(48000);
      expect(Number(audioStream.channels)).toBe(2);
      expect(Number(audioStream.duration)).toBeGreaterThan(1.8);

      // Decodificar todos los frames RGBA reales desde el archivo MP4 exportado
      const decodedRawPath = path.join(harness.tmpDir, 'decoded_mp4.rgba');
      execFileSync(
        'ffmpeg',
        ['-y', '-i', outMp4, '-f', 'rawvideo', '-pix_fmt', 'rgba', decodedRawPath],
        { stdio: 'pipe' }
      );
      const decodedAll = fs.readFileSync(decodedRawPath);
      const frameByteLen = 640 * 360 * 4;
      expect(decodedAll.byteLength).toBe(totalFrames * frameByteLen);

      // Decodificar la pista de audio AAC desde el MP4 y comprobar energía sonora no nula
      const decodedAudioPath = path.join(harness.tmpDir, 'decoded_mp4.f32');
      execFileSync(
        'ffmpeg',
        ['-y', '-i', outMp4, '-f', 'f32le', '-ar', '48000', '-ac', '2', decodedAudioPath],
        { stdio: 'pipe' }
      );
      const decodedPcm = fs.readFileSync(decodedAudioPath);
      const samples = new Float32Array(
        decodedPcm.buffer,
        decodedPcm.byteOffset,
        Math.floor(decodedPcm.byteLength / 4)
      );
      let sq = 0;
      for (let i = 0; i < samples.length; i++) sq += samples[i] * samples[i];
      const audioRms = Math.sqrt(sq / Math.max(1, samples.length));
      expect(audioRms).toBeGreaterThan(0.05);

      // Renderizar Preview EDL independiente directamente sobre el EDLDocument original
      const previewCanvas = createSoftwareCanvas(640, 360);
      const previewRenderer = new EdlCanvasRenderer(previewCanvas as unknown as HTMLCanvasElement);
      const resolvedForPreview = await resolveEdlMediaAssets(edl, converted.project.mediaAssets);
      await previewRenderer.preloadMedia(resolvedForPreview.resolvedMedia);

      // Comparar frames representativos:
      // f=6 (escena 1 con filterPreset + hook + subtitulo), f=22 (transición wipe-left), f=34 (escena 2 + V2 overlay + subtitulo)
      for (const frameIdx of [6, 22, 34]) {
        const t = framesToSeconds(frameIdx, tb);
        await previewRenderer.renderFrameAt(edl, t, resolvedForPreview.resolvedMedia, {
          mode: 'export',
        });
        const previewBmp = previewCanvas._bitmap();
        const exportedSlice = decodedAll.subarray(frameIdx * frameByteLen, (frameIdx + 1) * frameByteLen);
        const diffExportMode = meanChannelDiff(previewBmp, exportedSlice);
        // Tolerancia esperada por conversión RGB -> YUV420p + compresión H.264 baseline
        expect(diffExportMode.meanAbsDiff).toBeLessThan(8);
        expect(diffExportMode.centerDiff).toBeLessThan(6);

        // Con mode: 'preview', la zona central sigue coincidiendo y el HUD queda acotado a bordes
        await previewRenderer.renderFrameAt(edl, t, resolvedForPreview.resolvedMedia, {
          mode: 'preview',
        });
        const previewHudBmp = previewCanvas._bitmap();
        const diffPreviewMode = meanChannelDiff(previewHudBmp, exportedSlice);
        expect(diffPreviewMode.centerDiff).toBeLessThan(6);
      }

      // Verificar visibilidad explícita de V2 (zona verde B-roll presente en f=34)
      const eval34 = evaluateEdlFrameAt(edl, framesToSeconds(34, tb), resolvedForPreview.resolvedMedia);
      expect(eval34.overlayLayers).toHaveLength(1);
      expect(eval34.activeSubtitles[0]?.text).toBe('Subtitulo Dos');
      const pxOverlay = decodedAll.subarray(34 * frameByteLen, 35 * frameByteLen);
      const ox = Math.floor(640 / 2 + 100);
      const oy = Math.floor(360 / 2 - 70);
      const oOff = (oy * 640 + ox) * 4;
      // Canal G dominante del overlay verde B-roll sobre fondo azul V1
      expect(pxOverlay[oOff + 1]).toBeGreaterThan(pxOverlay[oOff]);
      expect(pxOverlay[oOff + 1]).toBeGreaterThan(95);

      previewRenderer.dispose();
    } finally {
      URL.createObjectURL = origCreateObjectUrl;
    }
  }, 20000);

  it('6. conserva respaldo real WebM con MediaRecorder cuando WebCodecs no está disponible y reporta recursos faltantes sin falsificarlos', async () => {
    const { project, edl } = buildParityFixture({ num: 24, den: 1 });
    // Quitar blob de asset-broll para probar aviso honesto de recurso faltante
    const withMissingProject: Project = {
      ...project,
      mediaAssets: project.mediaAssets.map((a) =>
        a.id === 'asset-broll' ? { ...a, fileBlob: undefined, url: '' } : a
      ),
    };
    const edlWithMissing = projectToEdl(withMissingProject);
    const approved = approveEdlProposal(withMissingProject, edlWithMissing);
    const converted = edlToProject(edlWithMissing, approved.project);
    expect(converted.success).toBe(true);

    // Guardar solo los assets disponibles en IndexedDB (omitir asset-broll intencionalmente)
    for (const asset of converted.project.mediaAssets) {
      if (asset.fileBlob) await saveMediaAssetBlob(asset);
    }

    const urlToBitmap: Record<string, SoftwareBitmap> = {};
    const origCreateObjectUrl = URL.createObjectURL;
    URL.createObjectURL = ((blob: Blob) => {
      const matched = converted.project.mediaAssets.find((a) => a.sizeBytes === blob.size);
      const u = `blob:test-mr/${matched?.id ?? 'x'}`;
      if (matched?.id === 'asset-img1') urlToBitmap[u] = createSolidBitmap(640, 360, 180, 70, 50);
      if (matched?.id === 'asset-img2') urlToBitmap[u] = createSolidBitmap(640, 360, 40, 80, 190);
      return u;
    }) as typeof URL.createObjectURL;

    const harness = installDomAndAudioHarnesses(
      urlToBitmap,
      {
        AUDIO_NARR: makeSineDecoded(440, 0.55, 2.0),
        AUDIO_MUSIC: makeSineDecoded(220, 0.45, 1.0),
        AUDIO_SFX: makeSineDecoded(880, 0.35, 0.5),
      },
      {},
      { enableWebCodecs: false, fpsRateStr: '24' }
    );
    activeHarnessCleanup = harness.cleanup;

    try {
      const result = await VideoExporter.exportProjectVideo(
        converted.project,
        () => undefined,
        { container: 'webm' }
      );
      expect(result.usedWebCodecs).toBe(false);
      expect(result.usedEdlRenderer).toBe(true);
      expect(result.extension).toBe('webm');
      expect(result.missingMediaNames).toContain('broll_v2.png');
      expect(result.warnings?.some((w) => w.includes('MediaRecorder'))).toBe(true);
      expect(result.warnings?.some((w) => w.includes('broll_v2.png'))).toBe(true);
      expect(result.blob.size).toBeGreaterThan(500);

      const webmPath = path.join(harness.tmpDir, 'mr_verify.webm');
      fs.writeFileSync(webmPath, Buffer.from(await result.blob.arrayBuffer()));
      const probe = JSON.parse(
        execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', webmPath]).toString()
      );
      expect(probe.streams[0].codec_name).toBe('vp8');
      expect(probe.streams[0].width).toBe(640);
      expect(probe.streams[0].height).toBe(360);
      expect(edl.sequence.durationFrames).toBeGreaterThan(0);
    } finally {
      URL.createObjectURL = origCreateObjectUrl;
    }
  }, 20000);
});
