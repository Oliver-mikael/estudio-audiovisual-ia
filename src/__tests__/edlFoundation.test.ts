import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { createEmptyProject } from '../data/newProject';
import {
  AUDIO_SAMPLE_RATE,
  DecodedAudioLike,
  prepareProjectAudio,
  prepareProjectAudioStems,
} from '../engine/audioTrack';
import {
  edlToAudioProjectBridge,
  projectToEdl,
} from '../engine/edl/projectAdapter';
import {
  SUPPORTED_FPS,
  SUPPORTED_FPS_SPECS,
  SUPPORTED_RATIONAL_FPS,
  addFractions,
  assertValidFps,
  assertValidRationalFps,
  computeDeterministicHash,
  createTimebase,
  deterministicId,
  framesToMs,
  framesToMsFraction,
  framesToSeconds,
  framesToSecondsFraction,
  framesToTimecode,
  isSupportedFps,
  isSupportedTimebase,
  isValidTimebase,
  msToFrames,
  multiplyFractions,
  normalizeFpsToSupported,
  normalizeRationalFps,
  rationalFpsToTimebase,
  resolveSequenceTimebase,
  secondsFractionToFrames,
  secondsToFrames,
  simplifyFraction,
  subtractFractions,
  timebaseMatchesFps,
  timebaseToRationalFps,
} from '../engine/edl/timebase';
import { EDL_OVERLAP_RULES, validateEdlDocument } from '../engine/edl/validator';
import { TimelineEngine, UndoRedoManager } from '../services/timeline/timelineEngine';
import type { MediaAsset, Project } from '../types';
import type { EDLClip, EDLDocument } from '../types/edl';

function makeTone(
  amplitude: number,
  freqHz: number,
  durationSeconds: number,
  sampleRate: number = AUDIO_SAMPLE_RATE
): DecodedAudioLike {
  const length = Math.round(durationSeconds * sampleRate);
  const ch0 = new Float32Array(length);
  const ch1 = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const val = amplitude * Math.sin((2 * Math.PI * freqHz * i) / sampleRate);
    ch0[i] = val;
    ch1[i] = val;
  }
  return {
    numberOfChannels: 2,
    length,
    sampleRate,
    getChannelData: (ch: number) => (ch === 0 ? ch0 : ch1),
  };
}

function makeMediaAsset(
  id: string,
  name: string,
  type: MediaAsset['type'],
  durationSeconds = 4
): MediaAsset {
  return {
    id,
    name,
    type,
    url: `blob:${type}/${id}`,
    mimeType: type === 'audio' ? 'audio/wav' : type === 'video' ? 'video/mp4' : 'image/png',
    sizeBytes: 24576,
    durationSeconds,
    ...(type !== 'audio' ? { width: 1280, height: 720 } : {}),
    license: 'Propio',
    provenance: 'Test Fixture',
    createdAt: 1700000000000,
  };
}

function assertBuffersClose(a: Float32Array, b: Float32Array, tolerance = 1e-6): void {
  expect(a.length).toBe(b.length);
  let maxDiff = 0;
  for (let i = 0; i < a.length; i++) {
    const diff = Math.abs(a[i] - b[i]);
    if (diff > maxDiff) maxDiff = diff;
  }
  expect(maxDiff).toBeLessThanOrEqual(tolerance);
}

describe('EDL v1 Foundation', () => {
  describe('1. Conversión temporal en FPS enteros y racionales EDL v1.1', () => {
    it('soporta exactamente las 8 frecuencias estándar (23.976, 24, 25, 29.97, 30, 50, 59.94 y 60) con timebase racional', () => {
      expect(SUPPORTED_FPS).toEqual([23.976, 24, 25, 29.97, 30, 50, 59.94, 60]);
      for (const spec of SUPPORTED_FPS_SPECS) {
        const tb = createTimebase(spec.displayFps);
        expect(tb).toEqual(spec.timebase);
        expect(createTimebase(spec.rational)).toEqual(spec.timebase);
        expect(timebaseMatchesFps(tb, spec.displayFps)).toBe(true);
        expect(timebaseMatchesFps(tb, spec.rational)).toBe(true);
        expect(framesToTimecode(spec.nominalIntFps + 2, tb)).toBe('00:00:01:02');
      }

      // Frecuencias enteras exactas
      for (const intFps of [24, 25, 30, 50, 60] as const) {
        expect(framesToSeconds(intFps, intFps)).toBe(1);
        expect(framesToMs(intFps, intFps)).toBe(1000);
        expect(secondsToFrames(1, intFps)).toBe(intFps);
        expect(msToFrames(1000, intFps)).toBe(intFps);
      }

      // Frecuencias no soportadas o inválidas deben lanzar RangeError
      expect(() => assertValidFps(15)).toThrow();
      expect(() => assertValidFps(29)).toThrow();
      expect(() => assertValidFps(0)).toThrow();
      expect(() => assertValidFps(-24)).toThrow();
    });

    it('calcula fracciones exactas de segundos y milisegundos sin floats en el modelo', () => {
      const tb24 = createTimebase(24);
      expect(framesToSecondsFraction(12, tb24)).toEqual({ num: 1, den: 2 });
      expect(framesToMsFraction(1, tb24)).toEqual({ num: 125, den: 3 });

      const sum = addFractions({ num: 1, den: 24 }, { num: 2, den: 24 });
      expect(sum).toEqual({ num: 1, den: 8 });
      expect(subtractFractions(sum, { num: 1, den: 24 })).toEqual({ num: 1, den: 12 });
      expect(multiplyFractions({ num: 2, den: 3 }, { num: 3, den: 4 })).toEqual({ num: 1, den: 2 });
      expect(simplifyFraction(60, 180)).toEqual({ num: 1, den: 3 });
    });
  });

  describe('2. Precisión de frames sin deriva acumulada', () => {
    it('suma 1000 incrementos de 1 frame en 24, 25, 30, 50, 60 y NTSC racionales sin deriva ni pérdida fraccional', () => {
      for (const spec of SUPPORTED_FPS_SPECS) {
        const tb = spec.timebase;
        let acc = { num: 0, den: 1 };
        const step = framesToSecondsFraction(1, tb);
        for (let i = 0; i < 1000; i++) {
          acc = addFractions(acc, step);
        }
        const expected = framesToSecondsFraction(1000, tb);
        expect(acc).toEqual(expected);
        expect(framesToTimecode(spec.nominalIntFps * 3661 + 5, tb)).toBe('01:01:01:05');
      }

      for (const fps of [24, 25, 30, 50, 60]) {
        expect(AUDIO_SAMPLE_RATE % fps).toBe(0);
      }

      // Redondeo de ida y vuelta frame -> ms -> frame a 24 fps es idempotente durante 500 frames
      for (let f = 0; f < 500; f++) {
        const ms = framesToMs(f, 24);
        expect(msToFrames(ms, 24)).toBe(f);
      }
    });
  });

  describe('3 y 4. Adaptación Project -> EDL y preservación de IDs y referencias', () => {
    it('adapta un proyecto con timeline completo sin mutar el original y conserva IDs, orden, procedencia y hash', () => {
      const voice1 = makeMediaAsset('asset-v1-voice', 'Voz 1.wav', 'audio', 4);
      const music = makeMediaAsset('asset-bgm', 'Musica Fondo.wav', 'audio', 2);
      const sfx = makeMediaAsset('asset-sfx-boom', 'Impacto.wav', 'audio', 1);
      const videoClipAsset = makeMediaAsset('asset-clip-video', 'Plano Dron.mp4', 'video', 6);
      const overlayImg = makeMediaAsset('asset-overlay-png', 'Grafico.png', 'image', 3);

      const base = createEmptyProject('Documental Cosmos');
      base.id = 'proj-cosmos-01';
      base.createdAt = 1710000000000;
      base.updatedAt = 1710000100000;
      base.settings.fps = 24;
      base.settings.audioMixer = {
        masterVolume: 0.92,
        duckingEnabled: true,
        duckLevel: 0.25,
        muteOriginalVideoAudio: false,
        trackVolumes: { 'track-a1': 1.1, 'track-a2': 0.55, 'track-a3': 0.85, 'track-video': 0.7 },
        trackMutes: { 'track-a3': false },
        trackSolos: {},
      };
      base.musicAssetId = music.id;
      base.mediaAssets = [voice1, music, sfx, videoClipAsset, overlayImg];
      base.script.scenes = [
        {
          id: 'sc-intro',
          title: 'Apertura Cósmica',
          narrationText: 'Hace trece mil millones de años...',
          visualIntent: 'Nebulosa profunda',
          cameraMotion: 'Zoom In',
          transition: 'Fade',
          transitionDurationSeconds: 0.5,
          durationSeconds: 3,
          narrationAssetId: voice1.id,
          sfxAssetId: sfx.id,
          videoAssetId: videoClipAsset.id,
          videoVolume: 0.8,
          subtitles: [
            { text: 'Hace trece mil millones de años', startSeconds: 0, durationSeconds: 1.5, animation: 'Fade' },
            { text: 'comenzó la expansión', startSeconds: 1.5, durationSeconds: 1.5, animation: 'SlideUp' },
          ],
        },
        {
          id: 'sc-cierre',
          title: 'Horizonte',
          narrationText: 'El viaje continúa.',
          visualIntent: 'Galaxia lejana',
          cameraMotion: 'Static',
          transition: 'Fade',
          transitionDurationSeconds: 0.5,
          durationSeconds: 2,
          imageAssetId: overlayImg.id,
          subtitles: ['El viaje continúa.'],
        },
      ];
      base.timeline = {
        activeTrackId: 'track-v1',
        markers: [],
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
                id: 'clip-v1-a',
                name: 'Apertura Cósmica',
                trackId: 'track-v1',
                sceneId: 'sc-intro',
                assetId: videoClipAsset.id,
                type: 'video',
                startMs: 0,
                durationMs: 3000,
                offsetMs: 500,
                volume: 0.8,
                speed: 1,
                fadeInSeconds: 0.25,
                fadeOutSeconds: 0.25,
                jCutMs: 250,
                lCutMs: 500,
              },
              {
                id: 'clip-v1-b',
                name: 'Horizonte',
                trackId: 'track-v1',
                sceneId: 'sc-cierre',
                assetId: overlayImg.id,
                type: 'image',
                startMs: 3000,
                durationMs: 2000,
                offsetMs: 0,
                volume: 1,
                speed: 1,
              },
            ],
          },
          {
            id: 'track-v2',
            name: 'Video 2 (Overlay)',
            type: 'video',
            order: 1,
            isMuted: false,
            isLocked: false,
            isVisible: true,
            clips: [
              {
                id: 'clip-v2-ovr',
                name: 'Gráfico Orbital',
                trackId: 'track-v2',
                assetId: overlayImg.id,
                type: 'image',
                startMs: 1000,
                durationMs: 2000,
                offsetMs: 0,
                opacity: 0.8,
              },
            ],
          },
          {
            id: 'track-a1',
            name: 'Audio 1',
            type: 'audio',
            order: 2,
            isMuted: false,
            isLocked: false,
            isVisible: true,
            clips: [
              {
                id: 'clip-a1-intro',
                name: 'Locución Apertura',
                trackId: 'track-a1',
                sceneId: 'sc-intro',
                assetId: voice1.id,
                type: 'audio',
                startMs: 0,
                durationMs: 3000,
                offsetMs: 0,
                volume: 1.0,
                jCutMs: 0,
                lCutMs: 500,
              },
            ],
          },
        ],
      };

      const snapshotBefore = JSON.stringify(base);
      const edl1 = projectToEdl(base);
      const edl2 = projectToEdl(base);

      // Cero mutación en el Project original y total determinismo
      expect(JSON.stringify(base)).toBe(snapshotBefore);
      expect(edl1.deterministicHash).toBe(edl2.deterministicHash);
      expect(edl1.edlId).toBe(deterministicId('edl', 'proj-cosmos-01'));
      expect(edl1.sequence.fps).toBe(24);
      expect(edl1.sequence.timebase).toEqual({ num: 1, den: 24 });
      expect(edl1.sequence.durationFrames).toBe(120); // 5s * 24fps

      // Referencias de medios sin blobs binarios
      expect(Object.keys(edl1.mediaRegistry)).toHaveLength(5);
      expect(edl1.mediaRegistry[videoClipAsset.id].durationFrames).toBe(144);
      expect('fileBlob' in edl1.mediaRegistry[videoClipAsset.id]).toBe(false);

      // Preservación de IDs, pistas, clips, audio mix y subtítulos
      const v1 = edl1.sequence.videoTracks.find((t) => t.id === 'track-v1')!;
      expect(v1.clips.map((c) => c.id)).toEqual(['clip-v1-a', 'clip-v1-b']);
      expect(v1.clips[0].sourceInFrame).toBe(12); // 500ms @ 24fps
      expect(v1.clips[0].audio?.jCutFrames).toBe(6); // 250ms @ 24fps
      expect(v1.clips[0].audio?.lCutFrames).toBe(12); // 500ms @ 24fps
      expect(v1.clips[0].provenance.actorType).toBe('migrator');
      expect(v1.clips[0].rationale.summary.length).toBeGreaterThan(0);

      const a2 = edl1.sequence.audioTracks.find((t) => t.id === 'track-a2')!;
      expect(a2.clips[0].binding).toBe('global-music');
      expect(a2.clips[0].loopSource).toBe(true);
      expect(a2.volume).toBe(0.55);

      const a3 = edl1.sequence.audioTracks.find((t) => t.id === 'track-a3')!;
      expect(a3.clips[0].binding).toBe('scene-sfx');
      expect(a3.clips[0].mediaRefId).toBe(sfx.id);

      expect(edl1.sequence.subtitles).toHaveLength(3);
      expect(edl1.sequence.subtitles[0].startFrame).toBe(0);
      expect(edl1.sequence.subtitles[0].durationFrames).toBe(36); // 1.5s * 24fps

      const validation = validateEdlDocument(edl1, base.mediaAssets);
      expect(validation.valid).toBe(true);
      expect(validation.errors).toEqual([]);
    });
  });

  describe('5 y 6. Validación técnica y solapamientos legales vs ilegales', () => {
    function buildValidSampleEdl(): { edl: EDLDocument; project: Project } {
      const img1 = makeMediaAsset('img-1', 'Escena1.png', 'image');
      const img2 = makeMediaAsset('img-2', 'Escena2.png', 'image');
      const vox = makeMediaAsset('vox-1', 'Voz.wav', 'audio', 6);
      const bgm = makeMediaAsset('bgm-1', 'Musica.wav', 'audio', 6);
      const proj = createEmptyProject('Validacion EDL');
      proj.id = 'proj-val-1';
      proj.mediaAssets = [img1, img2, vox, bgm];
      proj.musicAssetId = bgm.id;
      proj.script.scenes = [
        {
          id: 'sc-1',
          title: 'S1',
          narrationText: 'Uno',
          visualIntent: 'V1',
          cameraMotion: 'Static',
          transition: 'Cut',
          durationSeconds: 3,
          imageAssetId: img1.id,
          narrationAssetId: vox.id,
        },
        {
          id: 'sc-2',
          title: 'S2',
          narrationText: 'Dos',
          visualIntent: 'V2',
          cameraMotion: 'Static',
          transition: 'Fade',
          transitionDurationSeconds: 0.5,
          durationSeconds: 3,
          imageAssetId: img2.id,
        },
      ];
      return { edl: projectToEdl(proj), project: proj };
    }

    it('acepta un EDL válido generado desde Project con 0 errores', () => {
      const { edl, project } = buildValidSampleEdl();
      const res = validateEdlDocument(edl, project.mediaAssets);
      expect(res.valid).toBe(true);
      expect(res.summary.errorCount).toBe(0);
      expect(EDL_OVERLAP_RULES.intraTrackVideoWithoutTransition).toBe('error');
      expect(EDL_OVERLAP_RULES.intraTrackAudio).toBe('allowed-additive');
    });

    it('detecta referencias faltantes, FPS/timebase inválidos, rangos fuera de límite e IDs duplicados', () => {
      const { edl } = buildValidSampleEdl();
      const broken: EDLDocument = structuredClone(edl);

      broken.sequence.fps = 29; // no soportado en EDL v1.1
      broken.sequence.videoTracks[0].clips[0].mediaRefId = 'no-existe';
      broken.sequence.videoTracks[0].clips[1].durationFrames = 500; // excede 180 frames de secuencia
      broken.sequence.audioTracks[0].clips[0].sourceOutFrame = 9999; // excede duración del medio (180 frames)
      broken.sequence.audioTracks[0].clips[0].id = broken.sequence.videoTracks[0].clips[0].id; // ID duplicado

      const res = validateEdlDocument(broken);
      expect(res.valid).toBe(false);
      const codes = new Set(res.errors.map((e) => e.code));
      expect(codes.has('INVALID_FPS')).toBe(true);
      expect(codes.has('MISSING_MEDIA_REF')).toBe(true);
      expect(codes.has('CLIP_EXCEEDS_SEQUENCE')).toBe(true);
      expect(codes.has('SOURCE_EXCEEDS_MEDIA_DURATION')).toBe(true);
      expect(codes.has('DUPLICATE_CLIP_ID')).toBe(true);
    });

    it('permite solapamientos cross-track y audio aditivo, y rechaza solapamiento vídeo intra-pista sin transición', () => {
      const { edl, project } = buildValidSampleEdl();

      // 1) Solapamiento legal en video cross-track (track-v1 + track-v2) y audio aditivo intra-pista (track-a1)
      const legalEdl: EDLDocument = structuredClone(edl);
      const overlayClip: EDLClip = {
        ...legalEdl.sequence.videoTracks[0].clips[0],
        id: 'clip-v2-overlay',
        trackId: 'track-v2',
        startFrame: 15,
        durationFrames: 60,
      };
      legalEdl.sequence.videoTracks[1].clips.push(overlayClip);

      const overlappingAudioClip: EDLClip = {
        ...legalEdl.sequence.audioTracks[0].clips[0],
        id: 'clip-a1-second-voice',
        startFrame: 30,
        durationFrames: 60,
        sourceInFrame: 10,
      };
      legalEdl.sequence.audioTracks[0].clips.push(overlappingAudioClip);

      const legalResult = validateEdlDocument(legalEdl, project.mediaAssets);
      expect(legalResult.valid).toBe(true);
      expect(legalResult.errors).toEqual([]);

      // 2) Solapamiento ILEGAL intra-pista de vídeo en track-v1 sin transición que lo cubra
      const illegalEdl: EDLDocument = structuredClone(edl);
      illegalEdl.sequence.videoTracks[0].transitions = [];
      illegalEdl.sequence.videoTracks[0].clips[1].startFrame = 75; // solapa 15 frames con clip[0] (0..90)
      const illegalResult = validateEdlDocument(illegalEdl, project.mediaAssets);
      expect(illegalResult.valid).toBe(false);
      expect(illegalResult.errors.some((e) => e.code === 'ILLEGAL_VIDEO_OVERLAP')).toBe(true);

      // 3) Mismo solapamiento intra-pista en track-v1 pero cubierto por una Transition válida => LEGAL
      const transitionCoveredEdl: EDLDocument = structuredClone(illegalEdl);
      transitionCoveredEdl.sequence.videoTracks[0].transitions = [
        {
          id: 'tr-overlap-ok',
          type: 'crossfade',
          durationFrames: 15,
          easing: 'ease-in-out',
          fromClipId: transitionCoveredEdl.sequence.videoTracks[0].clips[0].id,
          toClipId: transitionCoveredEdl.sequence.videoTracks[0].clips[1].id,
          provenance: {
            actorType: 'human',
            actorId: 'editor',
            createdAtIso: '2026-01-01T00:00:00.000Z',
          },
        },
      ];
      const coveredResult = validateEdlDocument(transitionCoveredEdl, project.mediaAssets);
      expect(coveredResult.valid).toBe(true);
    });
  });

  describe('7. Equivalencia de audio real entre Project y EDL (motor P0)', () => {
    it('produce buses, muestras PCM, métricas Peak/RMS y duración idénticas en escena multipista con fades, J/L cuts, ducking y video original', async () => {
      const voice = makeMediaAsset('voice-1', 'Voz Escena.wav', 'audio', 2);
      const music = makeMediaAsset('music-1', 'Fondo.wav', 'audio', 1.5);
      const sfx = makeMediaAsset('sfx-1', 'Whoosh.wav', 'audio', 1);
      const video = makeMediaAsset('video-1', 'Clip.mp4', 'video', 4);

      const project = TimelineEngine.ensureTimeline(createEmptyProject('Equivalencia Audio 1'));
      project.id = 'proj-audio-eq-1';
      project.settings.fps = 30;
      project.mediaAssets = [voice, music, sfx, video];
      project.musicAssetId = music.id;
      project.settings.audioMixer = {
        masterVolume: 0.9,
        duckingEnabled: true,
        duckLevel: 0.28,
        muteOriginalVideoAudio: false,
        trackVolumes: { 'track-a1': 1.0, 'track-a2': 0.5, 'track-a3': 0.75, 'track-video': 0.6 },
        trackMutes: {},
        trackSolos: {},
      };
      project.script.scenes = [
        {
          id: 'sc-a',
          title: 'Escena A',
          narrationText: 'Narración A',
          visualIntent: 'Plano A',
          cameraMotion: 'Static',
          transition: 'Cut',
          durationSeconds: 2,
          videoAssetId: video.id,
          videoVolume: 0.8,
          sfxAssetId: sfx.id,
        },
        {
          id: 'sc-b',
          title: 'Escena B',
          narrationText: 'Narración B',
          visualIntent: 'Plano B',
          cameraMotion: 'Static',
          transition: 'Cut',
          durationSeconds: 2,
          narrationAssetId: voice.id,
        },
      ];
      project.timeline = {
        activeTrackId: 'track-v1',
        tracks: [
          {
            id: 'track-v1',
            name: 'Video 1',
            type: 'video',
            order: 0,
            isMuted: false,
            isLocked: false,
            isVisible: true,
            clips: [
              {
                id: 'vclip-a',
                name: 'Escena A',
                trackId: 'track-v1',
                sceneId: 'sc-a',
                assetId: video.id,
                type: 'video',
                startMs: 0,
                durationMs: 2000,
                offsetMs: 500,
                volume: 0.7,
                fadeInSeconds: 0.2,
                fadeOutSeconds: 0.3,
              },
              {
                id: 'vclip-b',
                name: 'Escena B',
                trackId: 'track-v1',
                sceneId: 'sc-b',
                type: 'image',
                startMs: 2000,
                durationMs: 2000,
                offsetMs: 0,
              },
            ],
          },
          {
            id: 'track-a1',
            name: 'Audio 1',
            type: 'audio',
            order: 1,
            isMuted: false,
            isLocked: false,
            isVisible: true,
            clips: [
              {
                id: 'aclip-b',
                name: 'Voz B',
                trackId: 'track-a1',
                sceneId: 'sc-b',
                assetId: voice.id,
                type: 'audio',
                startMs: 2000,
                durationMs: 2000,
                offsetMs: 200,
                volume: 1.15,
                fadeInSeconds: 0.1,
                fadeOutSeconds: 0.2,
                jCutMs: 300,
                lCutMs: 0,
              },
            ],
          },
        ],
      };

      const signals: Record<string, DecodedAudioLike> = {
        [voice.id]: makeTone(0.35, 320, 2.5),
        [music.id]: makeTone(0.4, 220, 1.5),
        [sfx.id]: makeTone(0.5, 880, 1.0),
        [video.id]: makeTone(0.25, 140, 4.0),
      };
      const decodeAsset = async (asset: MediaAsset) => signals[asset.id] ?? null;

      const edl = projectToEdl(project);
      const bridgedProject = edlToAudioProjectBridge(edl, project.mediaAssets);
      const durationSeconds = 4;

      const stemsOrig = await prepareProjectAudioStems(project, durationSeconds, { decodeAsset });
      const stemsEdl = await prepareProjectAudioStems(bridgedProject, durationSeconds, {
        decodeAsset,
      });

      expect(stemsEdl.frames).toBe(stemsOrig.frames);
      expect(stemsEdl.durationSeconds).toBe(stemsOrig.durationSeconds);
      expect(stemsEdl.hasAnyAudio).toBe(stemsOrig.hasAnyAudio);
      expect(stemsEdl.mixerState).toEqual(stemsOrig.mixerState);
      expect(stemsEdl.musicAsset?.id).toBe(stemsOrig.musicAsset?.id);
      expect(stemsEdl.sfxAssets.map((a) => a.id)).toEqual(stemsOrig.sfxAssets.map((a) => a.id));
      expect(stemsEdl.sceneNarrationAssets.map((a) => a.id)).toEqual(
        stemsOrig.sceneNarrationAssets.map((a) => a.id)
      );
      expect(stemsEdl.videoAudioAssets.map((a) => a.id)).toEqual(
        stemsOrig.videoAudioAssets.map((a) => a.id)
      );

      for (const busKey of ['track-a1', 'track-a2', 'track-a3', 'track-video'] as const) {
        assertBuffersClose(stemsEdl.buses[busKey][0], stemsOrig.buses[busKey][0]);
        assertBuffersClose(stemsEdl.buses[busKey][1], stemsOrig.buses[busKey][1]);
      }

      const mixOrig = await prepareProjectAudio(project, durationSeconds, { decodeAsset });
      const mixEdl = await prepareProjectAudio(bridgedProject, durationSeconds, { decodeAsset });
      expect(mixOrig).not.toBeNull();
      expect(mixEdl).not.toBeNull();
      assertBuffersClose(mixEdl!.buffer.getChannelData(0), mixOrig!.buffer.getChannelData(0));
      assertBuffersClose(mixEdl!.buffer.getChannelData(1), mixOrig!.buffer.getChannelData(1));
      expect(mixEdl!.meters).toEqual(mixOrig!.meters);
    });

    it('mantiene equivalencia con narración global, Solo en A1 y muteOriginalVideoAudio', async () => {
      const globalVoice = makeMediaAsset('g-voice', 'Narracion Global.wav', 'audio', 3);
      const globalMusic = makeMediaAsset('g-music', 'Musica.wav', 'audio', 2);
      const sceneVid = makeMediaAsset('sc-vid', 'VideoEscena.mp4', 'video', 3);

      const project = createEmptyProject('Equivalencia Audio Global + Solo');
      project.id = 'proj-audio-eq-2';
      project.settings.fps = 24;
      project.mediaAssets = [globalVoice, globalMusic, sceneVid];
      project.narrationAssetId = globalVoice.id;
      project.musicAssetId = globalMusic.id;
      project.settings.audioMixer = {
        masterVolume: 0.85,
        duckingEnabled: true,
        duckLevel: 0.3,
        muteOriginalVideoAudio: true,
        trackVolumes: { 'track-a1': 1.0, 'track-a2': 0.6 },
        trackSolos: { 'track-a1': true },
      };
      project.script.scenes = [
        {
          id: 'sc-1',
          title: 'Única',
          narrationText: 'Voz global',
          visualIntent: 'Plano',
          cameraMotion: 'Static',
          transition: 'Cut',
          durationSeconds: 3,
          videoAssetId: sceneVid.id,
        },
      ];

      const signals: Record<string, DecodedAudioLike> = {
        [globalVoice.id]: makeTone(0.45, 300, 3),
        [globalMusic.id]: makeTone(0.5, 180, 2),
        [sceneVid.id]: makeTone(0.6, 110, 3),
      };
      const decodeAsset = async (asset: MediaAsset) => signals[asset.id] ?? null;

      const edl = projectToEdl(project);
      const bridged = edlToAudioProjectBridge(edl, project.mediaAssets);

      const mixOrig = await prepareProjectAudio(project, 3, { decodeAsset });
      const mixEdl = await prepareProjectAudio(bridged, 3, { decodeAsset });

      expect(mixOrig).not.toBeNull();
      expect(mixEdl).not.toBeNull();
      assertBuffersClose(mixEdl!.buffer.getChannelData(0), mixOrig!.buffer.getChannelData(0));
      assertBuffersClose(mixEdl!.buffer.getChannelData(1), mixOrig!.buffer.getChannelData(1));
      expect(mixEdl!.meters).toEqual(mixOrig!.meters);
      expect(mixEdl!.meters?.tracks['track-a2'].peak).toBe(0);
      expect(mixEdl!.meters?.tracks['track-video'].peak).toBe(0);
      expect(mixEdl!.narrationAsset?.id).toBe(globalVoice.id);
    });
  });

  describe('8. Preservación de Blob y File en UndoRedoManager', () => {
    it('conserva instancias y bytes reales de Blob y File al hacer pushState, undo y redo sin compartir referencias', async () => {
      const undoRedo = new UndoRedoManager(10);
      const rawBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4]);
      const audioBlob = new Blob([rawBytes], { type: 'audio/wav' });
      const videoFile = new File(['contenido-video-mp4'], 'clip-dron.mp4', {
        type: 'video/mp4',
        lastModified: 1710000005000,
      });

      const initial = TimelineEngine.ensureTimeline(createEmptyProject('Proyecto Blobs'));
      initial.mediaAssets = [
        {
          id: 'asset-blob',
          name: 'Audio Grabado.wav',
          type: 'audio',
          url: 'blob:audio/1',
          fileBlob: audioBlob,
          mimeType: 'audio/wav',
          sizeBytes: rawBytes.byteLength,
          license: 'Propio',
          provenance: 'Grabación',
          createdAt: 1,
        },
        {
          id: 'asset-file',
          name: 'clip-dron.mp4',
          type: 'video',
          url: 'blob:video/2',
          fileBlob: videoFile,
          mimeType: 'video/mp4',
          sizeBytes: videoFile.size,
          license: 'Propio',
          provenance: 'Archivo local',
          createdAt: 2,
        },
      ];
      initial.script.scenes = [
        {
          id: 'sc-1',
          title: 'Escena 1',
          narrationText: 'Texto',
          visualIntent: 'Plano',
          cameraMotion: 'Static',
          transition: 'Cut',
          durationSeconds: 3,
        },
      ];
      const v0 = TimelineEngine.ensureTimeline({ ...initial, timeline: undefined });

      // Guardar estado inicial y ejecutar edición en el timeline
      undoRedo.pushState(v0);
      const v1 = TimelineEngine.moveClip(v0, 'track-v1', 'clip-v1-sc-1', 1500);
      expect(v1.timeline!.tracks[0].clips[0].startMs).toBe(1500);

      // Mutar título del estado actual no debe afectar al snapshot almacenado
      v1.title = 'Editado Después';

      const undone = undoRedo.undo(v1);
      expect(undone).not.toBeNull();
      expect(undone!.title).toBe('Proyecto Blobs');
      expect(undone!.timeline!.tracks[0].clips[0].startMs).toBe(0);

      const restoredBlob = undone!.mediaAssets[0].fileBlob;
      const restoredFile = undone!.mediaAssets[1].fileBlob;
      expect(restoredBlob).toBeInstanceOf(Blob);
      expect(restoredBlob!.type).toBe('audio/wav');
      expect(new Uint8Array(await restoredBlob!.arrayBuffer())).toEqual(rawBytes);

      expect(restoredFile).toBeInstanceOf(File);
      expect((restoredFile as File).name).toBe('clip-dron.mp4');
      expect(await restoredFile!.text()).toBe('contenido-video-mp4');

      // Hacer Redo también preserva blobs y cambios
      const redone = undoRedo.redo(undone!);
      expect(redone).not.toBeNull();
      expect(redone!.title).toBe('Editado Después');
      expect(redone!.timeline!.tracks[0].clips[0].startMs).toBe(1500);
      expect(redone!.mediaAssets[0].fileBlob).toBeInstanceOf(Blob);
      expect(new Uint8Array(await redone!.mediaAssets[0].fileBlob!.arrayBuffer())).toEqual(
        rawBytes
      );
      expect(redone!.mediaAssets[1].fileBlob).toBeInstanceOf(File);
    });
  });

  describe('9. Casos límite y datos incompletos', () => {
    it('gestiona proyectos vacíos, FPS no estándar, transiciones Cut, subtítulos vacíos y videoUrl sin mediaAsset', () => {
      const empty = createEmptyProject('Proyecto Vacío');
      empty.id = 'proj-empty';
      const emptyEdl = projectToEdl(empty);
      expect(emptyEdl.sequence.durationFrames).toBe(0);
      const emptyVal = validateEdlDocument(emptyEdl);
      expect(emptyVal.valid).toBe(true);
      expect(emptyVal.warnings.some((w) => w.code === 'EMPTY_SEQUENCE')).toBe(true);

      // FPS raros vs NTSC/PAL exactos (29.97 -> 29.97, 25 -> 25, 59 -> 59.94, 29.5 -> 29.97, 29.99 -> 30, NaN -> 30)
      expect(normalizeFpsToSupported(29.97)).toBe(29.97);
      expect(normalizeFpsToSupported(25)).toBe(25);
      expect(normalizeFpsToSupported(59)).toBe(59.94);
      expect(normalizeFpsToSupported(29.5)).toBe(29.97);
      expect(normalizeFpsToSupported(29.99)).toBe(30);
      expect(normalizeFpsToSupported(Number.NaN)).toBe(30);

      // Proyecto PAL 25 fps preservado con exactitud (sin colapsar a 24) con scene.videoUrl sin asset en biblioteca
      const incomplete = createEmptyProject('Incompleto');
      incomplete.id = 'proj-incomplete';
      incomplete.settings.fps = 25;
      incomplete.script.scenes = [
        {
          id: 'sc-legacy',
          title: 'Legacy',
          narrationText: 'Voz',
          visualIntent: 'Archivo url directo',
          cameraMotion: 'Static',
          transition: 'Cut',
          durationSeconds: 2,
          videoUrl: 'https://example.invalid/legacy.mp4',
          subtitles: ['   ', { text: 'Subtítulo válido', startSeconds: 0.5, durationSeconds: 1.0 }],
        },
      ];

      const edl = projectToEdl(incomplete);
      expect(edl.sequence.fps).toBe(25);
      expect(edl.sequence.fpsRational).toEqual({ num: 25, den: 1 });
      expect(edl.sequence.timebase).toEqual({ num: 1, den: 25 });
      expect(edl.mediaRegistry['scene-video-sc-legacy']).toBeDefined();
      expect(edl.sequence.videoTracks[0].transitions).toHaveLength(0);
      expect(edl.sequence.subtitles).toHaveLength(1);
      expect(edl.sequence.subtitles[0].startFrame).toBe(13); // round(0.5 * 25)
      expect(edl.sequence.subtitles[0].durationFrames).toBe(25); // 1.5s * 25 - round(0.5 * 25) = 38 - 13

      const val = validateEdlDocument(edl, incomplete.mediaAssets);
      expect(val.valid).toBe(true);
      expect(computeDeterministicHash(edl.sequence)).toHaveLength(16);
    });
  });

  describe('10. EDL v1.1: Precisión de FPS racionales', () => {
    it('a) representa y convierte con relación racional exacta las 8 frecuencias exigidas', () => {
      const expectedPairs: Array<{
        display: number;
        rational: { num: number; den: number };
        timebase: { num: number; den: number };
      }> = [
        { display: 23.976, rational: { num: 24000, den: 1001 }, timebase: { num: 1001, den: 24000 } },
        { display: 24, rational: { num: 24, den: 1 }, timebase: { num: 1, den: 24 } },
        { display: 25, rational: { num: 25, den: 1 }, timebase: { num: 1, den: 25 } },
        { display: 29.97, rational: { num: 30000, den: 1001 }, timebase: { num: 1001, den: 30000 } },
        { display: 30, rational: { num: 30, den: 1 }, timebase: { num: 1, den: 30 } },
        { display: 50, rational: { num: 50, den: 1 }, timebase: { num: 1, den: 50 } },
        { display: 59.94, rational: { num: 60000, den: 1001 }, timebase: { num: 1001, den: 60000 } },
        { display: 60, rational: { num: 60, den: 1 }, timebase: { num: 1, den: 60 } },
      ];

      expect(SUPPORTED_RATIONAL_FPS).toEqual(expectedPairs.map((p) => p.rational));

      for (const item of expectedPairs) {
        expect(isSupportedFps(item.display)).toBe(true);
        expect(isSupportedFps(item.rational)).toBe(true);
        expect(normalizeRationalFps(item.display)).toEqual(item.rational);
        expect(normalizeRationalFps(item.rational)).toEqual(item.rational);
        expect(assertValidRationalFps(item.display)).toEqual(item.rational);
        expect(createTimebase(item.display)).toEqual(item.timebase);
        expect(createTimebase(item.rational)).toEqual(item.timebase);
        expect(rationalFpsToTimebase(item.rational)).toEqual(item.timebase);
        expect(timebaseToRationalFps(item.timebase)).toEqual(item.rational);
        expect(isSupportedTimebase(item.timebase)).toBe(true);
      }

      // También debe aceptar la razón exacta en decimal (p.ej. 24000/1001 = 23.976023976...)
      expect(normalizeRationalFps(24000 / 1001)).toEqual({ num: 24000, den: 1001 });
      expect(normalizeRationalFps(30000 / 1001)).toEqual({ num: 30000, den: 1001 });
      expect(normalizeRationalFps(60000 / 1001)).toEqual({ num: 60000, den: 1001 });
    });

    it('b) convierte frames a segundos y viceversa sin pérdida en todas las tasas racionales', () => {
      for (const spec of SUPPORTED_FPS_SPECS) {
        const tb = spec.timebase;
        // Duraciones enteras en frames múltiples del numerador del timebase producen segundos racionales exactos
        const framesForCycle = spec.rational.num; // p.ej. 24000 frames @ 24000/1001 = 1001s exactos
        const secFrac = framesToSecondsFraction(framesForCycle, tb);
        expect(secFrac).toEqual({ num: spec.rational.den, den: 1 });
        expect(secondsFractionToFrames(secFrac, tb)).toBe(framesForCycle);

        // Ida y vuelta frames -> segundos -> frames sobre muestras representativas
        for (const f of [0, 1, 24, 100, 1001, spec.nominalIntFps * 60]) {
          const secs = framesToSeconds(f, tb);
          expect(secondsToFrames(secs, tb)).toBe(f);
        }
      }
    });

    it('c) mantiene duraciones largas (3+ horas) con cero deriva acumulativa', () => {
      const ntscRates = [
        { tb: { num: 1001, den: 24000 }, totalFrames: 24000 * 12, expectedSecondsNum: 12012 }, // 3h 20m 12s
        { tb: { num: 1001, den: 30000 }, totalFrames: 30000 * 10, expectedSecondsNum: 10010 }, // 2h 46m 50s
        { tb: { num: 1001, den: 60000 }, totalFrames: 60000 * 8, expectedSecondsNum: 8008 }, // 2h 13m 28s
      ];

      for (const item of ntscRates) {
        const exactSec = framesToSecondsFraction(item.totalFrames, item.tb);
        expect(exactSec).toEqual({ num: item.expectedSecondsNum, den: 1 });
        expect(secondsFractionToFrames(exactSec, item.tb)).toBe(item.totalFrames);
        expect(secondsToFrames(item.expectedSecondsNum, item.tb)).toBe(item.totalFrames);

        // Acumular 10 000 bloques de 24 frames mediante aritmética racional sin deriva
        const step = framesToSecondsFraction(24, item.tb);
        let acc = { num: 0, den: 1 };
        for (let i = 0; i < 10000; i++) {
          acc = addFractions(acc, step);
        }
        expect(acc).toEqual(framesToSecondsFraction(240000, item.tb));
        expect(secondsFractionToFrames(acc, item.tb)).toBe(240000);
      }

      // En una película de 2 horas a 23.976 fps, la diferencia real frente a 24 fps enteros es ~7.2s (173 frames)
      // Si se colapsara a 24, habría deriva temporal; con 24000/1001 se conserva exacta.
      const frames2hAt23976 = secondsToFrames(7200, { num: 1001, den: 24000 });
      const frames2hAt24 = secondsToFrames(7200, { num: 1, den: 24 });
      expect(frames2hAt23976).toBe(172627);
      expect(frames2hAt24).toBe(172800);
      expect(frames2hAt24 - frames2hAt23976).toBe(173);
    });

    it('d y e) garantiza identidad determinista y diferencia estrictamente 30/1 de 30000/1001', () => {
      const makeProjectAtFps = (fps: number): Project => {
        const p = createEmptyProject('Prueba Temporal');
        p.id = 'proj-fps-identity';
        p.createdAt = 1710000000000;
        p.updatedAt = 1710000000000;
        p.settings.fps = fps;
        p.script.scenes = [
          {
            id: 'sc-1',
            title: 'Escena única',
            narrationText: 'Prueba de precisión temporal.',
            visualIntent: 'Plano fijo',
            cameraMotion: 'Static',
            transition: 'Cut',
            durationSeconds: 100.1,
          },
        ];
        return p;
      };

      const edl30_a = projectToEdl(makeProjectAtFps(30));
      const edl30_b = projectToEdl(makeProjectAtFps(30));
      const edl2997_a = projectToEdl(makeProjectAtFps(29.97));
      const edl2997_b = projectToEdl(makeProjectAtFps(29.97));

      // Determinismo con entradas idénticas
      expect(edl30_a.deterministicHash).toBe(edl30_b.deterministicHash);
      expect(edl2997_a.deterministicHash).toBe(edl2997_b.deterministicHash);

      // Diferenciación exacta entre 30/1 y 30000/1001
      expect(edl30_a.sequence.fpsRational).toEqual({ num: 30, den: 1 });
      expect(edl30_a.sequence.timebase).toEqual({ num: 1, den: 30 });
      expect(edl30_a.sequence.durationFrames).toBe(3003); // 100.1 * 30 = 3003

      expect(edl2997_a.sequence.fpsRational).toEqual({ num: 30000, den: 1001 });
      expect(edl2997_a.sequence.timebase).toEqual({ num: 1001, den: 30000 });
      expect(edl2997_a.sequence.durationFrames).toBe(3000); // 100.1 * (30000/1001) = 3000 exactos

      expect(edl30_a.deterministicHash).not.toBe(edl2997_a.deterministicHash);
      expect(edl30_a.defaultRenderProfile.id).not.toBe(edl2997_a.defaultRenderProfile.id);

      // 3000 frames duran exactamente 100.0 s en 30/1 y 100.1 s en 30000/1001
      expect(framesToSecondsFraction(3000, edl30_a.sequence.timebase)).toEqual({ num: 100, den: 1 });
      expect(framesToSecondsFraction(3000, edl2997_a.sequence.timebase)).toEqual({
        num: 1001,
        den: 10,
      });

      expect(validateEdlDocument(edl30_a).valid).toBe(true);
      expect(validateEdlDocument(edl2997_a).valid).toBe(true);
    });

    it('f) mantiene compatibilidad retroactiva con documentos EDL v1 sin fpsRational', () => {
      const legacyProject = createEmptyProject('EDL v1 Legacy');
      legacyProject.id = 'proj-legacy-v1';
      legacyProject.settings.fps = 24;
      const vox = makeMediaAsset('legacy-vox', 'Voz.wav', 'audio', 2);
      legacyProject.mediaAssets = [vox];
      legacyProject.script.scenes = [
        {
          id: 'sc-v1',
          title: 'Legacy',
          narrationText: 'Hola mundo',
          visualIntent: 'Plano',
          cameraMotion: 'Static',
          transition: 'Cut',
          durationSeconds: 2,
          narrationAssetId: vox.id,
        },
      ];

      const edlV1Snapshot: EDLDocument = structuredClone(projectToEdl(legacyProject));
      delete edlV1Snapshot.sequence.fpsRational;
      delete edlV1Snapshot.defaultRenderProfile.fpsRational;

      const validation = validateEdlDocument(edlV1Snapshot, legacyProject.mediaAssets);
      expect(validation.valid).toBe(true);
      expect(resolveSequenceTimebase(edlV1Snapshot.sequence)).toEqual({ num: 1, den: 24 });

      const bridged = edlToAudioProjectBridge(edlV1Snapshot, legacyProject.mediaAssets);
      expect(bridged.settings.fps).toBe(24);
      expect(bridged.script.scenes[0].durationSeconds).toBe(2);
    });

    it('g) rechaza timebases inválidos, denominadores cero, negativos, decimales y desajustes con fps', () => {
      expect(isValidTimebase({ num: 1, den: 0 })).toBe(false);
      expect(isValidTimebase({ num: 0, den: 30 })).toBe(false);
      expect(isValidTimebase({ num: -1, den: 24 })).toBe(false);
      expect(isValidTimebase({ num: 1, den: -24 })).toBe(false);
      expect(isValidTimebase({ num: 1.5, den: 30 })).toBe(false);
      expect(isSupportedTimebase({ num: 1, den: 17 })).toBe(false);

      expect(() => simplifyFraction(1, 0)).toThrow(RangeError);
      expect(() => addFractions({ num: 1, den: 0 }, { num: 1, den: 2 })).toThrow(RangeError);
      expect(() => secondsFractionToFrames({ num: -1, den: 1 }, { num: 1, den: 24 })).toThrow(
        RangeError
      );
      expect(() => framesToSeconds(-1, { num: 1, den: 24 })).toThrow(RangeError);
      expect(() => framesToMs(-2, { num: 1001, den: 30000 })).toThrow(RangeError);

      const baseProject = createEmptyProject('Validación Timebase');
      baseProject.settings.fps = 29.97;
      const baseEdl = projectToEdl(baseProject);

      // 1) Denominador cero
      const zeroDen: EDLDocument = structuredClone(baseEdl);
      zeroDen.sequence.timebase = { num: 1001, den: 0 };
      const rZero = validateEdlDocument(zeroDen);
      expect(rZero.valid).toBe(false);
      expect(rZero.errors.some((e) => e.code === 'INVALID_TIMEBASE')).toBe(true);

      // 2) Valor negativo
      const negTb: EDLDocument = structuredClone(baseEdl);
      negTb.sequence.timebase = { num: -1001, den: 30000 };
      const rNeg = validateEdlDocument(negTb);
      expect(rNeg.valid).toBe(false);
      expect(rNeg.errors.some((e) => e.code === 'INVALID_TIMEBASE')).toBe(true);

      // 3) Desajuste 29.97 (fps) vs 1/30 (timebase)
      const mismatchTb: EDLDocument = structuredClone(baseEdl);
      mismatchTb.sequence.timebase = { num: 1, den: 30 };
      const rMismatch = validateEdlDocument(mismatchTb);
      expect(rMismatch.valid).toBe(false);
      expect(rMismatch.errors.some((e) => e.code === 'TIMEBASE_FPS_MISMATCH')).toBe(true);

      // 4) Desajuste 30/1 (fpsRational) vs 1001/30000 (timebase)
      const rationalMismatch: EDLDocument = structuredClone(baseEdl);
      rationalMismatch.sequence.fpsRational = { num: 30, den: 1 };
      const rRatMismatch = validateEdlDocument(rationalMismatch);
      expect(rRatMismatch.valid).toBe(false);
      expect(rRatMismatch.errors.some((e) => e.code === 'TIMEBASE_FPS_MISMATCH')).toBe(true);
    });
  });
});
