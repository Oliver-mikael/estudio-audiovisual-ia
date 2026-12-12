import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { EDLDocument } from '../types/edl';
import type { MediaAsset } from '../types';
import {
  buildEdlAudioPreviewProject,
  computeEdlClipSourceFrame,
  edlDurationSeconds,
  evaluateEdlFrameAt,
  inspectEdlPreviewLimitations,
  resolveEdlMediaAssets,
  secondsToEdlFrame,
} from '../engine/edl/edlPreview';
import {
  DecodedAudioLike,
  prepareProjectAudioStems,
} from '../engine/audioTrack';
import { projectToEdl } from '../engine/edl/projectAdapter';
import { createEmptyProject } from '../data/newProject';

const mockGetMediaAssetBlob = vi.fn();

vi.mock('../services/storage/db', () => ({
  getMediaAssetBlob: (id: string) => mockGetMediaAssetBlob(id),
}));

function makeBaseEdl(overrides?: Partial<EDLDocument['sequence']>): EDLDocument {
  const defaultSequence: EDLDocument['sequence'] = {
    id: 'seq-test',
    name: 'Secuencia de prueba',
    fps: 30,
    fpsRational: { num: 30, den: 1 },
    timebase: { num: 1, den: 30 },
    canvas: { width: 1280, height: 720, aspectRatio: '16:9' },
    durationFrames: 180, // 6 segundos a 30fps
    videoTracks: [
      {
        id: 'track-v1',
        name: 'V1',
        role: 'primary',
        order: 0,
        isVisible: true,
        isLocked: false,
        clips: [
          {
            id: 'clip-1',
            trackId: 'track-v1',
            kind: 'video',
            name: 'Plano 1',
            sceneId: 'sc-1',
            mediaRefId: 'ref-v1',
            startFrame: 0,
            durationFrames: 90,
            sourceInFrame: 30, // recorte desde frame 30 (1.0s)
            sourceOutFrame: 120, // hasta frame 120 (4.0s)
            playbackRate: 1.5, // 1.5x velocidad
            loopSource: false,
            cameraMotion: 'Zoom In',
            provenance: {
              actorType: 'auto-director',
              actorId: 'autodirector-v1',
              createdAtIso: '2026-01-01T00:00:00.000Z',
            },
            rationale: {
              summary: 'Plano de apertura',
              ruleOrCriterion: 'beat-match',
            },
          },
          {
            id: 'clip-2',
            trackId: 'track-v1',
            kind: 'image',
            name: 'Plano 2',
            sceneId: 'sc-2',
            mediaRefId: 'ref-img2',
            startFrame: 90,
            durationFrames: 90,
            sourceInFrame: 0,
            sourceOutFrame: 90,
            playbackRate: 1,
            loopSource: false,
            transform: { x: 15, y: -10, scale: 1.2, rotation: 5, opacity: 0.9 },
            colorGrade: {
              brightness: 10,
              contrast: 5,
              saturation: 0,
              temperature: 25,
              vignette: 0.4,
            },
            provenance: {
              actorType: 'auto-director',
              actorId: 'autodirector-v1',
              createdAtIso: '2026-01-01T00:00:00.000Z',
            },
            rationale: {
              summary: 'Plano de desarrollo',
              ruleOrCriterion: 'beat-match',
            },
          },
        ],
        transitions: [
          {
            id: 'tr-1-2',
            type: 'fade',
            durationFrames: 30,
            easing: 'ease-in-out',
            fromClipId: 'clip-1',
            toClipId: 'clip-2',
            provenance: {
              actorType: 'auto-director',
              actorId: 'autodirector-v1',
              createdAtIso: '2026-01-01T00:00:00.000Z',
            },
          },
        ],
      },
      {
        id: 'track-v2',
        name: 'V2 B-roll',
        role: 'broll',
        order: 1,
        isVisible: true,
        isLocked: false,
        clips: [
          {
            id: 'clip-broll',
            trackId: 'track-v2',
            kind: 'image',
            name: 'Overlay detalle',
            mediaRefId: 'ref-broll',
            startFrame: 30,
            durationFrames: 45,
            sourceInFrame: 0,
            sourceOutFrame: 45,
            playbackRate: 1,
            loopSource: false,
            transform: { x: 40, y: 20, scale: 0.5, rotation: 0, opacity: 0.85 },
            provenance: {
              actorType: 'auto-director',
              actorId: 'autodirector-v1',
              createdAtIso: '2026-01-01T00:00:00.000Z',
            },
            rationale: {
              summary: 'B-roll complementario',
              ruleOrCriterion: 'broll-overlay',
            },
          },
        ],
        transitions: [],
      },
    ],
    audioTracks: [],
    subtitles: [
      {
        id: 'sub-1',
        sceneId: 'sc-1',
        text: 'Primer subtítulo de prueba',
        startFrame: 15,
        durationFrames: 60,
        animation: 'Fade',
        source: 'script-sync',
        provenance: {
          actorType: 'auto-director',
          actorId: 'autodirector-v1',
          createdAtIso: '2026-01-01T00:00:00.000Z',
        },
      },
    ],
    audioMix: {
      masterVolume: 1,
      duckingEnabled: true,
      duckLevel: 0.25,
      muteOriginalVideoAudio: false,
      embeddedVideoTrack: { volume: 1, isMuted: false, isSolo: false },
    },
    ...overrides,
  };

  return {
    schemaVersion: '1.0',
    edlId: 'edl-test-preview',
    projectId: 'proj-test',
    revision: 1,
    deterministicHash: 'hash-test-1234',
    metadata: {
      title: 'Proyecto Preview Test',
      description: 'Secuencia de prueba Fase C',
      createdAtIso: '2026-01-01T00:00:00.000Z',
      updatedAtIso: '2026-01-01T00:00:00.000Z',
    },
    sequence: defaultSequence,
    defaultRenderProfile: {
      id: 'render-test-1080p',
      name: 'Preview HD',
      container: 'mp4',
      width: defaultSequence.canvas.width,
      height: defaultSequence.canvas.height,
      fps: defaultSequence.fps,
      fpsRational: defaultSequence.fpsRational,
      videoCodecPriority: ['avc1.42E01E', 'vp8'],
      audioCodecPriority: ['mp4a.40.2', 'opus'],
      videoBitrateBps: 4_000_000,
      audioBitrateBps: 192_000,
      keyframeIntervalFrames: 60,
      rendererBackend: 'canvas2d',
      ioBackend: 'auto',
      mobileSafeCap: true,
    },
    mediaRegistry: {
      'ref-v1': {
        id: 'ref-v1',
        assetId: 'asset-v1',
        kind: 'video',
        name: 'video_uno.mp4',
        mimeType: 'video/mp4',
        byteLength: 1024,
        durationFrames: 180,
        license: 'Usuario',
        provenanceNote: 'Importado',
      },
      'ref-img2': {
        id: 'ref-img2',
        assetId: 'asset-img2',
        kind: 'image',
        name: 'imagen_dos.png',
        mimeType: 'image/png',
        byteLength: 512,
        license: 'Usuario',
        provenanceNote: 'Importado',
      },
      'ref-broll': {
        id: 'ref-broll',
        assetId: 'asset-broll',
        kind: 'image',
        name: 'detalle_broll.png',
        mimeType: 'image/png',
        byteLength: 512,
        license: 'Usuario',
        provenanceNote: 'Importado',
      },
    },
  };
}

function makeAsset(
  id: string,
  name: string,
  type: MediaAsset['type'],
  opts: Partial<MediaAsset> = {}
): MediaAsset {
  return {
    id,
    name,
    type,
    url: `blob:live/${id}`,
    mimeType:
      type === 'video' ? 'video/mp4' : type === 'audio' ? 'audio/mp3' : 'image/png',
    sizeBytes: 2048,
    license: 'Usuario',
    provenance: 'Local',
    createdAt: 1700000000000,
    ...opts,
  };
}

function makeTone(amplitude: number, freqHz: number, durationSeconds: number): DecodedAudioLike {
  const sampleRate = 48000;
  const length = Math.round(sampleRate * durationSeconds);
  const channel = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    channel[i] = amplitude * Math.sin((2 * Math.PI * freqHz * i) / sampleRate);
  }
  return { sampleRate, numberOfChannels: 1, length, getChannelData: () => channel };
}

describe('Fase C — Preview directo de EDLDocument', () => {
  beforeEach(() => {
    mockGetMediaAssetBlob.mockReset();
    mockGetMediaAssetBlob.mockResolvedValue(null);
  });

  it('reproduce varios clips en secuencia respetando startFrame, durationFrames, overlays V2, transiciones y subtítulos', () => {
    const edl = makeBaseEdl();
    const readyMap = {
      'ref-v1': {
        mediaRefId: 'ref-v1',
        name: 'video_uno.mp4',
        kind: 'video' as const,
        status: 'ready' as const,
        url: 'data:video/mp4;base64,AAA',
        hasBlob: true,
      },
      'ref-img2': {
        mediaRefId: 'ref-img2',
        name: 'imagen_dos.png',
        kind: 'image' as const,
        status: 'ready' as const,
        url: 'data:image/png;base64,BBB',
        hasBlob: true,
      },
      'ref-broll': {
        mediaRefId: 'ref-broll',
        name: 'detalle_broll.png',
        kind: 'image' as const,
        status: 'ready' as const,
        url: 'data:image/png;base64,CCC',
        hasBlob: true,
      },
    };

    // t = 0.0s -> clip-1, sin B-roll todavía, sin subtítulo todavía
    const frame0 = evaluateEdlFrameAt(edl, 0, readyMap);
    expect(frame0.currentFrame).toBe(0);
    expect(frame0.baseLayer?.clip.id).toBe('clip-1');
    expect(frame0.baseLayer?.mediaStatus).toBe('ready');
    expect(frame0.overlayLayers).toHaveLength(0);
    expect(frame0.activeSubtitles).toHaveLength(0);

    // t = 1.5s (frame 45) -> clip-1 + B-roll en V2 + subtítulo activo
    const frame45 = evaluateEdlFrameAt(edl, 1.5, readyMap);
    expect(frame45.currentFrame).toBe(45);
    expect(frame45.baseLayer?.clip.id).toBe('clip-1');
    expect(frame45.overlayLayers).toHaveLength(1);
    expect(frame45.overlayLayers[0].clip.id).toBe('clip-broll');
    expect(frame45.overlayLayers[0].transform.scale).toBe(0.5);
    expect(frame45.activeSubtitles).toHaveLength(1);
    expect(frame45.activeSubtitles[0].text).toBe('Primer subtítulo de prueba');

    // t = 3.5s (frame 105) -> clip-2 + transición activa fade (15 de 30 frames => 0.5)
    const frame105 = evaluateEdlFrameAt(edl, 3.5, readyMap);
    expect(frame105.currentFrame).toBe(105);
    expect(frame105.baseLayer?.clip.id).toBe('clip-2');
    expect(frame105.baseLayer?.activeTransition).toBeDefined();
    expect(frame105.baseLayer?.activeTransition?.type).toBe('fade');
    expect(frame105.baseLayer?.activeTransition?.fromClip.id).toBe('clip-1');
    expect(frame105.baseLayer?.activeTransition?.progress).toBeCloseTo(0.5, 4);
    expect(frame105.baseLayer?.transform.rotation).toBe(5);
    expect(frame105.baseLayer?.transform.opacity).toBe(0.9);
  });

  it('respeta exactamente sourceInFrame, sourceOutFrame, playbackRate y loopSource', () => {
    const edl = makeBaseEdl();
    const clip1 = edl.sequence.videoTracks[0].clips[0];

    // sourceInFrame=30, sourceOutFrame=120, playbackRate=1.5, loopSource=false
    expect(computeEdlClipSourceFrame(clip1, 0)).toBe(30);
    expect(computeEdlClipSourceFrame(clip1, 20)).toBe(60); // 30 + 20 * 1.5 = 60
    expect(computeEdlClipSourceFrame(clip1, 80)).toBe(119); // saturado en sourceOutFrame - 1

    const loopingClip = { ...clip1, loopSource: true, playbackRate: 1, sourceInFrame: 10, sourceOutFrame: 20 };
    expect(computeEdlClipSourceFrame(loopingClip, 0)).toBe(10);
    expect(computeEdlClipSourceFrame(loopingClip, 9)).toBe(19);
    expect(computeEdlClipSourceFrame(loopingClip, 10)).toBe(10); // vuelve al inicio del rango
  });

  it('preserva FPS racionales exactos (23.976, 29.97, 59.94) sin deriva', () => {
    const ntsc2997 = makeBaseEdl({
      fps: 29.97,
      fpsRational: { num: 30000, den: 1001 },
      timebase: { num: 1001, den: 30000 },
      durationFrames: 300,
    });

    // 300 frames a 30000/1001 fps = 10.01s exactos
    expect(edlDurationSeconds(ntsc2997)).toBeCloseTo(10.01, 6);
    expect(secondsToEdlFrame(ntsc2997, 10.01 * 0.5)).toBe(150);

    const film23976 = makeBaseEdl({
      fps: 23.976,
      fpsRational: { num: 24000, den: 1001 },
      timebase: { num: 1001, den: 24000 },
      durationFrames: 240,
    });
    expect(edlDurationSeconds(film23976)).toBeCloseTo(10.01, 6);
    expect(secondsToEdlFrame(film23976, 5.005)).toBe(120);
  });

  it('recupera blobs reales desde IndexedDB tras recargar y detecta recursos faltantes sin inventar sustitutos', async () => {
    const edl = makeBaseEdl();

    // Tras recargar el navegador, project.mediaAssets conserva metadatos pero la blob URL antigua ya no tiene fileBlob
    const staleAssets: MediaAsset[] = [
      makeAsset('asset-v1', 'video_uno.mp4', 'video', {
        url: 'blob:dead-session-url-1',
        fileBlob: undefined,
      }),
      makeAsset('asset-img2', 'imagen_dos.png', 'image', {
        url: 'blob:dead-session-url-2',
        fileBlob: undefined,
      }),
      // asset-broll falta por completo tanto en memoria como en IndexedDB
    ];

    const restoredBlobVideo = new Blob(['video-bytes'], { type: 'video/mp4' });
    const restoredBlobImage = new Blob(['image-bytes'], { type: 'image/png' });

    const originalCreateObjectURL = URL.createObjectURL;
    let urlCounter = 0;
    URL.createObjectURL = vi.fn(() => `blob:restored/${++urlCounter}`);

    mockGetMediaAssetBlob.mockImplementation(async (id: string) => {
      if (id === 'asset-v1') {
        return makeAsset('asset-v1', 'video_uno.mp4', 'video', { fileBlob: restoredBlobVideo });
      }
      if (id === 'asset-img2') {
        return makeAsset('asset-img2', 'imagen_dos.png', 'image', { fileBlob: restoredBlobImage });
      }
      return null;
    });

    try {
      const resolution = await resolveEdlMediaAssets(edl, staleAssets);

      expect(resolution.resolvedMedia['ref-v1'].status).toBe('ready');
      expect(resolution.resolvedMedia['ref-v1'].hasBlob).toBe(true);
      expect(resolution.resolvedMedia['ref-v1'].url).toMatch(/^blob:restored\//);

      expect(resolution.resolvedMedia['ref-img2'].status).toBe('ready');
      expect(resolution.resolvedMedia['ref-img2'].hasBlob).toBe(true);

      // El recurso faltante NO recibe URL ficticia ni placeholder falso
      expect(resolution.resolvedMedia['ref-broll'].status).toBe('missing');
      expect(resolution.resolvedMedia['ref-broll'].url).toBeUndefined();
      expect(resolution.missingRefs.map((r) => r.mediaRefId)).toEqual(['ref-broll']);

      // Al evaluar un frame donde entra el overlay faltante, su estado es explícitamente 'missing'
      const evaluated = evaluateEdlFrameAt(edl, 1.5, resolution.resolvedMedia);
      expect(evaluated.overlayLayers[0].mediaStatus).toBe('missing');
      expect(evaluated.overlayLayers[0].mediaEntry?.url).toBeUndefined();
    } finally {
      URL.createObjectURL = originalCreateObjectURL;
    }
  });

  it('proyecta audio y mezcla al motor P0 sin modificar el audio P0 ni el Project original', async () => {
    const project = createEmptyProject('Audio EDL Preview Test');
    const narration = makeAsset('aud-narr', 'locucion.mp3', 'audio');
    const music = makeAsset('aud-music', 'musica.mp3', 'audio');

    project.mediaAssets = [narration, music];
    project.narrationAssetId = narration.id;
    project.musicAssetId = music.id;
    project.script.scenes = [
      {
        id: 'sc-1',
        title: 'Escena 1',
        narrationText: 'Hola',
        visualIntent: 'Hola',
        cameraMotion: 'Static',
        transition: 'Cut',
        durationSeconds: 4,
        subtitles: ['Hola'],
      },
    ];

    const projectSnapshot = JSON.stringify(project);
    const edl = projectToEdl(project);
    const audioBridgeProject = buildEdlAudioPreviewProject(edl, project.mediaAssets);

    const signals: Record<string, DecodedAudioLike> = {
      [narration.id]: makeTone(0.4, 300, 4),
      [music.id]: makeTone(0.5, 220, 4),
    };
    const decodeAsset = async (asset: MediaAsset) => signals[asset.id] ?? null;

    const origStems = await prepareProjectAudioStems(project, 4, { decodeAsset });
    const edlStems = await prepareProjectAudioStems(audioBridgeProject, 4, { decodeAsset });

    expect(edlStems.hasAnyAudio).toBe(true);
    expect(edlStems.frames).toBe(origStems.frames);
    expect(edlStems.mixerState.duckingEnabled).toBe(origStems.mixerState.duckingEnabled);
    expect(edlStems.musicAsset?.id).toBe(music.id);
    // Project original intacto
    expect(JSON.stringify(project)).toBe(projectSnapshot);
  });

  it('documenta honestamente limitaciones de Canvas 2D y VideoExporter sin ocultarlas', () => {
    const edl = makeBaseEdl();
    const limitations = inspectEdlPreviewLimitations(edl);

    expect(limitations.some((msg) => msg.toLowerCase().includes('temperatura'))).toBe(true);
    expect(limitations.some((msg) => msg.toLowerCase().includes('vignette'))).toBe(true);
    expect(limitations.some((msg) => msg.toLowerCase().includes('fase d'))).toBe(true);
  });
});
