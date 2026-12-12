import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProject } from '../data/newProject';
import {
  AUDIO_SAMPLE_RATE,
  DecodedAudioLike,
  VIDEO_AUDIO_TRACK_ID,
  applyMasterLimiter,
  computeClipAudioWindow,
  computeEffectiveTrackGains,
  measureAudioLevels,
  mixAudioStems,
  prepareProjectAudio,
  prepareProjectAudioStems,
} from '../engine/audioTrack';
import { encodeWav } from '../engine/audioExport';
import { CanvasRenderEngine } from '../engine/renderEngine';
import { AudioEngine } from '../services/audio/AudioEngine';
import { AudioMixer } from '../services/audio/AudioMixer';
import { AudioPersistence } from '../services/audio/AudioPersistence';
import { AudioRecorder } from '../services/audio/AudioRecorder';
import { TimelineEngine } from '../services/timeline/timelineEngine';
import { MediaAsset, Project } from '../types';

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

function makeDcSignal(
  amplitude: number,
  durationSeconds: number,
  sampleRate: number = AUDIO_SAMPLE_RATE
): DecodedAudioLike {
  const length = Math.round(durationSeconds * sampleRate);
  const ch0 = new Float32Array(length).fill(amplitude);
  const ch1 = new Float32Array(length).fill(amplitude);
  return {
    numberOfChannels: 2,
    length,
    sampleRate,
    getChannelData: (ch: number) => (ch === 0 ? ch0 : ch1),
  };
}

function makeAudioAsset(id: string, name: string, durationSeconds = 3): MediaAsset {
  return {
    id,
    name,
    type: 'audio',
    url: `blob:audio/${id}`,
    mimeType: 'audio/wav',
    sizeBytes: 12000,
    durationSeconds,
    license: 'Propio',
    provenance: 'Test',
    createdAt: Date.now(),
  };
}

function makeVideoAsset(id: string, name: string, durationSeconds = 3): MediaAsset {
  return {
    id,
    name,
    type: 'video',
    url: `blob:video/${id}`,
    mimeType: 'video/mp4',
    sizeBytes: 50000,
    durationSeconds,
    license: 'Propio',
    provenance: 'Test',
    createdAt: Date.now(),
  };
}

function makeBaseProject(durationSeconds = 3): Project {
  const base = TimelineEngine.ensureTimeline(createEmptyProject('Proyecto Audio Unificado'));
  return {
    ...base,
    script: {
      ...base.script,
      scenes: [
        {
          id: 'sc-1',
          title: 'Escena 1',
          narrationText: 'Locución principal',
          visualIntent: 'Plano principal',
          cameraMotion: 'Static',
          transition: 'Cut',
          durationSeconds,
        },
      ],
    },
    timeline: {
      tracks: [
        {
          id: 'track-v1',
          name: 'Video 1',
          type: 'video',
          order: 0,
          isMuted: false,
          isLocked: false,
          isVisible: true,
          clips: [],
        },
        {
          id: 'track-v2',
          name: 'Video 2',
          type: 'video',
          order: 1,
          isMuted: false,
          isLocked: false,
          isVisible: true,
          clips: [],
        },
        {
          id: 'track-a1',
          name: 'Audio 1',
          type: 'audio',
          order: 2,
          isMuted: false,
          isLocked: false,
          isVisible: true,
          clips: [],
        },
        {
          id: 'track-t1',
          name: 'Texto 1',
          type: 'text',
          order: 3,
          isMuted: false,
          isLocked: false,
          isVisible: true,
          clips: [],
        },
      ],
      activeTrackId: 'track-v1',
      markers: [],
    },
  };
}

class MockGainNode {
  public gain = {
    value: 1,
    setValueAtTime: vi.fn((val: number) => {
      this.gain.value = val;
    }),
    cancelScheduledValues: vi.fn(),
  };
  public connect = vi.fn();
  public disconnect = vi.fn();
}

class MockDynamicsCompressorNode {
  public threshold = { value: -2, setValueAtTime: vi.fn() };
  public knee = { value: 4, setValueAtTime: vi.fn() };
  public ratio = { value: 20, setValueAtTime: vi.fn() };
  public attack = { value: 0.002, setValueAtTime: vi.fn() };
  public release = { value: 0.08, setValueAtTime: vi.fn() };
  public connect = vi.fn();
  public disconnect = vi.fn();
}

class MockAnalyserNode {
  public fftSize = 1024;
  public connect = vi.fn();
  public disconnect = vi.fn();
  public getFloatTimeDomainData = vi.fn((arr: Float32Array) => {
    arr.fill(0.15);
  });
}

class MockBufferSourceNode {
  public buffer: AudioBuffer | null = null;
  public onended: (() => void) | null = null;
  public startedArgs: Array<[number, number, number]> = [];
  public connect = vi.fn();
  public disconnect = vi.fn();
  public start = vi.fn((when = 0, offset = 0, duration = 0) => {
    this.startedArgs.push([when, offset, duration]);
  });
  public stop = vi.fn();
}

class MockAudioContext {
  public state: AudioContextState = 'running';
  public currentTime = 0;
  public createdSources: MockBufferSourceNode[] = [];
  public createdGains: MockGainNode[] = [];
  public createGain = vi.fn(() => {
    const g = new MockGainNode();
    this.createdGains.push(g);
    return g;
  });
  public createDynamicsCompressor = vi.fn(() => new MockDynamicsCompressorNode());
  public createAnalyser = vi.fn(() => new MockAnalyserNode());
  public createBufferSource = vi.fn(() => {
    const src = new MockBufferSourceNode();
    this.createdSources.push(src);
    return src;
  });
  public createMediaStreamDestination = vi.fn(() => ({
    stream: { getAudioTracks: () => [{}] },
    connect: vi.fn(),
    disconnect: vi.fn(),
  }));
  public decodeAudioData = vi.fn(async () => ({
    duration: 2.0,
    numberOfChannels: 2,
    sampleRate: AUDIO_SAMPLE_RATE,
    length: AUDIO_SAMPLE_RATE * 2,
    getChannelData: () => new Float32Array(AUDIO_SAMPLE_RATE * 2).fill(0.2),
  }));
  public resume = vi.fn(async () => {
    this.state = 'running';
  });
  public close = vi.fn(async () => {
    this.state = 'closed';
  });
}

describe('P0 Unificación Real del Motor de Audio (13 escenarios)', () => {
  beforeEach(() => {
    AudioEngine.getInstance().dispose();
    (globalThis as unknown as { window: typeof globalThis }).window = globalThis;
    (globalThis as unknown as { AudioContext: typeof MockAudioContext }).AudioContext =
      MockAudioContext;
    (globalThis as unknown as { webkitAudioContext: typeof MockAudioContext }).webkitAudioContext =
      MockAudioContext;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('1. Mezcla voz + música con presencia en ambos buses', async () => {
    const voice = makeAudioAsset('voice-1', 'Narración');
    const music = makeAudioAsset('music-1', 'Música');
    const project: Project = {
      ...makeBaseProject(2),
      narrationAssetId: voice.id,
      musicAssetId: music.id,
      mediaAssets: [voice, music],
      settings: {
        ...makeBaseProject(2).settings,
        audioMixer: { masterVolume: 1.0, duckingEnabled: true, duckLevel: 0.3 },
      },
    };

    const stems = await prepareProjectAudioStems(project, 2, {
      decodeAsset: async (a) => (a.id === voice.id ? makeTone(0.3, 440, 2) : makeDcSignal(0.4, 2)),
    });

    expect(stems.hasAnyAudio).toBe(true);
    expect(measureAudioLevels(stems.buses['track-a1']).rms).toBeGreaterThan(0.15);
    expect(measureAudioLevels(stems.buses['track-a2']).rms).toBeGreaterThan(0.05);

    const mixed = await prepareProjectAudio(project, 2, {
      decodeAsset: async (a) => (a.id === voice.id ? makeTone(0.3, 440, 2) : makeDcSignal(0.4, 2)),
    });
    expect(mixed).not.toBeNull();
    expect(mixed!.meters!.master.peak).toBeGreaterThan(0.2);
  });

  it('2. Incluye audio original de vídeo + música y respeta mute configurable', async () => {
    const video = makeVideoAsset('vid-1', 'Entrevista', 8);
    const music = makeAudioAsset('music-2', 'Fondo', 8);
    const base = makeBaseProject(8);
    const projectWithVideo: Project = {
      ...base,
      musicAssetId: music.id,
      mediaAssets: [video, music],
      script: {
        ...base.script,
        scenes: [{ ...base.script.scenes[0], videoAssetId: video.id, videoUrl: video.url }],
      },
    };

    const decoder = async (a: MediaAsset) =>
      a.id === video.id ? makeDcSignal(0.25, 8) : makeDcSignal(0.3, 8);

    const activeRes = await prepareProjectAudio(projectWithVideo, 8, { decodeAsset: decoder });
    expect(activeRes!.meters!.tracks[VIDEO_AUDIO_TRACK_ID].rms).toBeCloseTo(0.25, 3);
    expect(activeRes!.meters!.tracks['track-a2'].rms).toBeGreaterThan(0.12);

    // Mute global del audio original de vídeos
    const mutedGlobalProject: Project = {
      ...projectWithVideo,
      settings: {
        ...projectWithVideo.settings,
        audioMixer: { muteOriginalVideoAudio: true },
      },
    };
    const mutedGlobal = await prepareProjectAudio(mutedGlobalProject, 8, { decodeAsset: decoder });
    expect(mutedGlobal!.meters!.tracks[VIDEO_AUDIO_TRACK_ID].peak).toBe(0);
    expect(mutedGlobal!.meters!.tracks['track-a2'].rms).toBeGreaterThan(0.12);

    // Mute por escena
    const mutedSceneProject: Project = {
      ...projectWithVideo,
      script: {
        ...projectWithVideo.script,
        scenes: [{ ...projectWithVideo.script.scenes[0], muteOriginalAudio: true }],
      },
    };
    const mutedScene = await prepareProjectAudio(mutedSceneProject, 8, { decodeAsset: decoder });
    expect(mutedScene!.meters!.tracks[VIDEO_AUDIO_TRACK_ID].peak).toBe(0);
  });

  it('3. Mezcla simultánea de las 4 pistas (A1, A2, A3 y audio original de vídeo)', async () => {
    const voice = makeAudioAsset('v-a1', 'Voz', 8);
    const music = makeAudioAsset('m-a2', 'Música', 8);
    const sfx = makeAudioAsset('s-a3', 'Whoosh', 8);
    const video = makeVideoAsset('v-orig', 'Clip Vídeo', 8);

    const base = makeBaseProject(8);
    const project: Project = {
      ...base,
      narrationAssetId: voice.id,
      musicAssetId: music.id,
      mediaAssets: [voice, music, sfx, video],
      script: {
        ...base.script,
        scenes: [{ ...base.script.scenes[0], sfxAssetId: sfx.id, videoAssetId: video.id }],
      },
      settings: {
        ...base.settings,
        audioMixer: {
          duckingEnabled: false,
          trackVolumes: { 'track-a1': 1, 'track-a2': 0.5, 'track-a3': 1, 'track-video': 1 },
        },
      },
    };

    const res = await prepareProjectAudio(project, 8, {
      decodeAsset: async (a) => {
        if (a.id === voice.id) return makeDcSignal(0.1, 8);
        if (a.id === music.id) return makeDcSignal(0.2, 8);
        if (a.id === sfx.id) return makeDcSignal(0.125, 8); // * DEFAULT_SFX_VOLUME 0.8 = 0.1
        return makeDcSignal(0.1, 8);
      },
    });

    expect(res!.meters!.tracks['track-a1'].peak).toBeCloseTo(0.1, 3);
    expect(res!.meters!.tracks['track-a2'].peak).toBeCloseTo(0.1, 3);
    expect(res!.meters!.tracks['track-a3'].peak).toBeCloseTo(0.1, 3);
    expect(res!.meters!.tracks['track-video'].peak).toBeCloseTo(0.1, 3);
    // Suma: 0.1 + 0.1 + 0.1 + 0.1 = 0.4
    expect(res!.meters!.master.peak).toBeCloseTo(0.4, 3);
  });

  it('4. Aplica correctamente Mute y Solo por pista (prioridad Solo)', async () => {
    const voice = makeAudioAsset('v1', 'Voz');
    const music = makeAudioAsset('m1', 'Música');
    const sfx = makeAudioAsset('s1', 'SFX');
    const base = makeBaseProject(1);
    const project: Project = {
      ...base,
      narrationAssetId: voice.id,
      musicAssetId: music.id,
      mediaAssets: [voice, music, sfx],
      script: { ...base.script, scenes: [{ ...base.script.scenes[0], sfxAssetId: sfx.id }] },
    };

    const stems = await prepareProjectAudioStems(project, 1, {
      decodeAsset: async () => makeDcSignal(0.2, 1),
    });

    // Mute A2 -> A2 queda en 0, A1 y A3 siguen activos
    const mutedMix = mixAudioStems(stems, {
      duckingEnabled: false,
      tracks: {
        'track-a1': { volume: 1, isMuted: false, isSolo: false },
        'track-a2': { volume: 1, isMuted: true, isSolo: false },
        'track-a3': { volume: 1, isMuted: false, isSolo: false },
        'track-video': { volume: 1, isMuted: false, isSolo: false },
      },
    });
    expect(mutedMix.meters.tracks['track-a2'].peak).toBe(0);
    expect(mutedMix.meters.tracks['track-a1'].peak).toBeGreaterThan(0.1);

    // Solo en A3 -> A1 y A2 se silencian aunque no tengan Mute
    const soloMix = mixAudioStems(stems, {
      tracks: {
        'track-a1': { volume: 1, isMuted: false, isSolo: false },
        'track-a2': { volume: 1, isMuted: false, isSolo: false },
        'track-a3': { volume: 1, isMuted: false, isSolo: true },
        'track-video': { volume: 1, isMuted: false, isSolo: false },
      },
    });
    expect(soloMix.meters.tracks['track-a1'].peak).toBe(0);
    expect(soloMix.meters.tracks['track-a2'].peak).toBe(0);
    expect(soloMix.meters.tracks['track-a3'].peak).toBeGreaterThan(0.1);

    const gains = computeEffectiveTrackGains(soloMix.effectiveState);
    expect(gains['track-a1']).toBe(0);
    expect(gains['track-a3']).toBe(1);
  });

  it('5. Respeta ganancias por clip, por pista y volumen Master', async () => {
    const clipAsset = makeAudioAsset('c1', 'Clip A1', 1);
    const base = makeBaseProject(1);
    const project: Project = {
      ...base,
      mediaAssets: [clipAsset],
      timeline: {
        ...base.timeline!,
        tracks: base.timeline!.tracks.map((t) =>
          t.id === 'track-a1'
            ? {
                ...t,
                clips: [
                  {
                    id: 'clip-gain-1',
                    name: 'Clip Gain',
                    trackId: 'track-a1',
                    assetId: clipAsset.id,
                    type: 'audio',
                    startMs: 0,
                    durationMs: 1000,
                    offsetMs: 0,
                    volume: 0.5, // Clip = 0.5
                  },
                ],
              }
            : t
        ),
      },
      settings: {
        ...base.settings,
        audioMixer: {
          masterVolume: 0.5, // Master = 0.5
          trackVolumes: { 'track-a1': 0.5 }, // Track = 0.5
        },
      },
    };

    const res = await prepareProjectAudio(project, 1, {
      decodeAsset: async () => makeDcSignal(0.8, 1), // 0.8 * 0.5 * 0.5 * 0.5 = 0.1
    });
    expect(res!.meters!.master.peak).toBeCloseTo(0.1, 3);
  });

  it('6. Auto-Ducking configurable atenúa música cuando está activo y la deja intacta cuando está desactivado', async () => {
    const voice = makeAudioAsset('v-duck', 'Voz', 8);
    const music = makeAudioAsset('m-duck', 'Música', 8);
    const base = makeBaseProject(8);
    const project: Project = {
      ...base,
      narrationAssetId: voice.id,
      musicAssetId: music.id,
      mediaAssets: [voice, music],
    };
    const decoder = async (a: MediaAsset) =>
      a.id === voice.id ? makeTone(0.3, 900, 8) : makeDcSignal(0.4, 8);

    const duckedStems = await prepareProjectAudioStems(project, 8, {
      decodeAsset: decoder,
      mixerState: { duckingEnabled: true, duckLevel: 0.2 },
    });
    const unduckedStems = await prepareProjectAudioStems(project, 8, {
      decodeAsset: decoder,
      mixerState: { duckingEnabled: false, duckLevel: 0.2 },
    });

    // A 4.0s en cuerpo estable (fuera de intro/outro), música con ducking = 0.2 * 0.4 = 0.08
    const idx = Math.round(AUDIO_SAMPLE_RATE * 4.0);
    expect(Math.abs(duckedStems.buses['track-a2'][0][idx])).toBeCloseTo(0.08, 2);
    expect(Math.abs(unduckedStems.buses['track-a2'][0][idx])).toBeCloseTo(0.4, 3);
  });

  it('7. Aplica J-cuts (pre-roll) y L-cuts (cola extendida) en clips del timeline', async () => {
    const clipAsset = makeAudioAsset('jl-asset', 'Diálogo', 5);
    const base = makeBaseProject(4);
    const project: Project = {
      ...base,
      mediaAssets: [clipAsset],
      timeline: {
        ...base.timeline!,
        tracks: base.timeline!.tracks.map((t) =>
          t.id === 'track-a1'
            ? {
                ...t,
                clips: [
                  {
                    id: 'clip-jl',
                    name: 'Clip J/L',
                    trackId: 'track-a1',
                    assetId: clipAsset.id,
                    type: 'audio',
                    startMs: 1000,
                    durationMs: 1000,
                    offsetMs: 1000,
                    jCutMs: 500, // Entra a los 500ms
                    lCutMs: 500, // Sale a los 2500ms
                  },
                ],
              }
            : t
        ),
      },
    };

    const win = computeClipAudioWindow(project.timeline!.tracks[2].clips[0], 4);
    expect(win.startSeconds).toBeCloseTo(0.5, 4);
    expect(win.durationSeconds).toBeCloseTo(2.0, 4);
    expect(win.sourceOffsetSeconds).toBeCloseTo(0.5, 4);

    const stems = await prepareProjectAudioStems(project, 4, {
      decodeAsset: async () => makeDcSignal(0.3, 5),
    });
    const bus = stems.buses['track-a1'][0];
    expect(bus[Math.round(0.2 * AUDIO_SAMPLE_RATE)]).toBe(0); // Antes del J-cut
    expect(bus[Math.round(0.75 * AUDIO_SAMPLE_RATE)]).toBeCloseTo(0.3, 3); // Pre-roll J-cut activo
    expect(bus[Math.round(2.25 * AUDIO_SAMPLE_RATE)]).toBeCloseTo(0.3, 3); // Cola L-cut activa
    expect(bus[Math.round(2.75 * AUDIO_SAMPLE_RATE)]).toBe(0); // Después del L-cut
  });

  it('8. Aplica curvas suaves de Fade In y Fade Out sin saltos', async () => {
    const asset = makeAudioAsset('fade-asset', 'Fade', 2);
    const base = makeBaseProject(2);
    const project: Project = {
      ...base,
      mediaAssets: [asset],
      timeline: {
        ...base.timeline!,
        tracks: base.timeline!.tracks.map((t) =>
          t.id === 'track-a1'
            ? {
                ...t,
                clips: [
                  {
                    id: 'clip-fade',
                    name: 'Con fades',
                    trackId: 'track-a1',
                    assetId: asset.id,
                    type: 'audio',
                    startMs: 0,
                    durationMs: 2000,
                    offsetMs: 0,
                    fadeInSeconds: 0.5,
                    fadeOutSeconds: 0.5,
                  },
                ],
              }
            : t
        ),
      },
    };

    const stems = await prepareProjectAudioStems(project, 2, {
      decodeAsset: async () => makeDcSignal(0.8, 2),
    });
    const bus = stems.buses['track-a1'][0];
    expect(bus[0]).toBeCloseTo(0, 4);
    expect(bus[Math.round(0.25 * AUDIO_SAMPLE_RATE)]).toBeCloseTo(0.4, 2); // Punto medio del fade-in
    expect(bus[Math.round(1.0 * AUDIO_SAMPLE_RATE)]).toBeCloseTo(0.8, 3); // Centro a ganancia plena
    expect(bus[Math.round(1.75 * AUDIO_SAMPLE_RATE)]).toBeCloseTo(0.4, 2); // Punto medio del fade-out
    expect(bus[bus.length - 1]).toBeCloseTo(0, 3);
  });

  it('9. Maneja seek, pausa, reanudación y limpieza de AudioContext y nodos', async () => {
    const engine = AudioEngine.getInstance();
    const voice = makeAudioAsset('seek-v', 'Voz Seek', 4);
    const project: Project = {
      ...makeBaseProject(4),
      narrationAssetId: voice.id,
      mediaAssets: [voice],
    };

    await engine.prepareProject(project, 4, { decodeAsset: async () => makeTone(0.25, 440, 4) });
    await engine.play(project, 0);
    expect(engine.isPlaying).toBe(true);
    expect(engine.getActiveSourceCount()).toBe(1);

    // Simular avance de 1.2s en AudioContext y pausar
    const ctx = engine.getContext() as unknown as MockAudioContext;
    ctx.currentTime = 1.2;
    const pausedAtMs = engine.pause();
    expect(pausedAtMs).toBeCloseTo(1200, 0);
    expect(engine.isPlaying).toBe(false);
    expect(engine.getActiveSourceCount()).toBe(0);

    // Reanudar desde donde pausó
    await engine.resume(project);
    expect(engine.isPlaying).toBe(true);
    const resumedSrc = ctx.createdSources[ctx.createdSources.length - 1];
    expect(resumedSrc.startedArgs[0][1]).toBeCloseTo(1.2, 2);

    // Seek en reproducción a 2.5s
    await engine.seek(project, 2500);
    expect(engine.isPlaying).toBe(true);
    expect(engine.getActiveSourceCount()).toBe(1);
    const seekedSrc = ctx.createdSources[ctx.createdSources.length - 1];
    expect(seekedSrc.startedArgs[0][1]).toBeCloseTo(2.5, 2);

    // Dispose limpia contexto y fuentes
    engine.dispose();
    expect(engine.getActiveSourceCount()).toBe(0);
    expect(engine.getContext()).toBeNull();
    expect(ctx.state).toBe('closed');
  });

  it('10. Persiste grabación de micrófono y la integra en el montaje y exportación', async () => {
    const fakeTrack = { stop: vi.fn() };
    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia: vi.fn(async () => ({ getTracks: () => [fakeTrack] })),
      },
    });
    (globalThis as unknown as { URL: typeof URL }).URL.createObjectURL = vi.fn(
      () => 'blob:recorded-voice'
    );

    class FakeMediaRecorder {
      public static isTypeSupported = vi.fn(() => true);
      public state: 'inactive' | 'recording' = 'inactive';
      public mimeType = 'audio/webm;codecs=opus';
      public ondataavailable: ((e: { data: Blob }) => void) | null = null;
      public onstop: (() => void) | null = null;
      public onerror: ((e: unknown) => void) | null = null;
      public start = vi.fn(() => {
        this.state = 'recording';
        this.ondataavailable?.({ data: new Blob([new Uint8Array([1, 2, 3, 4])], { type: this.mimeType }) });
      });
      public stop = vi.fn(() => {
        this.state = 'inactive';
        this.onstop?.();
      });
    }
    (globalThis as unknown as { MediaRecorder: typeof FakeMediaRecorder }).MediaRecorder =
      FakeMediaRecorder;

    const recorder = new AudioRecorder();
    await recorder.startRecording();
    expect(recorder.isRecordingActive()).toBe(true);

    const { asset } = await recorder.stopRecording('Grabación Estudio');
    expect(recorder.isRecordingActive()).toBe(false);
    expect(fakeTrack.stop).toHaveBeenCalledTimes(1);

    await AudioPersistence.saveAudioAsset(asset);
    const restored = await AudioPersistence.getAudioAsset(asset.id);
    expect(restored).not.toBeNull();
    expect(restored!.id).toBe(asset.id);

    const base = makeBaseProject(3);
    const withRecAsset: Project = {
      ...base,
      mediaAssets: [restored!],
    };
    const withClip = TimelineEngine.insertMediaAssetAsClip(
      withRecAsset,
      restored!,
      'track-a1',
      500
    );

    const mixed = await prepareProjectAudio(withClip, 3, {
      decodeAsset: async () => makeDcSignal(0.35, 1),
    });
    expect(mixed).not.toBeNull();
    expect(mixed!.meters!.tracks['track-a1'].peak).toBeCloseTo(0.35, 3);
  });

  it('11. Garantiza cero fuentes duplicadas (DOM video mute, deduplicación A1/narración y stop previo)', async () => {
    const clipAsset = makeAudioAsset('dup-1', 'Locución Escena', 2);
    const base = makeBaseProject(2);
    const project: Project = {
      ...base,
      mediaAssets: [clipAsset],
      script: {
        ...base.script,
        scenes: [{ ...base.script.scenes[0], narrationAssetId: clipAsset.id }],
      },
      timeline: {
        ...base.timeline!,
        tracks: base.timeline!.tracks.map((t) =>
          t.id === 'track-a1'
            ? {
                ...t,
                clips: [
                  {
                    id: 'clip-a1-sc1',
                    name: 'Escena 1 (Voz)',
                    trackId: 'track-a1',
                    sceneId: 'sc-1',
                    assetId: clipAsset.id,
                    type: 'audio',
                    startMs: 0,
                    durationMs: 2000,
                    offsetMs: 0,
                  },
                ],
              }
            : t
        ),
      },
    };

    const stems = await prepareProjectAudioStems(project, 2, {
      decodeAsset: async () => makeDcSignal(0.25, 2),
    });
    // Si hubiera duplicación sería 0.50 o 0.75; debe ser exactamente 0.25
    expect(stems.buses['track-a1'][0][100]).toBeCloseTo(0.25, 4);

    // Reproducir dos veces seguidas nunca acumula BufferSourceNodes activos
    const engine = AudioEngine.getInstance();
    await engine.prepareProject(project, 2, { decodeAsset: async () => makeDcSignal(0.25, 2) });
    await engine.play(project, 0);
    await engine.play(project, 0);
    expect(engine.getActiveSourceCount()).toBe(1);

    // VideoPlayer / CanvasRenderEngine mantiene siempre muted=true en los elementos <video> DOM
    const createdVideos: Array<{ muted: boolean; addEventListener: () => void; load: () => void }> = [];
    vi.stubGlobal('document', {
      createElement: vi.fn((tag: string) => {
        if (tag === 'video') {
          const v = {
            muted: false,
            playsInline: false,
            preload: '',
            crossOrigin: '',
            src: '',
            addEventListener: vi.fn(),
            load: vi.fn(),
          };
          createdVideos.push(v);
          return v;
        }
        if (tag === 'canvas') {
          return {
            width: 640,
            height: 360,
            getContext: () => ({}),
          };
        }
        return {};
      }),
    });
    const fakeCanvas = {
      width: 640,
      height: 360,
      getContext: () => ({}),
    } as unknown as HTMLCanvasElement;
    const renderEngine = new CanvasRenderEngine(fakeCanvas);
    void renderEngine.preloadVideos([
      { ...base.script.scenes[0], videoUrl: 'blob:test-video.mp4' },
    ]);
    expect(createdVideos.length).toBe(1);
    expect(createdVideos[0].muted).toBe(true);
  });

  it('12. Limitador protege contra clipping sin recorte duro plano y conserva señales suaves intactas', () => {
    // Señal tranquila: debe pasar 100% intacta con ganancia unitaria (sin inflado artificial)
    const quiet = [
      new Float32Array([0.1, -0.25, 0.4, -0.3]),
      new Float32Array([0.1, -0.25, 0.4, -0.3]),
    ];
    const quietBefore = Float32Array.from(quiet[0]);
    applyMasterLimiter(quiet);
    expect(Array.from(quiet[0])).toEqual(Array.from(quietBefore));

    // Transitorio fuerte por encima de 1.0: el limitador lo mantiene < 1.0 con envolvente suave
    const len = 4800;
    const hotCh0 = new Float32Array(len);
    const hotCh1 = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      const wave = 1.6 * Math.sin((2 * Math.PI * 100 * i) / AUDIO_SAMPLE_RATE);
      hotCh0[i] = wave;
      hotCh1[i] = wave;
    }
    applyMasterLimiter([hotCh0, hotCh1]);
    const metrics = measureAudioLevels([hotCh0, hotCh1]);
    expect(metrics.clipped).toBe(false);
    expect(metrics.peak).toBeLessThanOrEqual(0.985);
    expect(metrics.peak).toBeGreaterThan(0.8);

    // Verificar que no hay flat-top hard clipping en 1.0
    const flatAtOne = Array.from(hotCh0).filter((v) => Math.abs(v) >= 0.999).length;
    expect(flatAtOne).toBe(0);
  });

  it('13. Paridad total entre Preview (AudioEngine + AudioMixer) y Export (prepareProjectAudio + WAV)', async () => {
    const voice = makeAudioAsset('p-v', 'Voz', 2);
    const music = makeAudioAsset('p-m', 'Música', 2);
    const sfx = makeAudioAsset('p-s', 'SFX', 1);
    const base = makeBaseProject(2);
    const project: Project = {
      ...base,
      narrationAssetId: voice.id,
      musicAssetId: music.id,
      mediaAssets: [voice, music, sfx],
      script: { ...base.script, scenes: [{ ...base.script.scenes[0], sfxAssetId: sfx.id }] },
    };

    const mixer = new AudioMixer();
    mixer.setTrackVolume('track-a1', 0.9);
    mixer.setTrackVolume('track-a2', 0.35);
    mixer.setTrackMute('track-a3', true);
    mixer.setMasterVolume(0.95);
    mixer.setDuckingEnabled(true);
    mixer.setDuckLevel(0.25);

    const syncedProject = mixer.applyToProject(project);
    const decoder = async (a: MediaAsset) => {
      if (a.id === voice.id) return makeTone(0.35, 440, 2);
      if (a.id === music.id) return makeTone(0.4, 220, 2);
      return makeTone(0.5, 1000, 1);
    };

    // Camino Preview (AudioEngine)
    const engine = AudioEngine.getInstance();
    const { stems, meters: previewMeters } = await engine.prepareProject(syncedProject, 2, {
      decodeAsset: decoder,
    });
    const previewBuffer = mixAudioStems(stems).buffer;

    // Camino Export (prepareProjectAudio + encodeWav)
    const exportPrepared = await prepareProjectAudio(syncedProject, 2, {
      decodeAsset: decoder,
    });
    expect(exportPrepared).not.toBeNull();
    expect(exportPrepared!.meters!.master).toEqual(previewMeters.master);

    const exportL = exportPrepared!.buffer.getChannelData(0);
    const previewL = previewBuffer.getChannelData(0);
    expect(exportL.length).toBe(previewL.length);
    for (let i = 0; i < exportL.length; i += 400) {
      expect(exportL[i]).toBeCloseTo(previewL[i], 6);
    }

    const wav = encodeWav([exportL, exportPrepared!.buffer.getChannelData(1)], AUDIO_SAMPLE_RATE);
    expect(wav.byteLength).toBeGreaterThan(44);
  });
});
