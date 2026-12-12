import 'fake-indexeddb/auto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MOBILE_LIMIT,
  effectiveSettings,
  isLimitedForMobile,
  isMobileLike,
} from '../engine/capabilities';
import {
  ExportCancelledError,
  VideoExporter,
  buildExportFileName,
  describeExportFormat,
} from '../engine/exporter';
import { NARRATION_SAMPLE_RATE, DecodedAudioLike } from '../engine/audioTrack';
import { buildEffectiveExportEdl, shouldUseEdlRenderPipeline } from '../engine/edl/edlExportBridge';
import { edlToProject } from '../engine/edl/edlToProject';
import { resolveEdlMediaAssets } from '../engine/edl/edlPreview';
import {
  TimelineEngine,
  rehydrateProjectSnapshotBlobs,
  sanitizeProjectForHistoryStorage,
} from '../services/timeline/timelineEngine';
import { createHistory, pushHistory, redo, undo } from '../services/history/history';
import {
  getHistoryFromStorage,
  getProjectFromStorage,
  saveHistoryToStorage,
  saveMediaAssetBlob,
  saveProjectToStorage,
} from '../services/storage/db';
import {
  approveEdlProposal,
  createGuidedProject,
  generateGuidedAutoDirectorProposal,
} from '../services/guided/guidedProduction';
import { MetadataExtractor } from '../services/media/metadataExtractor';
import { audioMixer } from '../services/audio/AudioMixer';
import type { MediaAsset, Project } from '../types';

const ANDROID_WEBVIEW_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP2A.240605.024; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/126.0.6478.122 Mobile Safari/537.36';

function stubAndroidNavigator() {
  vi.stubGlobal('navigator', {
    userAgent: ANDROID_WEBVIEW_UA,
    maxTouchPoints: 5,
    storage: {
      persisted: async () => true,
      persist: async () => true,
      estimate: async () => ({ usage: 12 * 1024 * 1024, quota: 256 * 1024 * 1024 }),
    },
  });
}

function makeTestAsset(
  id: string,
  name: string,
  type: MediaAsset['type'],
  label: string,
  extra: Partial<MediaAsset> = {}
): MediaAsset {
  const payload = `${label}:${id}`.padEnd(256, '_');
  const mime =
    type === 'image' ? 'image/png' : type === 'video' ? 'video/mp4' : 'audio/wav';
  const file = new File([new TextEncoder().encode(payload)], name, { type: mime });
  return {
    id,
    name,
    type,
    url: `blob:https://localhost/${id}`,
    fileBlob: file,
    mimeType: mime,
    sizeBytes: file.size,
    license: 'Propiedad del usuario',
    provenance: 'Dispositivo Android',
    createdAt: 1700000000000,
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

interface SoftwareBitmap {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

function createSolidBitmap(width: number, height: number, r: number, g: number, b: number): SoftwareBitmap {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const o = i * 4;
    data[o] = r;
    data[o + 1] = g;
    data[o + 2] = b;
    data[o + 3] = 255;
  }
  return { width, height, data };
}

function parseCssColor(css: string): [number, number, number, number] {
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

function createSoftwareCanvas(initialW = 1280, initialH = 720) {
  let w = initialW;
  let h = initialH;
  let pixels = new Uint8ClampedArray(w * h * 4);
  const stack: Array<{ alpha: number; fillStyle: string; filter: string; tx: number; ty: number }> = [];
  let state = { alpha: 1, fillStyle: '#000000', filter: 'none', tx: 0, ty: 0 };
  const textCalls: string[] = [];

  const ctx = {
    get globalAlpha() { return state.alpha; },
    set globalAlpha(v: number) { state.alpha = v; },
    get fillStyle() { return state.fillStyle; },
    set fillStyle(v: unknown) { state.fillStyle = typeof v === 'string' ? v : '#1e1b4b'; },
    get filter() { return state.filter; },
    set filter(v: string) { state.filter = v || 'none'; },
    strokeStyle: '#ffffff',
    lineWidth: 1,
    font: '16px sans-serif',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    save: () => stack.push({ ...state }),
    restore: () => { const prev = stack.pop(); if (prev) state = prev; },
    translate: (x: number, y: number) => { state.tx += x; state.ty += y; },
    rotate: () => {},
    scale: () => {},
    beginPath: () => {},
    moveTo: () => {},
    lineTo: () => {},
    roundRect: () => {},
    fill: () => {},
    stroke: () => {},
    strokeRect: () => {},
    createLinearGradient: () => ({ addColorStop: () => {} }),
    measureText: (t: string) => ({ width: t.length * 10 }),
    fillText: (t: string) => { textCalls.push(t); },
    clearRect: (x: number, y: number, rw: number, rh: number) => {
      const x0 = Math.max(0, Math.floor(x));
      const y0 = Math.max(0, Math.floor(y));
      const x1 = Math.min(w, Math.ceil(x + rw));
      const y1 = Math.min(h, Math.ceil(y + rh));
      for (let py = y0; py < y1; py++) {
        for (let px = x0; px < x1; px++) {
          const o = (py * w + px) * 4;
          pixels[o] = pixels[o + 1] = pixels[o + 2] = pixels[o + 3] = 0;
        }
      }
    },
    fillRect: (x: number, y: number, rw: number, rh: number) => {
      const [r, g, b, a] = parseCssColor(state.fillStyle);
      const effA = (a / 255) * state.alpha;
      const x0 = Math.max(0, Math.floor(x));
      const y0 = Math.max(0, Math.floor(y));
      const x1 = Math.min(w, Math.ceil(x + rw));
      const y1 = Math.min(h, Math.ceil(y + rh));
      for (let py = y0; py < y1; py++) {
        for (let px = x0; px < x1; px++) {
          const o = (py * w + px) * 4;
          pixels[o] = Math.round(r * effA + pixels[o] * (1 - effA));
          pixels[o + 1] = Math.round(g * effA + pixels[o + 1] * (1 - effA));
          pixels[o + 2] = Math.round(b * effA + pixels[o + 2] * (1 - effA));
          pixels[o + 3] = 255;
        }
      }
    },
    drawImage: (
      src: { __softwareBitmap?: SoftwareBitmap; _bitmap?: () => SoftwareBitmap },
      dx: number,
      dy: number,
      dw: number,
      dh: number
    ) => {
      const bmp = src.__softwareBitmap ?? src._bitmap?.();
      if (!bmp) return;
      const gray = state.filter.includes('grayscale(1)');
      const dstX = Math.round(state.tx + dx);
      const dstY = Math.round(state.ty + dy);
      const x0 = Math.max(0, dstX);
      const y0 = Math.max(0, dstY);
      const x1 = Math.min(w, dstX + Math.round(dw));
      const y1 = Math.min(h, dstY + Math.round(dh));
      for (let py = y0; py < y1; py++) {
        const sy = Math.min(bmp.height - 1, Math.floor(((py - dstY) / Math.max(1, dh)) * bmp.height));
        for (let px = x0; px < x1; px++) {
          const sx = Math.min(bmp.width - 1, Math.floor(((px - dstX) / Math.max(1, dw)) * bmp.width));
          const so = (sy * bmp.width + sx) * 4;
          let r = bmp.data[so];
          let g = bmp.data[so + 1];
          let b = bmp.data[so + 2];
          if (gray) {
            const lum = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
            r = g = b = lum;
          }
          const o = (py * w + px) * 4;
          const alpha = state.alpha;
          pixels[o] = Math.round(r * alpha + pixels[o] * (1 - alpha));
          pixels[o + 1] = Math.round(g * alpha + pixels[o + 1] * (1 - alpha));
          pixels[o + 2] = Math.round(b * alpha + pixels[o + 2] * (1 - alpha));
          pixels[o + 3] = 255;
        }
      }
    },
  };

  return {
    get width() { return w; },
    set width(next: number) { w = Math.max(2, next); pixels = new Uint8ClampedArray(w * h * 4); },
    get height() { return h; },
    set height(next: number) { h = Math.max(2, next); pixels = new Uint8ClampedArray(w * h * 4); },
    getContext: () => ctx,
    toBlob: (cb: (b: Blob | null) => void, type = 'image/jpeg') => cb(new Blob([new Uint8Array([1, 2, 3])], { type })),
    _bitmap: (): SoftwareBitmap => ({ width: w, height: h, data: new Uint8ClampedArray(pixels) }),
    _textCalls: textCalls,
  };
}

class HarnessEncodedChunk {
  type: 'key' | 'delta';
  timestamp: number;
  duration: number;
  data: Uint8Array;
  constructor(init: { type: 'key' | 'delta'; timestamp: number; duration: number; data: Uint8Array }) {
    this.type = init.type;
    this.timestamp = init.timestamp;
    this.duration = init.duration;
    this.data = new Uint8Array(init.data);
  }
  get byteLength() { return this.data.byteLength; }
  copyTo(dest: ArrayBuffer | ArrayBufferView) {
    const view = dest instanceof ArrayBuffer ? new Uint8Array(dest) : new Uint8Array(dest.buffer, dest.byteOffset, dest.byteLength);
    view.set(this.data);
  }
}

function splitAnnexBH264(annexB: Buffer) {
  const nalUnits: Buffer[] = [];
  let start = -1;
  for (let i = 0; i < annexB.length - 3; i++) {
    const is4 = annexB[i] === 0 && annexB[i + 1] === 0 && annexB[i + 2] === 0 && annexB[i + 3] === 1;
    const is3 = !is4 && annexB[i] === 0 && annexB[i + 1] === 0 && annexB[i + 2] === 1;
    if (is4 || is3) {
      if (start !== -1) nalUnits.push(annexB.subarray(start, i));
      start = i + (is4 ? 4 : 3);
      i += is4 ? 3 : 2;
    }
  }
  if (start !== -1 && start < annexB.length) nalUnits.push(annexB.subarray(start));

  let sps: Buffer | null = null;
  let pps: Buffer | null = null;
  const frames: Buffer[][] = [];
  let current: Buffer[] = [];
  for (const nal of nalUnits) {
    const nalType = nal[0] & 0x1f;
    if (nalType === 7) sps = nal;
    else if (nalType === 8) pps = nal;
    else if (nalType === 5 || nalType === 1) {
      if (current.length > 0) frames.push(current);
      current = [nal];
    }
  }
  if (current.length > 0) frames.push(current);
  if (!sps || !pps) throw new Error('Missing SPS/PPS');
  const avcC = Buffer.concat([
    Buffer.from([1, sps[1], sps[2], sps[3], 0xff, 0xe1]),
    Buffer.from([(sps.length >> 8) & 0xff, sps.length & 0xff]),
    sps,
    Buffer.from([1, (pps.length >> 8) & 0xff, pps.length & 0xff]),
    pps,
  ]);
  return { avcC, frames };
}

function splitAdtsAac(adts: Buffer): Buffer[] {
  const out: Buffer[] = [];
  let off = 0;
  while (off + 7 <= adts.length) {
    const frameLen = ((adts[off + 3] & 0x03) << 11) | (adts[off + 4] << 3) | ((adts[off + 5] & 0xe0) >> 5);
    if (frameLen < 7 || off + frameLen > adts.length) break;
    const hdr = (adts[off + 1] & 0x01) === 0 ? 9 : 7;
    out.push(adts.subarray(off + hdr, off + frameLen));
    off += frameLen;
  }
  return out;
}

describe('Validación integral Android + Capacitor WebView (simulada)', () => {
  let cleanupFns: Array<() => void> = [];

  afterEach(() => {
    vi.unstubAllGlobals();
    cleanupFns.forEach((fn) => fn());
    cleanupFns = [];
  });

  it('aplica límites móviles en Android WebView preservando orientación 16:9 y 9:16 y evalúa soporte MP4/WebM', async () => {
    stubAndroidNavigator();
    expect(isMobileLike()).toBe(true);

    const landscape1080: Project = {
      ...createGuidedProject({
        title: 'Android Landscape',
        ideaPrompt: 'Test paisaje Android',
        targetDurationSeconds: 10,
        fps: 60,
        aspectRatio: '16:9',
      }),
      settings: { fps: 60, resolution: { width: 1920, height: 1080 }, aspectRatio: '16:9' },
    };
    const effLand = effectiveSettings(landscape1080);
    expect(effLand.resolution).toEqual({ width: MOBILE_LIMIT.width, height: MOBILE_LIMIT.height });
    expect(effLand.fps).toBe(30);
    expect(isLimitedForMobile(landscape1080.settings)).toBe(true);

    const portrait1080: Project = {
      ...landscape1080,
      settings: { fps: 60, resolution: { width: 1080, height: 1920 }, aspectRatio: '9:16' },
    };
    const effPort = effectiveSettings(portrait1080);
    expect(effPort.resolution).toEqual({ width: 720, height: 1280 });
    expect(effPort.fps).toBe(30);
    expect(isLimitedForMobile(portrait1080.settings)).toBe(true);

    // En WebView sin WebCodecs: MP4 informa honestamente que requiere H.264 WebCodecs y ofrece WebM MediaRecorder
    const mp4Info = await describeExportFormat(landscape1080, true, 'mp4');
    expect(mp4Info.supported).toBe(false);
    expect(mp4Info.mobileLimited).toBe(true);
    expect(mp4Info.width).toBe(1280);
    expect(mp4Info.height).toBe(720);
    expect(mp4Info.message).toMatch(/H\.264/);

    const webmInfo = await describeExportFormat(landscape1080, true, 'webm');
    expect(webmInfo.supported).toBe(true);
    expect(webmInfo.usedWebCodecs).toBe(false);
    expect(webmInfo.mode).toMatch(/MediaRecorder/);
  });

  it('ejecuta el flujo completo de 12 pasos bajo Android WebView con medios mixtos, estrés, recarga, Undo/Redo y exportación MP4 verificada con ffmpeg', async () => {
    stubAndroidNavigator();

    // 1. Crear proyecto desde Producción Guiada
    let project = createGuidedProject({
      title: 'Documental Android 12 Pasos',
      ideaPrompt: 'Movilidad urbana sostenible',
      targetDurationSeconds: 6,
      aspectRatio: '16:9',
      fps: 24,
    });

    // 2. Importar medios mixtos (1080p landscape + 720x1280 portrait video + audio A1/A2/A3 + asset grande simulado)
    const img1080 = makeTestAsset('and-img-1', 'plaza_1080.png', 'image', 'AND_IMG_1', {
      width: 1920,
      height: 1080,
      aspectRatio: '16:9',
    });
    const imgPortrait = makeTestAsset('and-img-2', 'vertical_720x1280.png', 'image', 'AND_IMG_2', {
      width: 720,
      height: 1280,
      aspectRatio: '9:16',
    });
    const imgSmall = makeTestAsset('and-img-3', 'broll_360.png', 'image', 'AND_IMG_3', {
      width: 640,
      height: 360,
      aspectRatio: '16:9',
    });
    const vidClip = makeTestAsset('and-vid-1', 'calle_video.mp4', 'video', 'AND_VID_1', {
      width: 1280,
      height: 720,
      durationSeconds: 3,
    });
    // Archivo grande (6 MB) para estrés de almacenamiento local en IndexedDB
    const largeBlob = new File([new Uint8Array(6 * 1024 * 1024)], 'archivo_pesado.mp4', {
      type: 'video/mp4',
    });
    const largeAsset: MediaAsset = {
      ...makeTestAsset('and-large-1', 'archivo_pesado.mp4', 'video', 'LARGE'),
      fileBlob: largeBlob,
      sizeBytes: largeBlob.size,
      width: 1280,
      height: 720,
      durationSeconds: 4,
    };
    const narrAsset = makeTestAsset('and-aud-1', 'locucion_android.wav', 'audio', 'AND_NARR', {
      durationSeconds: 3,
    });
    const musicAsset = makeTestAsset('and-aud-2', 'musica_android.wav', 'audio', 'AND_MUSIC', {
      durationSeconds: 4,
    });
    const sfxAsset = makeTestAsset('and-aud-3', 'whoosh.wav', 'audio', 'AND_SFX', {
      durationSeconds: 1,
    });

    const allAssets = [img1080, imgPortrait, imgSmall, vidClip, largeAsset, narrAsset, musicAsset, sfxAsset];
    for (const a of allAssets) {
      await saveMediaAssetBlob(a);
    }

    project = {
      ...project,
      mediaAssets: allAssets,
      narrationAssetId: narrAsset.id,
      musicAssetId: musicAsset.id,
      script: {
        ...project.script,
        scenes: [
          {
            id: 'sc-1',
            title: 'Apertura Urbana',
            narrationText: 'La ciudad cambia rápido.',
            visualIntent: 'Plano amplio',
            cameraMotion: 'Static',
            transition: 'Cut',
            durationSeconds: 1,
            imageAssetId: img1080.id,
            imageUrl: img1080.url,
            sfxAssetId: sfxAsset.id,
          },
          {
            id: 'sc-2',
            title: 'Retrato Ciudadano',
            narrationText: 'Bicicletas y transporte limpio.',
            visualIntent: 'Vertical adaptado',
            cameraMotion: 'Static',
            transition: 'Fade',
            transitionDurationSeconds: 0.25,
            durationSeconds: 1,
            imageAssetId: imgPortrait.id,
            imageUrl: imgPortrait.url,
          },
          {
            id: 'sc-3',
            title: 'Cierre Nocturno',
            narrationText: 'El futuro es silencioso.',
            visualIntent: 'Plano detalle',
            cameraMotion: 'Static',
            transition: 'Cut',
            durationSeconds: 1,
            imageAssetId: imgSmall.id,
            imageUrl: imgSmall.url,
          },
        ],
      },
    };

    // 3. Generar y aprobar propuesta EDL determinista
    const proposalRes = generateGuidedAutoDirectorProposal(project);
    expect(proposalRes.proposal.valid).toBe(true);
    const approved = approveEdlProposal(project, proposalRes.proposal.proposedEdl);
    expect(approved.valid).toBe(true);
    const converted = edlToProject(proposalRes.proposal.proposedEdl, approved.project);
    expect(converted.success).toBe(true);
    project = converted.project;
    expect(shouldUseEdlRenderPipeline(project)).toBe(true);

    // 4-8. Entrar en Modo Editor con historial real: reordenar, recortar, V2 texto, subtítulo, audio P0, contain + filtro noir
    let historyState = createHistory(project);
    const trackV1 = project.timeline!.tracks.find((t) => t.id === 'track-v1')!;
    expect(trackV1.clips.length).toBe(3);

    // Reordenar escena 2 antes de escena 1
    let edited = TimelineEngine.moveClip(project, trackV1.clips[1].id, 'track-v1', 0);
    // Recortar clips a 500 ms cada uno (1.5s totales = 36 frames @ 24fps en 1280x720)
    const v1Ordered = edited.timeline!.tracks.find((t) => t.id === 'track-v1')!.clips;
    for (const c of v1Ordered) {
      edited = TimelineEngine.trimClipOut(edited, 'track-v1', c.id, 500, {
        rippleSequence: true,
      });
    }
    historyState = pushHistory(historyState, edited);

    // Añadir título V2
    edited = TimelineEngine.insertTextOverlayClip(edited, 0, {
      text: 'TITULO ANDROID',
      durationMs: 1200,
    }).project;
    // Añadir subtítulo y silenciar audio original de vídeo + ajustar mezcla P0
    edited = {
      ...edited,
      script: {
        ...edited.script,
        scenes: edited.script.scenes.map((sc, idx) =>
          idx === 0
            ? {
                ...sc,
                muteOriginalAudio: true,
                subtitles: [{ text: 'Subtítulo Android Real', startSeconds: 0, durationSeconds: 1 }],
              }
            : sc
        ),
      },
    };
    audioMixer.syncFromProject(edited);
    audioMixer.setTrackVolume('track-a1', 1.15);
    audioMixer.setTrackVolume('track-a2', 0.4);
    audioMixer.setDuckingEnabled(true);
    audioMixer.setDuckLevel(0.35);
    audioMixer.setVideoAudioMuted(true);
    edited = audioMixer.applyToProject(edited);

    // Aplicar framing contain y filtro noir al primer clip
    const v1After = edited.timeline!.tracks.find((t) => t.id === 'track-v1')!.clips;
    edited = {
      ...edited,
      timeline: {
        ...edited.timeline!,
        tracks: edited.timeline!.tracks.map((tr) =>
          tr.id === 'track-v1'
            ? {
                ...tr,
                clips: v1After.map((c, idx) =>
                  idx === 0
                    ? {
                        ...c,
                        transform: { ...(c.transform ?? { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1 }), framing: 'contain' },
                        colorGrade: { filterPreset: 'noir', brightness: 1, contrast: 1, saturation: 1, tint: '#000000' },
                      }
                    : c
                ),
              }
            : tr
        ),
      },
    };

    const totalFramesFor3Sec = edited.timeline!.tracks.find((t) => t.id === 'track-v1')!.clips.slice(0, 2);
    expect(totalFramesFor3Sec.length).toBeGreaterThan(0);

    historyState = pushHistory(historyState, edited);
    await saveProjectToStorage(edited);
    await saveHistoryToStorage(edited.id, {
      past: historyState.past.map(sanitizeProjectForHistoryStorage),
      present: sanitizeProjectForHistoryStorage(historyState.present),
      future: historyState.future.map(sanitizeProjectForHistoryStorage),
    });

    // 9. Simular cierre/recarga de Android WebView: URLs blob muertas y sin fileBlob en RAM
    const reloaded = await getProjectFromStorage(edited.id);
    expect(reloaded).not.toBeNull();
    const storedHistory = await getHistoryFromStorage(edited.id);
    expect(storedHistory).not.toBeNull();

    const strippedReload: Project = {
      ...reloaded!,
      mediaAssets: reloaded!.mediaAssets.map((a) => ({ ...a, url: 'blob:dead', fileBlob: undefined })),
    };

    // Rehidratar blobs reales desde IndexedDB y verificar Undo/Redo (Paso 10)
    const rehydratedPresent = await rehydrateProjectSnapshotBlobs(storedHistory!.present);
    const rehydratedPast = await Promise.all(
      storedHistory!.past.map((snap) => rehydrateProjectSnapshotBlobs(snap))
    );
    const restoredHistory = {
      past: rehydratedPast,
      present: rehydratedPresent,
      future: [] as Project[],
    };
    const afterUndoState = undo(restoredHistory);
    expect(
      afterUndoState.present.timeline!.tracks
        .find((t) => t.id === 'track-v2')
        ?.clips.some((c) => c.textPayload === 'TITULO ANDROID')
    ).toBe(false);
    const afterRedoState = redo(afterUndoState);
    expect(
      afterRedoState.present.timeline!.tracks
        .find((t) => t.id === 'track-v2')
        ?.clips.some((c) => c.textPayload === 'TITULO ANDROID')
    ).toBe(true);

    // Verificar resolución EDL post-recarga (incluyendo asset de 6MB en IndexedDB)
    const effectiveEdl = buildEffectiveExportEdl(strippedReload);
    const resolvedEdl = await resolveEdlMediaAssets(effectiveEdl, strippedReload.mediaAssets);
    expect(resolvedEdl.missingRefs.length).toBe(0);
    expect(resolvedEdl.resolvedMedia[img1080.id]?.status).toBe('ready');
    expect(resolvedEdl.resolvedMedia[imgPortrait.id]?.status).toBe('ready');

    // 11. Exportar MP4 real con límite móvil Android (forzando settings 1080p/60 -> debe salir <= 720p/30)
    const highResRequested: Project = {
      ...strippedReload,
      settings: {
        ...strippedReload.settings,
        fps: 24,
        fpsRational: { num: 24, den: 1 },
        resolution: { width: 1920, height: 1080 },
      },
    };
    const previewMeta = await describeExportFormat(highResRequested, true, 'mp4');
    // Still false until WebCodecs globals are present; now mount real ffmpeg-backed WebCodecs harness
    expect(previewMeta.width).toBe(1280);
    expect(previewMeta.height).toBe(720);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eai-android-mp4-'));
    const origCreateObjectUrl = URL.createObjectURL;
    const urlToBitmap: Record<string, SoftwareBitmap> = {};
    const canvases: Array<ReturnType<typeof createSoftwareCanvas>> = [];

    URL.createObjectURL = ((blob: Blob) => {
      const url = `blob:android/${Math.random().toString(36).slice(2)}`;
      if (blob.size < 1024) {
        // Assign distinct solid RGB colors so noir grayscale vs color is objectively verifiable
        urlToBitmap[url] =
          Object.keys(urlToBitmap).length === 0
            ? createSolidBitmap(1280, 720, 220, 40, 20)
            : createSolidBitmap(720, 1280, 30, 180, 60);
      }
      return url;
    }) as typeof URL.createObjectURL;

    vi.stubGlobal('document', {
      createElement: (tag: string) => {
        if (tag === 'canvas') {
          const c = createSoftwareCanvas(1280, 720);
          canvases.push(c);
          return c;
        }
        if (tag === 'video') {
          const listeners: Record<string, Array<() => void>> = {};
          const videoEl = {
            src: '',
            muted: true,
            playsInline: true,
            preload: 'auto',
            crossOrigin: 'anonymous',
            readyState: 4,
            videoWidth: 1280,
            videoHeight: 720,
            duration: 3,
            _currentTime: 0,
            __softwareBitmap: createSolidBitmap(1280, 720, 40, 120, 220),
            get currentTime() {
              return videoEl._currentTime;
            },
            set currentTime(val: number) {
              videoEl._currentTime = val;
              queueMicrotask(() => {
                (listeners['seeked'] ?? []).splice(0).forEach((fn) => fn());
              });
            },
            addEventListener: (ev: string, fn: () => void) => {
              listeners[ev] = listeners[ev] ?? [];
              listeners[ev].push(fn);
            },
            removeEventListener: (ev: string, fn: () => void) => {
              listeners[ev] = (listeners[ev] ?? []).filter((f) => f !== fn);
            },
            load: () => {
              queueMicrotask(() => {
                (listeners['loadeddata'] ?? []).splice(0).forEach((fn) => fn());
              });
            },
            pause: () => {},
            removeAttribute: () => {},
          };
          return videoEl;
        }
        return {};
      },
      addEventListener: () => {},
      removeEventListener: () => {},
      hidden: false,
    });

    vi.stubGlobal(
      'Image',
      class {
        naturalWidth = 0;
        naturalHeight = 0;
        width = 0;
        height = 0;
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        __softwareBitmap?: SoftwareBitmap;
        set src(val: string) {
          const bmp = urlToBitmap[val] ?? createSolidBitmap(640, 360, 210, 50, 30);
          this.__softwareBitmap = bmp;
          this.naturalWidth = this.width = bmp.width;
          this.naturalHeight = this.height = bmp.height;
          queueMicrotask(() => this.onload?.());
        }
      }
    );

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
      state = 'running';
      async resume() {}
      createBuffer(channels: number, length: number, sampleRate: number) {
        return new HarnessAudioBuffer({ numberOfChannels: channels, length, sampleRate });
      }
      async decodeAudioData(buf: ArrayBuffer) {
        const tag = new TextDecoder().decode(new Uint8Array(buf).subarray(0, 64));
        const d = tag.includes('AND_NARR')
          ? makeSineDecoded(440, 0.5, 2)
          : tag.includes('AND_MUSIC')
          ? makeSineDecoded(220, 0.3, 2)
          : tag.includes('AND_SFX')
          ? makeSineDecoded(660, 0.4, 1)
          : null;
        if (!d) throw new Error('Audio no decodificable');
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
    vi.stubGlobal(
      'VideoFrame',
      class {
        timestamp: number;
        duration: number;
        bitmap: SoftwareBitmap;
        closed = false;
        constructor(c: ReturnType<typeof createSoftwareCanvas>, init: { timestamp: number; duration: number }) {
          this.timestamp = init.timestamp;
          this.duration = init.duration;
          this.bitmap = c._bitmap();
        }
        close() { this.closed = true; }
      }
    );

    let videoEncoderClosed = false;
    vi.stubGlobal(
      'VideoEncoder',
      class {
        static async isConfigSupported(cfg: { codec: string }) {
          return { supported: cfg.codec === 'avc1.42E01E' };
        }
        private out: (c: HarnessEncodedChunk, m?: unknown) => void;
        private w = 1280;
        private h = 720;
        private frames: Array<{ bitmap: SoftwareBitmap; timestamp: number; duration: number }> = [];
        encodeQueueSize = 0;
        state = 'configured';
        constructor(init: { output: (c: HarnessEncodedChunk, m?: unknown) => void }) {
          this.out = init.output;
        }
        configure(cfg: { width: number; height: number }) {
          this.w = cfg.width;
          this.h = cfg.height;
        }
        encode(f: { bitmap: SoftwareBitmap; timestamp: number; duration: number }) {
          this.frames.push(f);
        }
        async flush() {
          const rawPath = path.join(tmpDir, 'v.rgba');
          const h264Path = path.join(tmpDir, 'v.h264');
          const raw = Buffer.alloc(this.w * this.h * 4 * this.frames.length);
          this.frames.forEach((f, idx) => raw.set(f.bitmap.data, idx * this.w * this.h * 4));
          fs.writeFileSync(rawPath, raw);
          execFileSync(
            'ffmpeg',
            [
              '-y', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${this.w}x${this.h}`, '-r', '24',
              '-i', rawPath, '-c:v', 'libx264', '-profile:v', 'baseline', '-g', '12', '-bf', '0',
              '-pix_fmt', 'yuv420p', '-f', 'h264', h264Path,
            ],
            { stdio: 'pipe' }
          );
          const { avcC, frames } = splitAnnexBH264(fs.readFileSync(h264Path));
          frames.forEach((nals, idx) => {
            const total = nals.reduce((s, n) => s + 4 + n.length, 0);
            const buf = Buffer.alloc(total);
            let off = 0;
            for (const n of nals) {
              buf.writeUInt32BE(n.length, off);
              n.copy(buf, off + 4);
              off += 4 + n.length;
            }
            const sf = this.frames[idx] ?? this.frames[this.frames.length - 1];
            this.out(
              new HarnessEncodedChunk({
                type: (nals[0][0] & 0x1f) === 5 ? 'key' : 'delta',
                timestamp: sf.timestamp,
                duration: sf.duration,
                data: buf,
              }),
              idx === 0 ? { decoderConfig: { codec: 'avc1.42E01E', description: avcC } } : undefined
            );
          });
        }
        close() {
          this.state = 'closed';
          videoEncoderClosed = true;
        }
      }
    );

    vi.stubGlobal(
      'AudioData',
      class {
        numberOfFrames: number;
        numberOfChannels: number;
        sampleRate: number;
        timestamp: number;
        data: Float32Array;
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
          return { supported: cfg.codec === 'mp4a.40.2' };
        }
        private out: (c: HarnessEncodedChunk, m?: unknown) => void;
        private chunks: Array<{ numberOfFrames: number; numberOfChannels: number; data: Float32Array }> = [];
        state = 'configured';
        constructor(init: { output: (c: HarnessEncodedChunk, m?: unknown) => void }) {
          this.out = init.output;
        }
        configure() {}
        encode(ad: { numberOfFrames: number; numberOfChannels: number; data: Float32Array }) {
          this.chunks.push(ad);
        }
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
          execFileSync(
            'ffmpeg',
            ['-y', '-f', 'f32le', '-ar', String(NARRATION_SAMPLE_RATE), '-ac', '2', '-i', pcmPath, '-c:a', 'aac', '-b:a', '192k', '-f', 'adts', aacPath],
            { stdio: 'pipe' }
          );
          splitAdtsAac(fs.readFileSync(aacPath)).forEach((pkt, idx) => {
            this.out(
              new HarnessEncodedChunk({
                type: 'key',
                timestamp: Math.round((idx * 1024 * 1_000_000) / NARRATION_SAMPLE_RATE),
                duration: Math.round((1024 * 1_000_000) / NARRATION_SAMPLE_RATE),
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
        close() {
          this.state = 'closed';
        }
      }
    );

    cleanupFns.push(() => {
      URL.createObjectURL = origCreateObjectUrl;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const exported = await VideoExporter.exportProjectVideo(highResRequested, () => {}, {
      container: 'mp4',
    });

    expect(exported.extension).toBe('mp4');
    expect(exported.usedWebCodecs).toBe(true);
    expect(exported.width).toBe(1280);
    expect(exported.height).toBe(720);
    expect(exported.fps).toBeLessThanOrEqual(30);
    expect(videoEncoderClosed).toBe(true);
    expect(buildExportFileName(highResRequested, exported.extension)).toMatch(/\.mp4$/);

    const allTexts = canvases.flatMap((c) => c._textCalls);
    expect(allTexts.some((t) => t.includes('TITULO ANDROID'))).toBe(true);

    // 12. Verificar con ffprobe y ffmpeg que el MP4 exportado es reproducible (streams reales H.264 + AAC)
    const outMp4Path = path.join(tmpDir, 'android-out.mp4');
    fs.writeFileSync(outMp4Path, Buffer.from(await exported.blob.arrayBuffer()));
    const probeJson = JSON.parse(
      execFileSync(
        'ffprobe',
        ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', outMp4Path],
        { encoding: 'utf8' }
      )
    );
    const streams = probeJson.streams as Array<{ codec_type: string; codec_name: string; width?: number; height?: number }>;
    expect(streams.some((s) => s.codec_type === 'video' && s.codec_name === 'h264' && s.width === 1280 && s.height === 720)).toBe(true);
    expect(streams.some((s) => s.codec_type === 'audio' && s.codec_name === 'aac')).toBe(true);

    // Verificar cancelación limpia con AbortController sin corromper IndexedDB
    const abortCtrl = new AbortController();
    let seenProgress = 0;
    await expect(
      VideoExporter.exportProjectVideo(
        highResRequested,
        (pct) => {
          seenProgress = pct;
          if (pct >= 12) abortCtrl.abort();
        },
        { container: 'mp4', signal: abortCtrl.signal }
      )
    ).rejects.toThrow(ExportCancelledError);
    expect(seenProgress).toBeGreaterThanOrEqual(12);

    const projectAfterAbort = await getProjectFromStorage(edited.id);
    expect(projectAfterAbort?.mediaAssets.length).toBe(allAssets.length);
  }, 25000);

  it('resuelve respaldo MediaRecorder WebM en Android WebView sin WebCodecs y maneja errores de grabador sin colgarse', async () => {
    stubAndroidNavigator();

    const proj = createGuidedProject({
      title: 'WebM Fallback Android',
      ideaPrompt: 'Respaldo MediaRecorder',
      targetDurationSeconds: 5,
      fps: 10,
    });
    proj.settings = { fps: 10, resolution: { width: 640, height: 360 }, aspectRatio: '16:9' };
    proj.script.scenes[0].durationSeconds = 0.3;

    const fakeTrack = { stop: vi.fn(), requestFrame: vi.fn() };
    vi.stubGlobal('document', {
      createElement: (tag: string) => {
        if (tag === 'canvas') {
          const c = createSoftwareCanvas(640, 360);
          return {
            ...c,
            captureStream: () => ({ getVideoTracks: () => [fakeTrack] }),
          };
        }
        return {};
      },
    });
    vi.stubGlobal('MediaStream', class {
      constructor(public tracks: unknown[]) {}
    });

    // Caso A: MediaRecorder WebM funciona y limpia el track de video
    vi.stubGlobal(
      'MediaRecorder',
      class {
        static isTypeSupported(mime: string) {
          return mime === 'video/webm;codecs=vp8';
        }
        state = 'inactive';
        mimeType = 'video/webm;codecs=vp8';
        ondataavailable: ((ev: { data: Blob }) => void) | null = null;
        onstop: (() => void) | null = null;
        onerror: ((ev: unknown) => void) | null = null;
        start() {
          this.state = 'recording';
        }
        stop() {
          if (this.state === 'inactive') return;
          this.state = 'inactive';
          this.ondataavailable?.({ data: new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3])], { type: this.mimeType }) });
          this.onstop?.();
        }
      }
    );

    const webmResult = await VideoExporter.exportProjectVideo(proj, () => {}, { container: 'webm' });
    expect(webmResult.usedWebCodecs).toBe(false);
    expect(webmResult.extension).toBe('webm');
    expect(fakeTrack.requestFrame).toHaveBeenCalled();
    expect(fakeTrack.stop).toHaveBeenCalled();

    // Caso B: MediaRecorder falla mid-render en WebView -> rechaza limpiamente sin colgarse y cierra el track
    const fakeTrackFail = { stop: vi.fn(), requestFrame: vi.fn() };
    vi.stubGlobal('document', {
      createElement: () => ({
        ...createSoftwareCanvas(640, 360),
        captureStream: () => ({ getVideoTracks: () => [fakeTrackFail] }),
      }),
    });
    vi.stubGlobal(
      'MediaRecorder',
      class {
        static isTypeSupported() { return true; }
        state = 'inactive';
        mimeType = 'video/webm';
        ondataavailable: ((ev: { data: Blob }) => void) | null = null;
        onstop: (() => void) | null = null;
        onerror: ((ev: { error?: Error }) => void) | null = null;
        start() {
          this.state = 'recording';
          setTimeout(() => {
            this.state = 'inactive';
            this.onerror?.({ error: new Error('MediaCodec encoder error simulado') });
          }, 20);
        }
        stop() { this.state = 'inactive'; }
      }
    );

    await expect(VideoExporter.exportProjectVideo(proj, () => {}, { container: 'webm' })).rejects.toThrow(
      /MediaCodec encoder error simulado/
    );
    expect(fakeTrackFail.stop).toHaveBeenCalled();
  });

  it('evita bloqueo en MetadataExtractor para vídeos con duración 0 y propaga errores de cuota IndexedDB', async () => {
    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;
    URL.createObjectURL = () => 'blob:mock-video-0s';
    URL.revokeObjectURL = () => {};
    cleanupFns.push(() => {
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
    });

    // Vídeo con duration 0 en WebView (onseeked nunca se dispararía antes)
    vi.stubGlobal('document', {
      createElement: (tag: string) => {
        if (tag === 'video') {
          const el: Record<string, unknown> = {
            duration: 0,
            videoWidth: 1280,
            videoHeight: 720,
            readyState: 2,
            addEventListener: () => {},
            set src(_v: string) {
              queueMicrotask(() => (el.onloadedmetadata as (() => void) | undefined)?.());
            },
          };
          return el;
        }
        return createSoftwareCanvas(320, 180);
      },
    });

    const meta = await MetadataExtractor.extractVideoMetadata(new Blob([new Uint8Array([1, 2, 3])], { type: 'video/mp4' }));
    expect(meta.width).toBe(1280);
    expect(meta.height).toBe(720);
    expect(meta.durationSeconds).toBe(0);

    // Simular IndexedDB QuotaExceededError en transacción
    const fakeQuotaErr = Object.assign(new Error('Quota exceeded'), { name: 'QuotaExceededError' });
    vi.stubGlobal('indexedDB', {
      open: () => {
        const req: Record<string, unknown> = {};
        queueMicrotask(() => {
          req.result = {
            transaction: () => {
              const tx: Record<string, unknown> = {
                error: fakeQuotaErr,
                objectStore: () => ({
                  put: () => {
                    const putReq: Record<string, unknown> = {};
                    queueMicrotask(() => {
                      (tx.onabort as (() => void) | undefined)?.();
                    });
                    return putReq;
                  },
                }),
              };
              return tx;
            },
          };
          (req.onsuccess as (() => void) | undefined)?.();
        });
        return req;
      },
    });

    const sampleProj = createGuidedProject({
      title: 'Quota Test',
      ideaPrompt: 'Cuota',
      targetDurationSeconds: 5,
    });
    await expect(saveProjectToStorage(sampleProj)).rejects.toThrow(/Quota exceeded/);
  });
});
