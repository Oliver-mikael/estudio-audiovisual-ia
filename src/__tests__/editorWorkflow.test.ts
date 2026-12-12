import 'fake-indexeddb/auto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  approveEdlProposal,
  createGuidedProject,
  generateGuidedAutoDirectorProposal,
} from '../services/guided/guidedProduction';
import {
  TimelineEngine,
  UndoRedoManager,
  rehydrateProjectSnapshotBlobs,
  sanitizeProjectForHistoryStorage,
} from '../services/timeline/timelineEngine';
import {
  saveHistoryToStorage,
  saveMediaAssetBlob,
  saveProjectToStorage,
} from '../services/storage/db';
import { edlToProject } from '../engine/edl/edlToProject';
import { projectToEdl } from '../engine/edl/projectAdapter';
import { buildEffectiveExportEdl, shouldUseEdlRenderPipeline } from '../engine/edl/edlExportBridge';
import { createTimebase, framesToSeconds } from '../engine/edl/timebase';
import { matchShortcut } from '../engine/shortcuts';
import { DecodedAudioLike, NARRATION_SAMPLE_RATE } from '../engine/audioTrack';
import { VideoExporter } from '../engine/exporter';
import { audioMixer } from '../services/audio/AudioMixer';
import type { MediaAsset, Project } from '../types';

function makeMediaAsset(
  id: string,
  name: string,
  type: MediaAsset['type'],
  bytesLabel: string,
  extra: Partial<MediaAsset> = {}
): MediaAsset {
  const payload = `${bytesLabel}:${id}`.padEnd(256, '_');
  const file = new File([new TextEncoder().encode(payload)], name, {
    type:
      type === 'image'
        ? 'image/png'
        : type === 'video'
        ? 'video/mp4'
        : 'audio/wav',
  });
  return {
    id,
    name,
    type,
    url: `blob:ephemeral/${id}`,
    fileBlob: file,
    mimeType: file.type,
    sizeBytes: file.size,
    license: 'User Owned',
    provenance: 'Test Fixture',
    createdAt: 1700000000000,
    width: type === 'audio' ? undefined : 640,
    height: type === 'audio' ? undefined : 360,
    ...extra,
  };
}

function makeSineDecoded(freqHz: number, amplitude: number, durationSec: number): DecodedAudioLike {
  const length = Math.round(NARRATION_SAMPLE_RATE * durationSec);
  const left = new Float32Array(length);
  const right = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const sample = Math.sin((2 * Math.PI * freqHz * i) / NARRATION_SAMPLE_RATE) * amplitude;
    left[i] = sample;
    right[i] = sample;
  }
  return {
    sampleRate: NARRATION_SAMPLE_RATE,
    length,
    numberOfChannels: 2,
    getChannelData: (ch: number) => (ch === 0 ? left : right),
  };
}

// ---------------------------------------------------------------------------
// Software Canvas 2D + Real ffmpeg WebCodecs harness for post-edit export test
// ---------------------------------------------------------------------------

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

function parseColor(css: string): [number, number, number, number] {
  const s = css.trim().toLowerCase();
  if (s.startsWith('#') && s.length === 7) {
    return [
      parseInt(s.slice(1, 3), 16),
      parseInt(s.slice(3, 5), 16),
      parseInt(s.slice(5, 7), 16),
      255,
    ];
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

function createSoftwareCanvas(width = 320, height = 180) {
  let w = width;
  let h = height;
  let pixels = new Uint8ClampedArray(w * h * 4);
  const stack: Array<{
    alpha: number;
    fillStyle: string;
    filter: string;
    tx: number;
    ty: number;
    scaleX: number;
    scaleY: number;
    rotation: number;
    textAlign: string;
  }> = [];

  let state = {
    alpha: 1,
    fillStyle: '#000000',
    filter: 'none',
    tx: 0,
    ty: 0,
    scaleX: 1,
    scaleY: 1,
    rotation: 0,
    textAlign: 'left',
  };

  let pathBounds: { x: number; y: number; w: number; h: number } | null = null;
  const textCalls: string[] = [];

  const blendPixel = (px: number, py: number, r: number, g: number, b: number, srcA: number) => {
    const ix = Math.floor(px);
    const iy = Math.floor(py);
    if (ix < 0 || iy < 0 || ix >= w || iy >= h) return;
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
    if (state.filter.includes('grayscale(1)')) {
      const lum = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
      return [lum, lum, lum];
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

  const fillTransformedRect = (
    rx: number,
    ry: number,
    rw: number,
    rh: number,
    r: number,
    g: number,
    b: number,
    a: number
  ) => {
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
    get globalAlpha() { return state.alpha; },
    set globalAlpha(v: number) { state.alpha = Number.isFinite(v) ? v : 1; },
    get fillStyle() { return state.fillStyle; },
    set fillStyle(v: unknown) {
      if (typeof v === 'string') state.fillStyle = v;
      else if (v && typeof v === 'object' && 'primary' in v) state.fillStyle = String((v as { primary: string }).primary);
    },
    strokeStyle: '#000000',
    lineWidth: 1,
    font: '16px sans-serif',
    get textAlign() { return state.textAlign; },
    set textAlign(v: string) { state.textAlign = v; },
    textBaseline: 'middle',
    get filter() { return state.filter; },
    set filter(v: string) { state.filter = v || 'none'; },
    save() { stack.push({ ...state }); },
    restore() {
      const prev = stack.pop();
      if (prev) state = prev;
    },
    translate(x: number, y: number) {
      state.tx += x * state.scaleX;
      state.ty += y * state.scaleY;
    },
    scale(x: number, y: number) {
      state.scaleX *= x;
      state.scaleY *= y;
    },
    rotate(rad: number) { state.rotation += rad; },
    clearRect(rx: number, ry: number, rw: number, rh: number) {
      const x0 = Math.max(0, Math.floor(rx));
      const y0 = Math.max(0, Math.floor(ry));
      const x1 = Math.min(w, Math.ceil(rx + rw));
      const y1 = Math.min(h, Math.ceil(ry + rh));
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const off = (y * w + x) * 4;
          pixels[off] = pixels[off + 1] = pixels[off + 2] = pixels[off + 3] = 0;
        }
      }
    },
    fillRect(rx: number, ry: number, rw: number, rh: number) {
      const [r, g, b, a] = parseColor(state.fillStyle);
      const [fr, fg, fb] = applyFilterRgb(r, g, b);
      fillTransformedRect(rx, ry, rw, rh, fr, fg, fb, a / 255);
    },
    strokeRect() {},
    beginPath() { pathBounds = null; },
    rect(rx: number, ry: number, rw: number, rh: number) { pathBounds = { x: rx, y: ry, w: rw, h: rh }; },
    roundRect(rx: number, ry: number, rw: number, rh: number) { pathBounds = { x: rx, y: ry, w: rw, h: rh }; },
    clip() {},
    fill() {
      if (pathBounds) {
        const [r, g, b, a] = parseColor(state.fillStyle);
        const [fr, fg, fb] = applyFilterRgb(r, g, b);
        fillTransformedRect(pathBounds.x, pathBounds.y, pathBounds.w, pathBounds.h, fr, fg, fb, a / 255);
      }
    },
    stroke() {},
    createLinearGradient() {
      const stops: string[] = [];
      return {
        addColorStop(_o: number, c: string) { stops.push(c); },
        get primary() { return stops[1] || stops[0] || '#1e1b4b'; },
      };
    },
    measureText(text: string) { return { width: text.length * 10 }; },
    fillText(text: string, x: number, y: number) {
      textCalls.push(text);
      const [r, g, b, a] = parseColor(state.fillStyle);
      const [tx, ty] = transformPoint(x, y);
      const boxW = Math.min(w - 8, Math.max(12, text.length * 4));
      const startX = state.textAlign === 'center' ? tx - boxW / 2 : tx;
      for (let py = Math.floor(ty - 2); py < Math.ceil(ty + 2); py++) {
        for (let px = Math.floor(startX); px < Math.ceil(startX + boxW); px++) {
          blendPixel(px, py, r, g, b, a / 255);
        }
      }
    },
    drawImage(source: unknown, dx: number, dy: number, dw: number, dh: number) {
      const srcBmp =
        source && typeof source === 'object' && '__softwareBitmap' in source
          ? (source as { __softwareBitmap: SoftwareBitmap }).__softwareBitmap
          : null;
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
        const sy = Math.floor(Math.max(0, Math.min(0.9999, (py - originY) / destH)) * srcBmp.height);
        for (let px = minX; px < maxX; px++) {
          const sx = Math.floor(Math.max(0, Math.min(0.9999, (px - originX) / destW)) * srcBmp.width);
          const sOff = (sy * srcBmp.width + sx) * 4;
          const [fr, fg, fb] = applyFilterRgb(srcBmp.data[sOff], srcBmp.data[sOff + 1], srcBmp.data[sOff + 2]);
          blendPixel(px, py, fr, fg, fb, srcBmp.data[sOff + 3] / 255);
        }
      }
    },
  };

  return {
    get width() { return w; },
    set width(n: number) {
      const nw = Math.max(2, Math.round(n));
      if (nw !== w) { w = nw; pixels = new Uint8ClampedArray(w * h * 4); }
    },
    get height() { return h; },
    set height(n: number) {
      const nh = Math.max(2, Math.round(n));
      if (nh !== h) { h = nh; pixels = new Uint8ClampedArray(w * h * 4); }
    },
    getContext(kind: string) { return kind === '2d' ? ctx : null; },
    toBlob(cb: (blob: Blob | null) => void, type = 'image/jpeg') {
      cb(new Blob([pixels.slice(0, 64)], { type }));
    },
    _bitmap(): SoftwareBitmap {
      return { width: w, height: h, data: new Uint8ClampedArray(pixels) };
    },
    _textCalls: textCalls,
  };
}

function splitAnnexBH264(buf: Buffer) {
  const nalus: Buffer[] = [];
  let i = 0;
  while (i < buf.length) {
    let sc = -1;
    for (let j = i; j < buf.length - 3; j++) {
      if (buf[j] === 0 && buf[j + 1] === 0 && (buf[j + 2] === 1 || (buf[j + 2] === 0 && buf[j + 3] === 1))) {
        sc = j;
        break;
      }
    }
    if (sc < 0) break;
    const scLen = buf[sc + 2] === 1 ? 3 : 4;
    let next = buf.length;
    for (let j = sc + scLen; j < buf.length - 3; j++) {
      if (buf[j] === 0 && buf[j + 1] === 0 && (buf[j + 2] === 1 || (buf[j + 2] === 0 && buf[j + 3] === 1))) {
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
    1, sps[1], sps[2], sps[3], 0xff, 0xe1,
    (sps.length >> 8) & 0xff, sps.length & 0xff, ...sps,
    1, (pps.length >> 8) & 0xff, pps.length & 0xff, ...pps,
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

class HarnessEncodedChunk {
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
  copyTo(dest: ArrayBuffer | ArrayBufferView): void {
    const out = dest instanceof ArrayBuffer ? new Uint8Array(dest) : new Uint8Array(dest.buffer, dest.byteOffset, dest.byteLength);
    out.set(this.bytes);
  }
}

let cleanupHarness: (() => void) | null = null;

afterEach(() => {
  cleanupHarness?.();
  cleanupHarness = null;
  vi.unstubAllGlobals();
});

describe('Fase E — Editor Realmente Funcional: flujos reales de edición, historial y exportación', () => {
  it('1. edita un proyecto aprobado desde Producción Guiada (reordenar, recorte racional 23.976fps, split y loopSource)', () => {
    const img1 = makeMediaAsset('img-1', 'apertura.png', 'image', 'IMG1');
    const img2 = makeMediaAsset('img-2', 'desarrollo.png', 'image', 'IMG2');
    const vid1 = makeMediaAsset('vid-1', 'dron.mp4', 'video', 'VID1', { durationSeconds: 2.0 });
    const narr = makeMediaAsset('aud-narr', 'locucion.wav', 'audio', 'NARR', { durationSeconds: 12 });
    const music = makeMediaAsset('aud-music', 'musica.wav', 'audio', 'MUSIC', { durationSeconds: 20 });

    let project = createGuidedProject({
      title: 'Documental Fase E',
      ideaPrompt: 'La historia del ferrocarril eléctrico. Su impacto en la ciudad.',
      targetDurationSeconds: 10,
      fps: 23.976,
      aspectRatio: '16:9',
    });
    project = {
      ...project,
      mediaAssets: [img1, img2, vid1, narr, music],
      narrationAssetId: narr.id,
      musicAssetId: music.id,
      script: {
        ...project.script,
        scenes: [
          {
            ...project.script.scenes[0],
            imageAssetId: img1.id,
            durationSeconds: 3,
            subtitles: [{ text: 'Sub escena 1A', startSeconds: 0, durationSeconds: 1.4 }, { text: 'Sub escena 1B', startSeconds: 1.6, durationSeconds: 1.2 }],
          },
          {
            ...project.script.scenes[1],
            videoAssetId: vid1.id,
            durationSeconds: 2,
            subtitles: [{ text: 'Sub escena 2', startSeconds: 0.2, durationSeconds: 1.5 }],
          },
        ],
      },
    };

    const run = generateGuidedAutoDirectorProposal(project);
    expect(run.proposal.valid).toBe(true);
    const approved = approveEdlProposal(project, run.proposal.proposedEdl, { nowMs: 1700000000000 });
    expect(approved.valid).toBe(true);

    const converted = edlToProject(run.proposal.proposedEdl, approved.project, { nowMs: 1700000001000 });
    expect(converted.success).toBe(true);
    let edited = TimelineEngine.ensureTimeline(converted.project);

    // a) Frame step para 24000/1001 (~42ms) y snap a timebase racional
    expect(TimelineEngine.resolveProjectTimebase(edited)).toEqual({ num: 1001, den: 24000 });
    expect(TimelineEngine.getFrameStepMs(edited)).toBe(42);
    const snapped = TimelineEngine.snapMsToTimebase(1250, edited, 1);
    expect(snapped).toBe(1251); // 30 frames a 23.976fps

    // b) Reordenar escena 1 después de escena 2 en V1
    const v1Before = edited.timeline!.tracks.find((t) => t.id === 'track-v1')!;
    const firstClipId = v1Before.clips[0].id;
    const secondClipId = v1Before.clips[1].id;
    edited = TimelineEngine.moveClipRelative(edited, 'track-v1', firstClipId, 1);
    const v1Reordered = edited.timeline!.tracks.find((t) => t.id === 'track-v1')!;
    expect(v1Reordered.clips.map((c) => c.id)).toEqual([secondClipId, firstClipId]);
    expect(v1Reordered.clips[0].startMs).toBe(0);
    expect(v1Reordered.clips[1].startMs).toBe(v1Reordered.clips[0].durationMs);
    expect(edited.script.scenes[0].id).toBe(v1Reordered.clips[0].sceneId);

    // c) Extender salida del clip de vídeo más allá de 2.0s -> activa loopSource y ripple en V1
    edited = TimelineEngine.trimClipOut(edited, 'track-v1', secondClipId, 3200, {
      rippleSequence: true,
    });
    const v1AfterExtend = edited.timeline!.tracks.find((t) => t.id === 'track-v1')!;
    const extendedVideoClip = v1AfterExtend.clips[0];
    expect(extendedVideoClip.durationMs).toBe(3200);
    expect(extendedVideoClip.loopSource).toBe(true);
    expect(v1AfterExtend.clips[1].startMs).toBe(3200);

    // d) Trim In (+600ms) y Trim In hacia atrás (-300ms) con ripple
    const secondClip = v1AfterExtend.clips[1];
    edited = TimelineEngine.trimClipIn(edited, 'track-v1', secondClip.id, 600, {
      rippleSequence: true,
    });
    let trimmedSecond = edited.timeline!.tracks.find((t) => t.id === 'track-v1')!.clips[1];
    expect(trimmedSecond.offsetMs).toBe(600);
    edited = TimelineEngine.trimClipIn(edited, 'track-v1', trimmedSecond.id, -300, {
      rippleSequence: true,
    });
    trimmedSecond = edited.timeline!.tracks.find((t) => t.id === 'track-v1')!.clips[1];
    expect(trimmedSecond.offsetMs).toBe(300);

    // e) Split at playhead preserva assetId, playbackRate y divide subtítulos entre dos escenas
    edited = {
      ...edited,
      timeline: {
        ...edited.timeline!,
        tracks: edited.timeline!.tracks.map((t) =>
          t.id === 'track-v1'
            ? {
                ...t,
                clips: t.clips.map((c) =>
                  c.id === trimmedSecond.id ? { ...c, speed: 1.5 } : c
                ),
              }
            : t
        ),
      },
    };
    const splitPoint = trimmedSecond.startMs + 1500;
    edited = TimelineEngine.splitClipAtPlayhead(edited, 'track-v1', trimmedSecond.id, splitPoint);
    const v1Split = edited.timeline!.tracks.find((t) => t.id === 'track-v1')!;
    expect(v1Split.clips.length).toBe(3);
    expect(v1Split.clips[1].assetId).toBe(img1.id);
    expect(v1Split.clips[2].assetId).toBe(img1.id);
    expect(v1Split.clips[2].speed).toBe(1.5);
    expect(v1Split.clips[2].sceneId).not.toBe(v1Split.clips[1].sceneId);
    const part2Scene = edited.script.scenes.find((s) => s.id === v1Split.clips[2].sceneId)!;
    expect(part2Scene.subtitles?.length).toBe(1);
    expect((part2Scene.subtitles?.[0] as { text: string }).text).toBe('Sub escena 1B');
  });

  it('2. reemplaza recursos sin guardar URLs blob efímeras y protege recursos en uso al eliminar', () => {
    const img1 = makeMediaAsset('img-1', 'a.png', 'image', 'A');
    const img2 = makeMediaAsset('img-2', 'b.png', 'image', 'B');
    const unused = makeMediaAsset('img-unused', 'libre.png', 'image', 'UNUSED');
    const narr = makeMediaAsset('aud-narr', 'voz.wav', 'audio', 'VOZ', { durationSeconds: 5 });

    let project = createGuidedProject({
      title: 'Seguridad de Medios',
      ideaPrompt: 'Escena única.',
      targetDurationSeconds: 6,
    });
    project = {
      ...project,
      mediaAssets: [img1, img2, unused, narr],
      narrationAssetId: narr.id,
      script: {
        ...project.script,
        scenes: [{ ...project.script.scenes[0], imageAssetId: img1.id }],
      },
    };
    project = TimelineEngine.ensureTimeline(project);
    const clipV1 = project.timeline!.tracks.find((t) => t.id === 'track-v1')!.clips[0];

    // Reemplazo válido de imagen
    const replaced = TimelineEngine.replaceClipMediaAsset(project, 'track-v1', clipV1.id, img2);
    const updatedClip = replaced.timeline!.tracks.find((t) => t.id === 'track-v1')!.clips[0];
    const updatedScene = replaced.script.scenes[0];
    expect(updatedClip.assetId).toBe(img2.id);
    expect(updatedScene.imageAssetId).toBe(img2.id);
    expect(updatedScene.imageUrl).toBeUndefined(); // Nunca persiste blob: efímera

    // Intento de asignar audio a pista de vídeo debe ser ignorado
    const invalidSwap = TimelineEngine.replaceClipMediaAsset(replaced, 'track-v1', clipV1.id, narr);
    expect(invalidSwap.timeline!.tracks.find((t) => t.id === 'track-v1')!.clips[0].assetId).toBe(img2.id);

    // Borrado seguro bloquea img2 (en uso por clip/escena) y narr (en uso global), pero permite unused e img1 (ya reemplazada)
    expect(TimelineEngine.deleteAssetSafelyFromProject(replaced, img2.id).success).toBe(false);
    expect(TimelineEngine.deleteAssetSafelyFromProject(replaced, narr.id).success).toBe(false);

    const delUnused = TimelineEngine.deleteAssetSafelyFromProject(replaced, unused.id);
    expect(delUnused.success).toBe(true);
    expect(delUnused.project.mediaAssets.some((a) => a.id === unused.id)).toBe(false);
  });

  it('3. gestiona texto en V2, subtítulos sincronizados, color/filtros, encuadre, audio P0 y Undo/Redo tras recarga de IndexedDB', async () => {
    const img1 = makeMediaAsset('img-rehydrate', 'foto.png', 'image', 'REHYDRATE');
    const music = makeMediaAsset('aud-bg', 'bg.wav', 'audio', 'BGMUSIC', { durationSeconds: 8 });

    let project = createGuidedProject({
      title: 'Persistencia Undo/Redo',
      ideaPrompt: 'Escena de prueba.',
      targetDurationSeconds: 6,
    });
    project = {
      ...project,
      mediaAssets: [img1, music],
      musicAssetId: music.id,
      script: {
        ...project.script,
        scenes: [{ ...project.script.scenes[0], imageAssetId: img1.id, durationSeconds: 4, subtitles: [] }],
      },
    };
    project = TimelineEngine.ensureTimeline(project);
    await saveMediaAssetBlob(img1);
    await saveMediaAssetBlob(music);

    const mgr = new UndoRedoManager(30);
    const step0 = project;

    // Paso 1: Añadir título en V2 con estilo personalizado
    mgr.pushState(step0);
    const { project: step1, clipId: textId } = TimelineEngine.insertTextOverlayClip(step0, 0, {
      text: 'Título Principal',
      durationMs: 2500,
      fontSize: 48,
      color: '#fde047',
      backgroundColor: 'rgba(15, 23, 42, 0.8)',
    });
    expect(textId).toBeTruthy();

    // Paso 2: Añadir + actualizar subtítulo sincronizado
    mgr.pushState(step1);
    let step2 = TimelineEngine.addSubtitleCue(step1, step1.script.scenes[0].id, {
      text: 'Subtítulo inicial',
      startSeconds: 0.5,
      durationSeconds: 2.0,
      animation: 'SlideUp',
    });
    step2 = TimelineEngine.updateSubtitleCue(step2, step2.script.scenes[0].id, 0, {
      text: 'Subtítulo editado',
    });

    // Paso 3: Aplicar filtro noir + framing contain + AudioMixer P0
    mgr.pushState(step2);
    audioMixer.syncFromProject(step2);
    audioMixer.setTrackVolume('track-a2', 0.45);
    audioMixer.setDuckingEnabled(false);
    let step3 = audioMixer.applyToProject(step2);
    step3 = {
      ...step3,
      timeline: {
        ...step3.timeline!,
        tracks: step3.timeline!.tracks.map((tr) =>
          tr.id === 'track-v1'
            ? {
                ...tr,
                clips: tr.clips.map((c) => ({
                  ...c,
                  framing: 'contain' as const,
                  filterPreset: 'noir' as const,
                  colorAdjustments: {
                    brightness: 0.15,
                    contrast: 1.2,
                    saturation: 0,
                    temperature: 0,
                    vignette: 0,
                  },
                })),
              }
            : tr
        ),
      },
    };
    step3 = TimelineEngine.syncScenesFromTimeline(step3);

    // Verificar EDL generado refleja todos los cambios
    expect(shouldUseEdlRenderPipeline(step3)).toBe(true);
    const edl = projectToEdl(step3);
    expect(edl.sequence.videoTracks[0].clips[0].transform?.framing).toBe('contain');
    expect(edl.sequence.videoTracks[0].clips[0].colorGrade?.filterPreset).toBe('noir');
    expect(edl.sequence.videoTracks[1].clips[0].textPayload).toBe('Título Principal');
    expect(edl.sequence.videoTracks[1].clips[0].textStyle?.color).toBe('#fde047');
    expect(edl.sequence.subtitles[0].text).toBe('Subtítulo editado');
    expect(edl.sequence.audioMix.duckingEnabled).toBe(false);
    expect(edl.sequence.audioTracks.find((t) => t.id === 'track-a2')?.volume).toBeCloseTo(0.45, 2);

    // Persistir proyecto + historial (sin URLs blob efímeras) y simular recarga
    const sanitized = sanitizeProjectForHistoryStorage(step3);
    expect(sanitized.mediaAssets.every((a) => !a.url.startsWith('blob:'))).toBe(true);
    await saveProjectToStorage(sanitized);
    await saveHistoryToStorage(step3.id, mgr.exportHistoryStacks(step3));

    vi.resetModules();
    const {
      getProjectFromStorage: reloadProject,
      getHistoryFromStorage: reloadHistory,
      getMediaAssetBlob: reloadBlob,
    } = await import('../services/storage/db');

    const loadedProj = await reloadProject(step3.id);
    const loadedHist = await reloadHistory(step3.id);
    expect(loadedProj).not.toBeNull();
    expect(loadedHist?.past).toHaveLength(3);

    // Simular restauración + Ctrl+Z + rehidratación de blobs desde IndexedDB
    const mgrReloaded = new UndoRedoManager(30);
    mgrReloaded.hydrateFromHistory(loadedHist!.past, loadedHist!.future);
    const undoneToStep2 = mgrReloaded.undo(loadedProj!)!;
    const dbImg = await reloadBlob(img1.id);
    const dbMusic = await reloadBlob(music.id);
    const rehydrated = rehydrateProjectSnapshotBlobs(
      undoneToStep2,
      [dbImg!, dbMusic!].filter(Boolean)
    );

    expect(rehydrated.timeline!.tracks.find((t) => t.id === 'track-v1')!.clips[0].filterPreset).toBeUndefined();
    expect(rehydrated.script.scenes[0].subtitles).toHaveLength(1);
    expect(rehydrated.mediaAssets.every((a) => Boolean(a.fileBlob))).toBe(true);

    // Redo recupera filtro noir y texto en V2
    const redoneToStep3 = mgrReloaded.redo(rehydrated)!;
    expect(redoneToStep3.timeline!.tracks.find((t) => t.id === 'track-v1')!.clips[0].filterPreset).toBe('noir');
    expect(redoneToStep3.timeline!.tracks.find((t) => t.id === 'track-v2')!.clips[0].textPayload).toBe('Título Principal');

    // Verificar atajos de teclado Ctrl+Z / Ctrl+Y / Cmd+Shift+Z y protección al escribir
    expect(matchShortcut({ key: 'z', ctrlKey: true }, null)).toBe('undo');
    expect(matchShortcut({ key: 'y', ctrlKey: true }, null)).toBe('redo');
    expect(matchShortcut({ key: 'z', metaKey: true, shiftKey: true }, null)).toBe('redo');
    expect(matchShortcut({ key: ' ', ctrlKey: false }, { tagName: 'INPUT' } as unknown as EventTarget)).toBeNull();
  });

  it('4. exporta un vídeo MP4 real (H.264 + AAC) coherente con las ediciones hechas en el editor (reorden + recorte + texto V2 + filtro noir + subtítulo + audio P0)', async () => {
    const imgRed = makeMediaAsset('asset-red', 'rojo.png', 'image', 'RED_IMG');
    const imgBlue = makeMediaAsset('asset-blue', 'azul.png', 'image', 'BLUE_IMG');
    const narr = makeMediaAsset('asset-voz', 'voz.wav', 'audio', 'AUDIO_NARR', { durationSeconds: 2.0 });
    const music = makeMediaAsset('asset-mus', 'mus.wav', 'audio', 'AUDIO_MUSIC', { durationSeconds: 2.0 });

    let project = createGuidedProject({
      title: 'Export Editado',
      ideaPrompt: 'Primera escena. Segunda escena.',
      targetDurationSeconds: 4,
      fps: 24,
      aspectRatio: '16:9',
    });
    project = {
      ...project,
      mediaAssets: [imgRed, imgBlue, narr, music],
      narrationAssetId: narr.id,
      musicAssetId: music.id,
      settings: {
        ...project.settings,
        resolution: { width: 320, height: 180 },
        fps: 24,
        fpsRational: { num: 24, den: 1 },
      },
      script: {
        ...project.script,
        scenes: [
          { ...project.script.scenes[0], imageAssetId: imgRed.id, durationSeconds: 1.5, subtitles: [] },
          { ...project.script.scenes[1], imageAssetId: imgBlue.id, durationSeconds: 1.5, subtitles: [] },
        ],
      },
    };

    const run = generateGuidedAutoDirectorProposal(project);
    const approved = approveEdlProposal(project, run.proposal.proposedEdl, { nowMs: 1700000005000 });
    let edited = edlToProject(run.proposal.proposedEdl, approved.project, { nowMs: 1700000006000 }).project;
    edited = TimelineEngine.ensureTimeline(edited);

    // Mutaciones reales del editor:
    // 1) Reordenar escenas (azul primero, rojo segundo)
    const v1 = edited.timeline!.tracks.find((t) => t.id === 'track-v1')!;
    const firstId = v1.clips[0].id;
    edited = TimelineEngine.moveClipRelative(edited, 'track-v1', firstId, 1);

    // 2) Recortar ambas escenas a 1.0s exactos (24 frames @24fps -> total 48 frames / 2.0s)
    const clipsAfterReorder = edited.timeline!.tracks.find((t) => t.id === 'track-v1')!.clips;
    edited = TimelineEngine.trimClipOut(edited, 'track-v1', clipsAfterReorder[0].id, 1000, { rippleSequence: true });
    edited = TimelineEngine.trimClipOut(edited, 'track-v1', clipsAfterReorder[1].id, 1000, { rippleSequence: true });

    // 3) Aplicar filtro noir al primer clip (azul -> gris) y texto V2 + subtítulo en escena 1
    edited = {
      ...edited,
      timeline: {
        ...edited.timeline!,
        tracks: edited.timeline!.tracks.map((tr) =>
          tr.id === 'track-v1'
            ? {
                ...tr,
                clips: tr.clips.map((c, idx) =>
                  idx === 0 ? { ...c, filterPreset: 'noir' as const } : c
                ),
              }
            : tr
        ),
      },
    };
    edited = TimelineEngine.syncScenesFromTimeline(edited);
    edited = TimelineEngine.insertTextOverlayClip(edited, 0, {
      text: 'TITULO EDITADO',
      durationMs: 1000,
      fontSize: 28,
      color: '#ffffff',
      backgroundColor: '#1e293b',
    }).project;
    edited = TimelineEngine.addSubtitleCue(edited, edited.script.scenes[0].id, {
      text: 'Subtítulo editado real',
      startSeconds: 0.1,
      durationSeconds: 0.8,
      animation: 'Fade',
    });

    // Guardar blobs en IndexedDB y simular pérdida de URLs temporales
    for (const asset of edited.mediaAssets) {
      await saveMediaAssetBlob(asset);
    }
    const strippedForExport: Project = {
      ...edited,
      mediaAssets: edited.mediaAssets.map((a) => ({ ...a, fileBlob: undefined, url: '' })),
    };

    const effectiveEdl = buildEffectiveExportEdl(strippedForExport);
    expect(effectiveEdl.sequence.durationFrames).toBe(48);
    const tb = createTimebase(24);

    // Instalar harness DOM + WebCodecs + AudioContext respaldado por ffmpeg real
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eai-phase-e-'));
    const bitmapsById: Record<string, SoftwareBitmap> = {
      [imgRed.id]: createSolidBitmap(320, 180, 220, 40, 40),
      [imgBlue.id]: createSolidBitmap(320, 180, 30, 80, 230),
    };
    const urlToBitmap: Record<string, SoftwareBitmap> = {};
    const origCreateObjectUrl = URL.createObjectURL;
    URL.createObjectURL = ((blob: Blob) => {
      const match = edited.mediaAssets.find((a) => a.sizeBytes === blob.size);
      const id = match?.id ?? `unk-${blob.size}`;
      const u = `blob:phase-e/${id}`;
      if (bitmapsById[id]) urlToBitmap[u] = bitmapsById[id];
      return u;
    }) as typeof URL.createObjectURL;

    const canvases: ReturnType<typeof createSoftwareCanvas>[] = [];
    vi.stubGlobal('document', {
      createElement: (tag: string) => {
        if (tag === 'canvas') {
          const c = createSoftwareCanvas(320, 180);
          canvases.push(c);
          return c;
        }
        return {};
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
        public __softwareBitmap = createSolidBitmap(8, 8, 0, 0, 0);
        private _src = '';
        get src() { return this._src; }
        set src(val: string) {
          this._src = val;
          const bmp = urlToBitmap[val];
          if (bmp) {
            this.__softwareBitmap = bmp;
            this.naturalWidth = this.width = bmp.width;
            this.naturalHeight = this.height = bmp.height;
            queueMicrotask(() => this.onload?.());
          } else {
            queueMicrotask(() => this.onerror?.());
          }
        }
      }
    );

    const decodedByKey: Record<string, DecodedAudioLike> = {
      AUDIO_NARR: makeSineDecoded(440, 0.5, 2.0),
      AUDIO_MUSIC: makeSineDecoded(220, 0.35, 2.0),
    };
    class HarnessAudioBuffer {
      sampleRate: number;
      length: number;
      numberOfChannels: number;
      duration: number;
      private chs: Float32Array[];
      constructor(init: { length: number; numberOfChannels: number; sampleRate: number }) {
        this.length = init.length;
        this.numberOfChannels = init.numberOfChannels;
        this.sampleRate = init.sampleRate;
        this.duration = init.length / init.sampleRate;
        this.chs = Array.from({ length: init.numberOfChannels }, () => new Float32Array(init.length));
      }
      getChannelData(c: number) { return this.chs[Math.min(c, this.chs.length - 1)]; }
    }
    class HarnessAudioContext {
      sampleRate = NARRATION_SAMPLE_RATE;
      createBuffer(channels: number, length: number, sampleRate: number) {
        return new HarnessAudioBuffer({ numberOfChannels: channels, length, sampleRate });
      }
      async decodeAudioData(buf: ArrayBuffer) {
        const tag = new TextDecoder().decode(new Uint8Array(buf).subarray(0, 64));
        const key = Object.keys(decodedByKey).find((k) => tag.includes(k));
        const d = key ? decodedByKey[key] : null;
        if (!d) throw new Error('Audio no soportado');
        const ab = new HarnessAudioBuffer({ numberOfChannels: d.numberOfChannels, length: d.length, sampleRate: NARRATION_SAMPLE_RATE });
        for (let c = 0; c < d.numberOfChannels; c++) ab.getChannelData(c).set(d.getChannelData(c));
        return ab;
      }
      async close() {}
    }
    vi.stubGlobal('AudioBuffer', HarnessAudioBuffer);
    vi.stubGlobal('AudioContext', HarnessAudioContext);
    vi.stubGlobal('OfflineAudioContext', HarnessAudioContext);
    vi.stubGlobal('EncodedVideoChunk', HarnessEncodedChunk);
    vi.stubGlobal('EncodedAudioChunk', HarnessEncodedChunk);
    vi.stubGlobal('VideoFrame', class {
      timestamp: number;
      duration: number;
      bitmap: SoftwareBitmap;
      constructor(c: ReturnType<typeof createSoftwareCanvas>, init: { timestamp: number; duration: number }) {
        this.timestamp = init.timestamp;
        this.duration = init.duration;
        this.bitmap = c._bitmap();
      }
      close() {}
    });
    vi.stubGlobal('VideoEncoder', class {
      static async isConfigSupported(cfg: { codec: string }) { return { supported: cfg.codec === 'avc1.42E01E' }; }
      private out: (c: HarnessEncodedChunk, m?: unknown) => void;
      private w = 320;
      private h = 180;
      private frames: Array<{ bitmap: SoftwareBitmap; timestamp: number; duration: number }> = [];
      encodeQueueSize = 0;
      constructor(init: { output: (c: HarnessEncodedChunk, m?: unknown) => void }) { this.out = init.output; }
      configure(cfg: { width: number; height: number }) { this.w = cfg.width; this.h = cfg.height; }
      encode(f: { bitmap: SoftwareBitmap; timestamp: number; duration: number }) { this.frames.push(f); }
      async flush() {
        const rawPath = path.join(tmpDir, 'v.rgba');
        const h264Path = path.join(tmpDir, 'v.h264');
        const raw = Buffer.alloc(this.w * this.h * 4 * this.frames.length);
        this.frames.forEach((f, idx) => raw.set(f.bitmap.data, idx * this.w * this.h * 4));
        fs.writeFileSync(rawPath, raw);
        execFileSync('ffmpeg', [
          '-y', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${this.w}x${this.h}`, '-r', '24',
          '-i', rawPath, '-c:v', 'libx264', '-profile:v', 'baseline', '-g', '12', '-bf', '0',
          '-pix_fmt', 'yuv420p', '-f', 'h264', h264Path,
        ], { stdio: 'pipe' });
        const { avcC, frames } = splitAnnexBH264(fs.readFileSync(h264Path));
        frames.forEach((nals, idx) => {
          const total = nals.reduce((s, n) => s + 4 + n.length, 0);
          const buf = Buffer.alloc(total);
          let off = 0;
          for (const n of nals) { buf.writeUInt32BE(n.length, off); n.copy(buf, off + 4); off += 4 + n.length; }
          const sf = this.frames[idx] ?? this.frames[this.frames.length - 1];
          this.out(
            new HarnessEncodedChunk({ type: (nals[0][0] & 0x1f) === 5 ? 'key' : 'delta', timestamp: sf.timestamp, duration: sf.duration, data: buf }),
            idx === 0 ? { decoderConfig: { codec: 'avc1.42E01E', description: avcC } } : undefined
          );
        });
      }
      close() {}
    });
    vi.stubGlobal('AudioData', class {
      numberOfFrames: number; numberOfChannels: number; sampleRate: number; timestamp: number; data: Float32Array;
      constructor(init: { numberOfFrames: number; numberOfChannels: number; sampleRate: number; timestamp: number; data: Float32Array }) {
        this.numberOfFrames = init.numberOfFrames;
        this.numberOfChannels = init.numberOfChannels;
        this.sampleRate = init.sampleRate;
        this.timestamp = init.timestamp;
        this.data = new Float32Array(init.data);
      }
      close() {}
    });
    vi.stubGlobal('AudioEncoder', class {
      static async isConfigSupported(cfg: { codec: string }) { return { supported: cfg.codec === 'mp4a.40.2' }; }
      private out: (c: HarnessEncodedChunk, m?: unknown) => void;
      private chunks: Array<{ numberOfFrames: number; numberOfChannels: number; data: Float32Array }> = [];
      constructor(init: { output: (c: HarnessEncodedChunk, m?: unknown) => void }) { this.out = init.output; }
      configure() {}
      encode(ad: { numberOfFrames: number; numberOfChannels: number; data: Float32Array }) { this.chunks.push(ad); }
      async flush() {
        const total = this.chunks.reduce((s, c) => s + c.numberOfFrames, 0);
        const pcm = Buffer.alloc(total * 8);
        let pos = 0;
        for (const c of this.chunks) {
          for (let i = 0; i < c.numberOfFrames; i++) {
            const l = c.data[i];
            const r = c.numberOfChannels > 1 ? c.data[c.numberOfFrames + i] : l;
            pcm.writeFloatLE(l, pos * 8);
            pcm.writeFloatLE(r, pos * 8 + 4);
            pos++;
          }
        }
        const pcmPath = path.join(tmpDir, 'a.f32');
        const aacPath = path.join(tmpDir, 'a.aac');
        fs.writeFileSync(pcmPath, pcm);
        execFileSync('ffmpeg', [
          '-y', '-f', 'f32le', '-ar', String(NARRATION_SAMPLE_RATE), '-ac', '2', '-i', pcmPath,
          '-c:a', 'aac', '-b:a', '192k', '-f', 'adts', aacPath,
        ], { stdio: 'pipe' });
        splitAdtsAac(fs.readFileSync(aacPath)).forEach((pkt, idx) => {
          this.out(
            new HarnessEncodedChunk({
              type: 'key',
              timestamp: Math.round((idx * 1024 * 1_000_000) / NARRATION_SAMPLE_RATE),
              duration: Math.round((1024 * 1_000_000) / NARRATION_SAMPLE_RATE),
              data: pkt,
            }),
            idx === 0 ? { decoderConfig: { codec: 'mp4a.40.2', description: new Uint8Array([0x11, 0x90]), numberOfChannels: 2, sampleRate: NARRATION_SAMPLE_RATE } } : undefined
          );
        });
      }
      close() {}
    });

    cleanupHarness = () => {
      URL.createObjectURL = origCreateObjectUrl;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    };

    const result = await VideoExporter.exportProjectVideo(strippedForExport, () => {}, { container: 'mp4' });
    expect(result.extension).toBe('mp4');
    expect(result.usedWebCodecs).toBe(true);
    expect(result.usedEdlRenderer).toBe(true);
    expect(result.totalFrames).toBe(48);

    // Verificar texto V2 + subtítulo realmente dibujados en el renderizador de exportación
    const allTexts = canvases.flatMap((c) => c._textCalls);
    expect(allTexts.some((t) => t.includes('TITULO EDITADO'))).toBe(true);
    expect(allTexts.some((t) => t.includes('Subtítulo editado'))).toBe(true);

    // Verificar con ffprobe y ffmpeg que el MP4 real refleja reordenación + filtro noir + audio
    const mp4Path = path.join(tmpDir, 'edited_export.mp4');
    fs.writeFileSync(mp4Path, Buffer.from(await result.blob.arrayBuffer()));
    const probe = JSON.parse(
      execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', mp4Path]).toString()
    );
    const vStream = probe.streams.find((s: { codec_type: string }) => s.codec_type === 'video');
    const aStream = probe.streams.find((s: { codec_type: string }) => s.codec_type === 'audio');
    expect(vStream.codec_name).toBe('h264');
    expect(Number(vStream.nb_frames)).toBe(48);
    expect(Number(vStream.duration)).toBeCloseTo(framesToSeconds(48, tb), 2);
    expect(aStream.codec_name).toBe('aac');

    const decodedRaw = path.join(tmpDir, 'decoded.rgba');
    execFileSync('ffmpeg', ['-y', '-i', mp4Path, '-f', 'rawvideo', '-pix_fmt', 'rgba', decodedRaw], { stdio: 'pipe' });
    const rgba = fs.readFileSync(decodedRaw);
    const frameBytes = 320 * 180 * 4;

    // Frame 6 (escena 1 reordenada, azul con filtro noir): R ≈ G ≈ B (escala de grises, no azul vivo)
    const samplePixel = (frameIdx: number, x: number, y: number) => {
      const off = frameIdx * frameBytes + (y * 320 + x) * 4;
      return [rgba[off], rgba[off + 1], rgba[off + 2]];
    };
    const [r1, g1, b1] = samplePixel(6, 20, 20);
    expect(Math.abs(r1 - b1)).toBeLessThan(12);
    expect(Math.abs(g1 - b1)).toBeLessThan(12);

    // Frame 34 (escena 2 reordenada, rojo sin filtro noir): R claramente dominante sobre B y G
    const [r2, g2, b2] = samplePixel(34, 20, 20);
    expect(r2).toBeGreaterThan(b2 + 45);
    expect(r2).toBeGreaterThan(g2 + 45);
  });
});
