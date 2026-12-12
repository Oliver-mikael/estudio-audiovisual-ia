// Motor unificado de mezcla de audio del proyecto (Preview, Montaje y Exportación).
//
// Unifica en una sola canalización determinista a 48 kHz estéreo:
// - A1: narración global, voces por escena y clips de la pista track-a1.
// - A2: música de fondo (bucle + curva adaptativa con auto-ducking) y track-a2.
// - A3: efectos de sonido por escena y track-a3.
// - Audio original de clips de vídeo (escenas y track-v1 / track-v2) con mute configurable.
// - Ganancias por clip, pista (volumen / Mute / Solo), Master, fades, J/L cuts,
//   medición Peak/RMS y limitador look-ahead real sin recorte duro de muestras.

import { MediaAsset, Project, TimelineClip } from '../types';
import { AudioMeterMetrics, AudioMixTelemetry } from '../types/audio';
import { buildTimeline } from './renderEngine';
import { musicAdaptiveGain } from './musicDynamics';
import { getMediaAssetBlob } from '../services/storage/db';

export const AUDIO_SAMPLE_RATE = 48000;
export const AUDIO_CHANNELS = 2;
/** Alias histórico: la exportación sigue hablando de canales de narración. */
export const NARRATION_SAMPLE_RATE = AUDIO_SAMPLE_RATE;
export const NARRATION_CHANNELS = AUDIO_CHANNELS;

export const TRACK_A1_ID = 'track-a1';
export const TRACK_A2_ID = 'track-a2';
export const TRACK_A3_ID = 'track-a3';
export const VIDEO_AUDIO_TRACK_ID = 'track-video';

/** Ganancia de la música mientras hay narración sonando. */
export const MUSIC_DUCK_LEVEL = 0.3;
export const DEFAULT_MUSIC_VOLUME = 0.6;
export const DEFAULT_SFX_VOLUME = 0.8;
export const DEFAULT_VIDEO_AUDIO_VOLUME = 1.0;

/**
 * RMS de la voz por encima del cual se considera que hay narración activa.
 * Bajo a propósito: una locución con gain staging conservador ronda 0,01–0,03.
 */
export const DUCK_THRESHOLD_RMS = 0.005;
export const DUCK_ATTACK_SECONDS = 0.12;
export const DUCK_RELEASE_SECONDS = 0.4;
const DUCK_WINDOW_SECONDS = 0.01;

export interface DecodedAudioLike {
  numberOfChannels: number;
  length: number;
  sampleRate?: number;
  getChannelData(channel: number): Float32Array;
}

export interface ResolvedAudioMixerState {
  masterVolume: number;
  duckingEnabled: boolean;
  duckLevel: number;
  muteOriginalVideoAudio: boolean;
  tracks: {
    'track-a1': { volume: number; isMuted: boolean; isSolo: boolean };
    'track-a2': { volume: number; isMuted: boolean; isSolo: boolean };
    'track-a3': { volume: number; isMuted: boolean; isSolo: boolean };
    'track-video': { volume: number; isMuted: boolean; isSolo: boolean };
  };
}

export interface AudioBusBuffers {
  'track-a1': AudioBuffer;
  'track-a2': AudioBuffer;
  'track-a3': AudioBuffer;
  'track-video': AudioBuffer;
}

export interface PreparedAudioStems {
  durationSeconds: number;
  frames: number;
  sampleRate: number;
  buses: Record<keyof AudioBusBuffers, Float32Array[]>;
  busBuffers: AudioBusBuffers;
  hasAnyAudio: boolean;
  narrationAsset: MediaAsset | null;
  sceneNarrationAssets: MediaAsset[];
  musicAsset: MediaAsset | null;
  sfxAssets: MediaAsset[];
  videoAudioAssets: MediaAsset[];
  mixerState: ResolvedAudioMixerState;
}

export interface PreparedAudio {
  buffer: AudioBuffer;
  stems?: PreparedAudioStems;
  meters?: AudioMixTelemetry;
  mixerState?: ResolvedAudioMixerState;
  narrationAsset: MediaAsset | null;
  /** Voces TTS/importadas asignadas a escenas concretas. */
  sceneNarrationAssets: MediaAsset[];
  musicAsset: MediaAsset | null;
  sfxAssets: MediaAsset[];
  videoAudioAssets?: MediaAsset[];
}

export interface PrepareAudioOptions {
  /** Sobreescribe el decodificador (útil en tests unitarios con señales sintéticas). */
  decodeAsset?: (asset: MediaAsset) => Promise<DecodedAudioLike | null>;
  /** Estado explícito de mezclador (si no se indica, se resuelve desde `project`). */
  mixerState?: Partial<ResolvedAudioMixerState>;
}

export interface MasterLimiterOptions {
  threshold?: number;
  ceiling?: number;
  lookAheadSeconds?: number;
  releaseSeconds?: number;
  sampleRate?: number;
}

function clampRange(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

function toDb(linear: number): number {
  if (linear <= 1e-7) return -140;
  return Number((20 * Math.log10(linear)).toFixed(2));
}

/** Medición Peak y RMS real sobre canales estéreo o mono. */
export function measureAudioLevels(channels: Float32Array[]): AudioMeterMetrics {
  let peak = 0;
  let sumSquares = 0;
  let sampleCount = 0;

  for (const data of channels) {
    for (let i = 0; i < data.length; i++) {
      const abs = Math.abs(data[i]);
      if (abs > peak) peak = abs;
      sumSquares += data[i] * data[i];
    }
    sampleCount += data.length;
  }

  const rms = sampleCount > 0 ? Math.sqrt(sumSquares / sampleCount) : 0;
  return {
    peak,
    peakDb: toDb(peak),
    rms,
    rmsDb: toDb(rms),
    clipped: peak > 1.0,
  };
}

/**
 * Crea un AudioBuffer compatible con Web Audio API. En entornos sin
 * `OfflineAudioContext` (tests Node/Vitest) devuelve un buffer compatible.
 */
export function createAudioBufferFromChannels(
  channels: Float32Array[],
  sampleRate: number = AUDIO_SAMPLE_RATE
): AudioBuffer {
  const channelCount = Math.max(1, channels.length);
  const frames = Math.max(1, channels[0]?.length ?? 1);

  if (typeof OfflineAudioContext !== 'undefined') {
    const offlineCtx = new OfflineAudioContext(channelCount, frames, sampleRate);
    const buffer = offlineCtx.createBuffer(channelCount, frames, sampleRate);
    channels.forEach((data, ch) => {
      buffer.getChannelData(ch).set(data.subarray(0, frames));
    });
    return buffer;
  }

  const stored = channels.map((data) => new Float32Array(data.subarray(0, frames)));
  return {
    sampleRate,
    length: frames,
    duration: frames / sampleRate,
    numberOfChannels: channelCount,
    getChannelData: (ch: number) => stored[Math.min(ch, stored.length - 1)],
    copyFromChannel: (dest: Float32Array, ch: number, startInChannel = 0) => {
      const src = stored[Math.min(ch, stored.length - 1)];
      dest.set(src.subarray(startInChannel, startInChannel + dest.length));
    },
    copyToChannel: (src: Float32Array, ch: number, startInChannel = 0) => {
      const dst = stored[Math.min(ch, stored.length - 1)];
      dst.set(src, startInChannel);
    },
  } as unknown as AudioBuffer;
}

/** Conjunto de assetIds explícitamente colocados en pistas del timeline. */
function timelineAudioAssetIds(project: Project): Set<string> {
  const ids = new Set<string>();
  for (const track of project.timeline?.tracks ?? []) {
    if (track.type !== 'audio') continue;
    for (const clip of track.clips) {
      if (clip.assetId) ids.add(clip.assetId);
    }
  }
  return ids;
}

/**
 * Devuelve el recurso de audio asignado como narración global.
 * Si no hay asignación explícita, se usa el primer audio de la biblioteca
 * que no sea música, voz de escena, SFX ni un clip suelto del timeline.
 */
export function findNarrationAsset(project: Project): MediaAsset | null {
  const assets = project.mediaAssets ?? [];
  if (project.narrationAssetId) {
    return (
      assets.find((asset) => asset.id === project.narrationAssetId && asset.type === 'audio') ?? null
    );
  }
  const sceneNarrationIds = new Set(
    project.script.scenes
      .map((scene) => scene.narrationAssetId)
      .filter((id): id is string => Boolean(id))
  );
  const sceneSfxIds = new Set(
    project.script.scenes.map((scene) => scene.sfxAssetId).filter((id): id is string => Boolean(id))
  );
  const timelineIds = timelineAudioAssetIds(project);

  return (
    assets.find(
      (asset) =>
        asset.type === 'audio' &&
        asset.id !== project.musicAssetId &&
        !sceneNarrationIds.has(asset.id) &&
        !sceneSfxIds.has(asset.id) &&
        !timelineIds.has(asset.id)
    ) ?? null
  );
}

/** Devuelve el audio marcado como música de fondo, si lo hay. */
export function findMusicAsset(project: Project): MediaAsset | null {
  const assets = project.mediaAssets ?? [];
  if (!project.musicAssetId) return null;
  return assets.find((asset) => asset.id === project.musicAssetId && asset.type === 'audio') ?? null;
}

export interface SceneNarrationSlot {
  sceneId: string;
  asset: MediaAsset;
  /** Segundo absoluto del proyecto en el que empieza la escena. */
  start: number;
  /** Duración de la escena: la voz se recorta a esta ventana. */
  duration: number;
}

/** Audio de narración asignado a una escena concreta, si lo hay. */
export function findSceneNarrationAsset(project: Project, sceneId: string): MediaAsset | null {
  const scene = project.script.scenes.find((item) => item.id === sceneId);
  if (!scene?.narrationAssetId) return null;
  return (
    (project.mediaAssets ?? []).find(
      (asset) => asset.id === scene.narrationAssetId && asset.type === 'audio'
    ) ?? null
  );
}

/**
 * Narraciones por escena con su posición exacta en la línea de tiempo.
 */
export function sceneNarrationSlots(project: Project): SceneNarrationSlot[] {
  return buildTimeline(project).flatMap((entry) => {
    const asset = findSceneNarrationAsset(project, entry.scene.id);
    if (!asset) return [];
    return [{ sceneId: entry.scene.id, asset, start: entry.start, duration: entry.duration }];
  });
}

export function findSfxAsset(project: Project, sceneId: string): MediaAsset | null {
  const scene = project.script.scenes.find((item) => item.id === sceneId);
  if (!scene?.sfxAssetId) return null;
  return (
    (project.mediaAssets ?? []).find(
      (asset) => asset.id === scene.sfxAssetId && asset.type === 'audio'
    ) ?? null
  );
}

export function findSceneVideoAsset(project: Project, sceneId: string): MediaAsset | null {
  const scene = project.script.scenes.find((item) => item.id === sceneId);
  if (!scene) return null;
  const assets = project.mediaAssets ?? [];
  if (scene.videoAssetId) {
    const found = assets.find((a) => a.id === scene.videoAssetId && a.type === 'video');
    if (found) return found;
  }
  if (scene.videoUrl) {
    const byUrl = assets.find((a) => a.url === scene.videoUrl && a.type === 'video');
    if (byUrl) return byUrl;
    return {
      id: `scene-video-${scene.id}`,
      name: `${scene.title} (Vídeo)`,
      type: 'video',
      url: scene.videoUrl,
      mimeType: 'video/mp4',
      sizeBytes: 0,
      license: 'Proyecto',
      provenance: 'Escena',
      createdAt: 0,
    };
  }
  return null;
}

/** true si el proyecto tiene cualquier audio (global, por escena, música, SFX, pistas o vídeo). */
export function projectHasAudio(project: Project): boolean {
  if (findNarrationAsset(project) || findMusicAsset(project)) return true;
  if (sceneNarrationSlots(project).length > 0) return true;
  if (project.script.scenes.some((scene) => Boolean(scene.sfxAssetId))) return true;
  if (
    project.script.scenes.some(
      (scene) => !scene.muteOriginalAudio && Boolean(scene.videoAssetId || scene.videoUrl)
    )
  ) {
    return true;
  }
  return (project.timeline?.tracks ?? []).some((track) =>
    track.clips.some((clip) => Boolean(clip.assetId) && (track.type === 'audio' || clip.type === 'video'))
  );
}

/** Volumen general de la música (0 a 1), guardado en los ajustes del proyecto. */
export function musicVolumeFor(project: Project): number {
  const volume = project.settings.musicVolume ?? DEFAULT_MUSIC_VOLUME;
  if (!Number.isFinite(volume)) return DEFAULT_MUSIC_VOLUME;
  return Math.max(0, Math.min(1, volume));
}

/**
 * Resuelve la configuración única y coherente de mezcla combinando
 * `project.settings.audioMixer`, `project.settings.musicVolume` y `project.timeline.tracks`.
 */
export function resolveAudioMixerState(
  project: Project,
  override?: Partial<ResolvedAudioMixerState>
): ResolvedAudioMixerState {
  const saved = project.settings.audioMixer ?? {};
  const timelineTracks = project.timeline?.tracks ?? [];
  const timelineTrackMute = (trackId: string): boolean | undefined => {
    const found = timelineTracks.find((t) => t.id === trackId);
    return found ? found.isMuted : undefined;
  };

  const defaultA2Vol =
    saved.trackVolumes?.[TRACK_A2_ID] ??
    (project.settings.musicVolume !== undefined
      ? clampRange(project.settings.musicVolume, 0, 1.5, DEFAULT_MUSIC_VOLUME)
      : DEFAULT_MUSIC_VOLUME);

  const base: ResolvedAudioMixerState = {
    masterVolume: clampRange(saved.masterVolume, 0, 1.5, 1.0),
    duckingEnabled: saved.duckingEnabled !== false,
    duckLevel: clampRange(saved.duckLevel, 0.05, 1.0, MUSIC_DUCK_LEVEL),
    muteOriginalVideoAudio: Boolean(saved.muteOriginalVideoAudio),
    tracks: {
      'track-a1': {
        volume: clampRange(saved.trackVolumes?.[TRACK_A1_ID], 0, 1.5, 1.0),
        isMuted: saved.trackMutes?.[TRACK_A1_ID] ?? timelineTrackMute(TRACK_A1_ID) ?? false,
        isSolo: saved.trackSolos?.[TRACK_A1_ID] ?? false,
      },
      'track-a2': {
        volume: clampRange(defaultA2Vol, 0, 1.5, DEFAULT_MUSIC_VOLUME),
        isMuted: saved.trackMutes?.[TRACK_A2_ID] ?? timelineTrackMute(TRACK_A2_ID) ?? false,
        isSolo: saved.trackSolos?.[TRACK_A2_ID] ?? false,
      },
      'track-a3': {
        volume: clampRange(saved.trackVolumes?.[TRACK_A3_ID], 0, 1.5, 1.0),
        isMuted: saved.trackMutes?.[TRACK_A3_ID] ?? timelineTrackMute(TRACK_A3_ID) ?? false,
        isSolo: saved.trackSolos?.[TRACK_A3_ID] ?? false,
      },
      'track-video': {
        volume: clampRange(
          saved.trackVolumes?.[VIDEO_AUDIO_TRACK_ID],
          0,
          1.5,
          DEFAULT_VIDEO_AUDIO_VOLUME
        ),
        isMuted:
          Boolean(saved.muteOriginalVideoAudio) ||
          Boolean(saved.trackMutes?.[VIDEO_AUDIO_TRACK_ID]),
        isSolo: saved.trackSolos?.[VIDEO_AUDIO_TRACK_ID] ?? false,
      },
    },
  };

  if (!override) return base;

  return {
    masterVolume:
      override.masterVolume !== undefined
        ? clampRange(override.masterVolume, 0, 1.5, base.masterVolume)
        : base.masterVolume,
    duckingEnabled: override.duckingEnabled ?? base.duckingEnabled,
    duckLevel:
      override.duckLevel !== undefined
        ? clampRange(override.duckLevel, 0.05, 1.0, base.duckLevel)
        : base.duckLevel,
    muteOriginalVideoAudio: override.muteOriginalVideoAudio ?? base.muteOriginalVideoAudio,
    tracks: {
      'track-a1': { ...base.tracks['track-a1'], ...(override.tracks?.['track-a1'] ?? {}) },
      'track-a2': { ...base.tracks['track-a2'], ...(override.tracks?.['track-a2'] ?? {}) },
      'track-a3': { ...base.tracks['track-a3'], ...(override.tracks?.['track-a3'] ?? {}) },
      'track-video': {
        ...base.tracks['track-video'],
        ...(override.tracks?.['track-video'] ?? {}),
        isMuted:
          (override.muteOriginalVideoAudio ?? base.muteOriginalVideoAudio) ||
          (override.tracks?.['track-video']?.isMuted ?? base.tracks['track-video'].isMuted),
      },
    },
  };
}

/** Calcula la ganancia efectiva final por pista aplicando Mute y Solo (prioridad Solo). */
export function computeEffectiveTrackGains(
  state: ResolvedAudioMixerState
): Record<keyof AudioBusBuffers, number> {
  const entries = Object.entries(state.tracks) as Array<
    [keyof AudioBusBuffers, { volume: number; isMuted: boolean; isSolo: boolean }]
  >;
  const anySolo = entries.some(([, cfg]) => cfg.isSolo);

  const result = {} as Record<keyof AudioBusBuffers, number>;
  for (const [id, cfg] of entries) {
    if (cfg.isMuted || (anySolo && !cfg.isSolo)) {
      result[id] = 0;
    } else {
      result[id] = cfg.volume;
    }
  }
  return result;
}

/**
 * Ajusta el audio decodificado al número exacto de cuadros del proyecto:
 * recorta si es más largo y rellena con silencio si es más corto.
 * Devuelve siempre AUDIO_CHANNELS canales, duplicando el mono si hace falta.
 */
export function fitNarrationChannels(
  decoded: DecodedAudioLike,
  targetFrames: number
): Float32Array[] {
  const frames = Math.max(1, Math.round(targetFrames));
  const sourceChannels = Math.max(1, decoded.numberOfChannels);

  return Array.from({ length: AUDIO_CHANNELS }, (_, channel) => {
    const source = decoded.getChannelData(Math.min(channel, sourceChannels - 1));
    const fitted = new Float32Array(frames);
    fitted.set(source.subarray(0, Math.min(source.length, frames)));
    return fitted;
  });
}

/** Repite el audio en bucle hasta llenar exactamente `targetFrames`. */
export function loopChannels(decoded: DecodedAudioLike, targetFrames: number): Float32Array[] {
  const frames = Math.max(1, Math.round(targetFrames));
  const sourceChannels = Math.max(1, decoded.numberOfChannels);

  return Array.from({ length: AUDIO_CHANNELS }, (_, channel) => {
    const source = decoded.getChannelData(Math.min(channel, sourceChannels - 1));
    const looped = new Float32Array(frames);
    if (source.length === 0) return looped;
    for (let offset = 0; offset < frames; offset += source.length) {
      looped.set(source.subarray(0, Math.min(source.length, frames - offset)), offset);
    }
    return looped;
  });
}

/** Mezcla mono de los canales, para calcular la envolvente de la voz. */
export function monoMix(channels: Float32Array[], frames: number): Float32Array {
  const mono = new Float32Array(frames);
  const channelCount = Math.max(1, channels.length);
  channels.forEach((data) => {
    const length = Math.min(frames, data.length);
    for (let index = 0; index < length; index++) mono[index] += data[index] / channelCount;
  });
  return mono;
}

export interface DuckOptions {
  duckLevel: number;
  thresholdRms: number;
  attackSeconds: number;
  releaseSeconds: number;
  sampleRate: number;
  windowSeconds: number;
}

export const DEFAULT_DUCK_OPTIONS: DuckOptions = {
  duckLevel: MUSIC_DUCK_LEVEL,
  thresholdRms: DUCK_THRESHOLD_RMS,
  attackSeconds: DUCK_ATTACK_SECONDS,
  releaseSeconds: DUCK_RELEASE_SECONDS,
  sampleRate: AUDIO_SAMPLE_RATE,
  windowSeconds: DUCK_WINDOW_SECONDS,
};

/**
 * Ganancia de la música muestra a muestra: 1 sin voz, `duckLevel` con voz.
 * Sin narración devuelve todo unos (nunca hay ducking sin voz).
 */
export function duckGainEnvelope(
  voice: Float32Array | null,
  frames: number,
  options: Partial<DuckOptions> = {}
): Float32Array {
  const settings: DuckOptions = { ...DEFAULT_DUCK_OPTIONS, ...options };
  const total = Math.max(1, Math.round(frames));
  const gains = new Float32Array(total);
  if (!voice || voice.length === 0) {
    gains.fill(1);
    return gains;
  }

  const windowFrames = Math.max(1, Math.round(settings.sampleRate * settings.windowSeconds));
  const windowCount = Math.ceil(total / windowFrames);
  const attackAlpha = 1 - Math.exp(-settings.windowSeconds / Math.max(0.001, settings.attackSeconds));
  const releaseAlpha = 1 - Math.exp(-settings.windowSeconds / Math.max(0.001, settings.releaseSeconds));

  const windowGains = new Float32Array(windowCount);
  let current = 1;
  for (let windowIndex = 0; windowIndex < windowCount; windowIndex++) {
    const start = windowIndex * windowFrames;
    const end = Math.min(total, start + windowFrames);

    let sumSquares = 0;
    for (let index = start; index < end; index++) sumSquares += voice[index] * voice[index];
    const rms = end > start ? Math.sqrt(sumSquares / (end - start)) : 0;

    const target = rms > settings.thresholdRms ? settings.duckLevel : 1;
    const alpha = target < current ? attackAlpha : releaseAlpha;
    current += (target - current) * alpha;
    windowGains[windowIndex] = current;
  }

  for (let windowIndex = 0; windowIndex < windowCount; windowIndex++) {
    const start = windowIndex * windowFrames;
    const end = Math.min(total, start + windowFrames);
    const from = windowIndex === 0 ? 1 : windowGains[windowIndex - 1];
    const to = windowGains[windowIndex];
    for (let index = start; index < end; index++) {
      const t = (index - start) / Math.max(1, end - start);
      gains[index] = from + (to - from) * t;
    }
  }

  return gains;
}

export interface ClipAudioWindow {
  startSeconds: number;
  durationSeconds: number;
  sourceOffsetSeconds: number;
}

/**
 * Calcula la ventana temporal de audio de un clip aplicando `offsetMs`,
 * `jCutMs` (pre-roll antes del corte visual) y `lCutMs` (cola después del corte visual).
 */
export function computeClipAudioWindow(
  clip: Pick<TimelineClip, 'startMs' | 'durationMs' | 'offsetMs' | 'jCutMs' | 'lCutMs'>,
  projectDurationSeconds?: number
): ClipAudioWindow {
  const startMs = Math.max(0, clip.startMs || 0);
  const durationMs = Math.max(0, clip.durationMs || 0);
  const offsetMs = Math.max(0, clip.offsetMs || 0);
  const jCutMs = Math.max(0, clip.jCutMs || 0);
  const lCutMs = Math.max(0, clip.lCutMs || 0);

  const actualPreRollMs = Math.min(startMs, jCutMs);
  const audioStartMs = startMs - actualPreRollMs;
  const sourceOffsetMs = offsetMs >= actualPreRollMs ? offsetMs - actualPreRollMs : 0;
  let audioDurationMs = durationMs + actualPreRollMs + lCutMs;

  if (projectDurationSeconds !== undefined && Number.isFinite(projectDurationSeconds)) {
    const maxAllowedMs = Math.max(0, projectDurationSeconds * 1000 - audioStartMs);
    audioDurationMs = Math.min(audioDurationMs, maxAllowedMs);
  }

  return {
    startSeconds: audioStartMs / 1000,
    durationSeconds: audioDurationMs / 1000,
    sourceOffsetSeconds: sourceOffsetMs / 1000,
  };
}

/** Ganancia de fade-in y fade-out suave (curva coseno elevada) para una muestra del clip. */
export function clipFadeGain(
  index: number,
  clipFrames: number,
  fadeInFrames: number,
  fadeOutFrames: number
): number {
  let gain = 1;
  if (fadeInFrames > 0 && index < fadeInFrames) {
    const t = Math.max(0, Math.min(1, index / fadeInFrames));
    gain *= 0.5 - 0.5 * Math.cos(Math.PI * t);
  }
  const remaining = clipFrames - 1 - index;
  if (fadeOutFrames > 0 && remaining < fadeOutFrames) {
    const t = Math.max(0, Math.min(1, remaining / fadeOutFrames));
    gain *= 0.5 - 0.5 * Math.cos(Math.PI * t);
  }
  return gain;
}

/**
 * Limitador look-ahead real con codo suave y protección contra clipping.
 * - Señales por debajo del umbral (`threshold`) pasan intactas con ganancia 1.0
 *   (sin amplificación artificial ni alteración destructiva).
 * - Picos que exceden `ceiling` se atenúan mediante envolvente anticipada y
 *   liberación suave sin producir recorte plano (hard clipping).
 */
export function applyMasterLimiter(
  channels: Float32Array[],
  options: MasterLimiterOptions = {}
): void {
  const frames = channels.reduce((max, c) => Math.max(max, c.length), 0);
  if (frames === 0 || channels.length === 0) return;

  const sampleRate = options.sampleRate ?? AUDIO_SAMPLE_RATE;
  const threshold = clampRange(options.threshold, 0.5, 0.99, 0.89);
  const ceiling = clampRange(options.ceiling, threshold + 0.01, 0.999, 0.98);
  const lookAheadFrames = Math.max(1, Math.round((options.lookAheadSeconds ?? 0.005) * sampleRate));
  const releaseAlpha = 1 - Math.exp(-1 / Math.max(1, (options.releaseSeconds ?? 0.08) * sampleRate));
  const attackAlpha = 1 - Math.exp(-1 / Math.max(1, lookAheadFrames * 0.25));

  // Paso 1: comprobar si algún pico supera el umbral; si no, ganancia unitaria 1.0.
  let globalPeak = 0;
  for (let i = 0; i < frames; i++) {
    for (let ch = 0; ch < channels.length; ch++) {
      const abs = Math.abs(channels[ch][i] ?? 0);
      if (abs > globalPeak) globalPeak = abs;
    }
  }
  if (globalPeak <= threshold) return;

  // Paso 2: envolvente de pico máximo en ventana look-ahead para anticipar transitorios.
  let currentGain = 1.0;
  for (let i = 0; i < frames; i++) {
    let windowPeak = 0;
    const end = Math.min(frames, i + lookAheadFrames);
    for (let k = i; k < end; k++) {
      for (let ch = 0; ch < channels.length; ch++) {
        const abs = Math.abs(channels[ch][k] ?? 0);
        if (abs > windowPeak) windowPeak = abs;
      }
    }

    let samplePeak = 0;
    for (let ch = 0; ch < channels.length; ch++) {
      const abs = Math.abs(channels[ch][i] ?? 0);
      if (abs > samplePeak) samplePeak = abs;
    }

    let desiredGain = 1.0;
    if (windowPeak > threshold) {
      // Compresión suave entre threshold y ceiling, techo estricto en ceiling.
      const excess = windowPeak - threshold;
      const maxExcess = ceiling - threshold;
      const targetOutput =
        windowPeak <= ceiling
          ? threshold + (excess / (1 + excess / Math.max(0.01, maxExcess))) * 0.85
          : ceiling;
      desiredGain = Math.min(1.0, targetOutput / windowPeak);
    }

    const alpha = desiredGain < currentGain ? attackAlpha : releaseAlpha;
    currentGain += (desiredGain - currentGain) * alpha;

    // Protección estricta ante transitorios instantáneos: nunca superar el techo.
    const hardLimitGain = samplePeak > ceiling ? ceiling / samplePeak : 1.0;
    const effectiveGain = Math.min(currentGain, hardLimitGain);
    if (effectiveGain < currentGain) currentGain = effectiveGain;

    for (let ch = 0; ch < channels.length; ch++) {
      if (i < channels[ch].length) {
        channels[ch][i] *= effectiveGain;
      }
    }
  }
}

function mixDecodedSegmentIntoBus(
  bus: Float32Array[],
  decoded: DecodedAudioLike,
  options: {
    startSeconds: number;
    durationSeconds: number;
    sourceOffsetSeconds: number;
    gain: number;
    speed?: number;
    fadeInSeconds?: number;
    fadeOutSeconds?: number;
    totalFrames: number;
    loop?: boolean;
  }
): void {
  const {
    startSeconds,
    durationSeconds,
    sourceOffsetSeconds,
    gain,
    speed = 1.0,
    fadeInSeconds = 0,
    fadeOutSeconds = 0,
    totalFrames,
    loop = false,
  } = options;

  if (gain <= 0 || durationSeconds <= 0) return;

  const sourceRate = decoded.sampleRate ?? AUDIO_SAMPLE_RATE;
  const startFrame = Math.max(0, Math.round(startSeconds * AUDIO_SAMPLE_RATE));
  const clipFrames = Math.max(
    0,
    Math.min(Math.round(durationSeconds * AUDIO_SAMPLE_RATE), totalFrames - startFrame)
  );
  if (clipFrames <= 0) return;

  const sourceChannels = Math.max(1, decoded.numberOfChannels);
  const effectiveSpeed = Math.max(0.25, Math.min(4.0, speed || 1.0));
  const stepPerOutputFrame = (sourceRate / AUDIO_SAMPLE_RATE) * effectiveSpeed;
  const sourceStartSample = Math.max(0, sourceOffsetSeconds * sourceRate);

  const maxFadeFrames = Math.floor(clipFrames / 2);
  const fadeInFrames = Math.min(
    maxFadeFrames,
    Math.max(0, Math.round(Math.max(0, fadeInSeconds) * AUDIO_SAMPLE_RATE))
  );
  const fadeOutFrames = Math.min(
    maxFadeFrames,
    Math.max(0, Math.round(Math.max(0, fadeOutSeconds) * AUDIO_SAMPLE_RATE))
  );

  for (let channel = 0; channel < AUDIO_CHANNELS; channel++) {
    const source = decoded.getChannelData(Math.min(channel, sourceChannels - 1));
    const target = bus[channel];
    if (source.length === 0) continue;

    for (let i = 0; i < clipFrames; i++) {
      let srcPos = sourceStartSample + i * stepPerOutputFrame;
      if (loop) {
        srcPos = srcPos % source.length;
      } else if (srcPos >= source.length) {
        break;
      }

      const idx0 = Math.floor(srcPos);
      const frac = srcPos - idx0;
      const s0 = source[idx0] ?? 0;
      const idx1 = loop ? (idx0 + 1) % source.length : Math.min(source.length - 1, idx0 + 1);
      const s1 = source[idx1] ?? s0;
      const sample = s0 + (s1 - s0) * frac;

      const env = clipFadeGain(i, clipFrames, fadeInFrames, fadeOutFrames);
      target[startFrame + i] += sample * gain * env;
    }
  }
}

async function readAssetBlob(asset: MediaAsset): Promise<Blob> {
  if (asset.fileBlob) return asset.fileBlob;
  if (asset.id && typeof indexedDB !== 'undefined') {
    const stored = await getMediaAssetBlob(asset.id).catch(() => null);
    if (stored?.fileBlob) return stored.fileBlob;
  }
  if (!asset.url) {
    throw new Error(`No hay archivo o URL disponible para "${asset.name}".`);
  }
  const response = await fetch(asset.url);
  if (!response.ok) {
    throw new Error(`No se pudo leer el archivo de audio "${asset.name}".`);
  }
  return response.blob();
}

async function defaultDecodeAsset(asset: MediaAsset): Promise<DecodedAudioLike | null> {
  if (typeof OfflineAudioContext === 'undefined') {
    throw new Error(`No se pudo decodificar "${asset.name}": OfflineAudioContext no disponible.`);
  }
  const blob = await readAssetBlob(asset);
  const encoded = await blob.arrayBuffer();
  const offlineCtx = new OfflineAudioContext(AUDIO_CHANNELS, 1, AUDIO_SAMPLE_RATE);
  try {
    return await offlineCtx.decodeAudioData(encoded);
  } catch {
    if (asset.type === 'video') {
      // Un vídeo sin pista de audio o sin códec de audio decodificable no debe fallar el render.
      return null;
    }
    throw new Error(`No se pudo decodificar "${asset.name}". Importa el audio en MP3 o WAV.`);
  }
}

/**
 * Construye los 4 buses de audio independientes (A1, A2, A3, Video Original)
 * con sincronización exacta, offsets, fades, J/L cuts y auto-ducking, antes de
 * aplicar faders de pista, Mute/Solo, Master y Limitador.
 *
 * Tanto el reproductor en vivo (`AudioEngine`) como la exportación (`VideoExporter`,
 * `audioExport`) consumen exactamente esta misma función.
 */
export async function prepareProjectAudioStems(
  project: Project,
  durationSeconds: number,
  options: PrepareAudioOptions = {}
): Promise<PreparedAudioStems> {
  const frames = Math.max(1, Math.ceil(Math.max(0.05, durationSeconds) * AUDIO_SAMPLE_RATE));
  const mixerState = resolveAudioMixerState(project, options.mixerState);
  const decoder = options.decodeAsset ?? defaultDecodeAsset;

  const buses: Record<keyof AudioBusBuffers, Float32Array[]> = {
    'track-a1': [new Float32Array(frames), new Float32Array(frames)],
    'track-a2': [new Float32Array(frames), new Float32Array(frames)],
    'track-a3': [new Float32Array(frames), new Float32Array(frames)],
    'track-video': [new Float32Array(frames), new Float32Array(frames)],
  };

  const assets = project.mediaAssets ?? [];
  const assetById = new Map(assets.map((a) => [a.id, a]));
  const decodedCache = new Map<string, DecodedAudioLike | null>();
  const getDecoded = async (asset: MediaAsset): Promise<DecodedAudioLike | null> => {
    const cacheKey = `${asset.id}:${asset.sizeBytes}:${asset.url}`;
    if (decodedCache.has(cacheKey)) return decodedCache.get(cacheKey) ?? null;
    const decoded = await decoder(asset);
    decodedCache.set(cacheKey, decoded);
    return decoded;
  };

  const tracks = project.timeline?.tracks ?? [];
  const a1Track = tracks.find((t) => t.id === TRACK_A1_ID);
  const a2Track = tracks.find((t) => t.id === TRACK_A2_ID);
  const a3Track = tracks.find((t) => t.id === TRACK_A3_ID);
  const v1Track = tracks.find((t) => t.id === 'track-v1');
  const v2Track = tracks.find((t) => t.id === 'track-v2');

  let hasAnyAudio = false;

  // -------------------------------------------------------------------------
  // 1. BUS A1: Narración global, voces por escena y clips explícitos en A1
  // -------------------------------------------------------------------------
  const a1ExplicitClips = (a1Track?.clips ?? []).filter(
    (clip) => Boolean(clip.assetId) && !clip.isMuted
  );
  const a1ClipKeys = new Set(
    a1ExplicitClips.map((c) => `${c.sceneId ?? ''}:${c.assetId ?? ''}`)
  );
  const a1AssetIds = new Set(a1ExplicitClips.map((c) => c.assetId!));

  for (const clip of a1ExplicitClips) {
    const asset = clip.assetId ? assetById.get(clip.assetId) : undefined;
    if (!asset || asset.type !== 'audio') continue;
    const decoded = await getDecoded(asset);
    if (!decoded) continue;

    const win = computeClipAudioWindow(clip, durationSeconds);
    mixDecodedSegmentIntoBus(buses['track-a1'], decoded, {
      startSeconds: win.startSeconds,
      durationSeconds: win.durationSeconds,
      sourceOffsetSeconds: win.sourceOffsetSeconds,
      gain: clampRange(clip.volume, 0, 2, 1),
      speed: clip.speed ?? 1,
      fadeInSeconds: clip.fadeInSeconds ?? 0,
      fadeOutSeconds: clip.fadeOutSeconds ?? 0,
      totalFrames: frames,
    });
    hasAnyAudio = true;
  }

  const sceneNarrations = sceneNarrationSlots(project);
  const mixedSceneNarrations: MediaAsset[] = [];

  for (const slot of sceneNarrations) {
    // Deduplicación: si ya existe un clip explícito en A1 para esta escena y asset, no duplicar.
    if (a1ClipKeys.has(`${slot.sceneId}:${slot.asset.id}`)) {
      mixedSceneNarrations.push(slot.asset);
      continue;
    }
    const decoded = await getDecoded(slot.asset);
    if (!decoded) continue;

    mixDecodedSegmentIntoBus(buses['track-a1'], decoded, {
      startSeconds: slot.start,
      durationSeconds: slot.duration,
      sourceOffsetSeconds: 0,
      gain: 1.0,
      totalFrames: frames,
    });
    mixedSceneNarrations.push(slot.asset);
    hasAnyAudio = true;
  }

  const narrationAsset = findNarrationAsset(project);
  if (
    narrationAsset &&
    sceneNarrations.length === 0 &&
    !a1AssetIds.has(narrationAsset.id)
  ) {
    const decoded = await getDecoded(narrationAsset);
    if (decoded) {
      const fitted = fitNarrationChannels(decoded, frames);
      for (let ch = 0; ch < AUDIO_CHANNELS; ch++) {
        for (let i = 0; i < frames; i++) buses['track-a1'][ch][i] += fitted[ch][i];
      }
      hasAnyAudio = true;
    }
  }

  // -------------------------------------------------------------------------
  // 2. BUS A2: Música de fondo + clips explícitos en A2 + Auto-Ducking
  // -------------------------------------------------------------------------
  const a2ExplicitClips = (a2Track?.clips ?? []).filter(
    (clip) => Boolean(clip.assetId) && !clip.isMuted
  );
  const a2AssetIds = new Set(a2ExplicitClips.map((c) => c.assetId!));
  let hasMusicBusAudio = false;

  for (const clip of a2ExplicitClips) {
    const asset = clip.assetId ? assetById.get(clip.assetId) : undefined;
    if (!asset || asset.type !== 'audio') continue;
    const decoded = await getDecoded(asset);
    if (!decoded) continue;

    const win = computeClipAudioWindow(clip, durationSeconds);
    mixDecodedSegmentIntoBus(buses['track-a2'], decoded, {
      startSeconds: win.startSeconds,
      durationSeconds: win.durationSeconds,
      sourceOffsetSeconds: win.sourceOffsetSeconds,
      gain: clampRange(clip.volume, 0, 2, 1),
      speed: clip.speed ?? 1,
      fadeInSeconds: clip.fadeInSeconds ?? 0,
      fadeOutSeconds: clip.fadeOutSeconds ?? 0,
      totalFrames: frames,
    });
    hasMusicBusAudio = true;
    hasAnyAudio = true;
  }

  const musicAsset = findMusicAsset(project);
  if (musicAsset && !a2AssetIds.has(musicAsset.id)) {
    const decoded = await getDecoded(musicAsset);
    if (decoded) {
      const looped = loopChannels(decoded, frames);
      for (let ch = 0; ch < AUDIO_CHANNELS; ch++) {
        for (let i = 0; i < frames; i++) buses['track-a2'][ch][i] += looped[ch][i];
      }
      hasMusicBusAudio = true;
      hasAnyAudio = true;
    }
  }

  if (hasMusicBusAudio) {
    const hasVoiceSignal = buses['track-a1'].some((ch) => ch.some((v) => v !== 0));
    const voiceMono = hasVoiceSignal ? monoMix(buses['track-a1'], frames) : null;
    const musicGain = musicAdaptiveGain(voiceMono, frames, durationSeconds, {
      duckingEnabled: mixerState.duckingEnabled,
      duckLevel: mixerState.duckLevel,
    });
    for (let ch = 0; ch < AUDIO_CHANNELS; ch++) {
      const data = buses['track-a2'][ch];
      for (let i = 0; i < frames; i++) data[i] *= musicGain[i];
    }
  }

  // -------------------------------------------------------------------------
  // 3. BUS A3: Efectos sonoros (SFX por escena y track-a3)
  // -------------------------------------------------------------------------
  const a3ExplicitClips = (a3Track?.clips ?? []).filter(
    (clip) => Boolean(clip.assetId) && !clip.isMuted
  );
  const a3ClipKeys = new Set(a3ExplicitClips.map((c) => `${c.sceneId ?? ''}:${c.assetId ?? ''}`));
  const mixedSfxAssets: MediaAsset[] = [];

  for (const clip of a3ExplicitClips) {
    const asset = clip.assetId ? assetById.get(clip.assetId) : undefined;
    if (!asset || asset.type !== 'audio') continue;
    const decoded = await getDecoded(asset);
    if (!decoded) continue;

    const win = computeClipAudioWindow(clip, durationSeconds);
    mixDecodedSegmentIntoBus(buses['track-a3'], decoded, {
      startSeconds: win.startSeconds,
      durationSeconds: win.durationSeconds,
      sourceOffsetSeconds: win.sourceOffsetSeconds,
      gain: clampRange(clip.volume, 0, 2, DEFAULT_SFX_VOLUME),
      speed: clip.speed ?? 1,
      fadeInSeconds: clip.fadeInSeconds ?? 0,
      fadeOutSeconds: clip.fadeOutSeconds ?? 0,
      totalFrames: frames,
    });
    mixedSfxAssets.push(asset);
    hasAnyAudio = true;
  }

  const timeline = buildTimeline(project);
  for (const entry of timeline) {
    const sfxAsset = findSfxAsset(project, entry.scene.id);
    if (!sfxAsset) continue;
    if (a3ClipKeys.has(`${entry.scene.id}:${sfxAsset.id}`)) {
      mixedSfxAssets.push(sfxAsset);
      continue;
    }
    const decoded = await getDecoded(sfxAsset);
    if (!decoded) continue;

    mixDecodedSegmentIntoBus(buses['track-a3'], decoded, {
      startSeconds: entry.start,
      durationSeconds: Math.max(0, durationSeconds - entry.start),
      sourceOffsetSeconds: 0,
      gain: DEFAULT_SFX_VOLUME,
      totalFrames: frames,
    });
    mixedSfxAssets.push(sfxAsset);
    hasAnyAudio = true;
  }

  // -------------------------------------------------------------------------
  // 4. BUS VIDEO: Audio original de clips de vídeo (escenas, track-v1, track-v2)
  // -------------------------------------------------------------------------
  const videoAudioAssets: MediaAsset[] = [];
  const coveredSceneIds = new Set<string>();

  const processVideoClip = async (clip: TimelineClip) => {
    if (clip.isMuted || clip.muteOriginalAudio) {
      if (clip.sceneId) coveredSceneIds.add(clip.sceneId);
      return;
    }
    const linkedScene = clip.sceneId
      ? project.script.scenes.find((s) => s.id === clip.sceneId)
      : undefined;
    if (linkedScene?.muteOriginalAudio) {
      coveredSceneIds.add(linkedScene.id);
      return;
    }

    let asset: MediaAsset | null = null;
    if (clip.assetId) {
      const candidate = assetById.get(clip.assetId);
      if (candidate?.type === 'video') asset = candidate;
    }
    if (!asset && linkedScene) {
      asset = findSceneVideoAsset(project, linkedScene.id);
    }
    if (!asset) return;

    if (linkedScene) coveredSceneIds.add(linkedScene.id);
    const decoded = await getDecoded(asset);
    if (!decoded) return;

    const win = computeClipAudioWindow(clip, durationSeconds);
    const sceneVol = linkedScene?.videoVolume ?? 1.0;
    const clipVol = clip.volume !== undefined ? clip.volume : 1.0;
    mixDecodedSegmentIntoBus(buses['track-video'], decoded, {
      startSeconds: win.startSeconds,
      durationSeconds: win.durationSeconds,
      sourceOffsetSeconds: win.sourceOffsetSeconds,
      gain: clampRange(clipVol * sceneVol, 0, 2, 1.0),
      speed: clip.speed ?? 1,
      fadeInSeconds: clip.fadeInSeconds ?? 0,
      fadeOutSeconds: clip.fadeOutSeconds ?? 0,
      totalFrames: frames,
      loop: Boolean(linkedScene && !clip.assetId),
    });
    videoAudioAssets.push(asset);
    hasAnyAudio = true;
  };

  for (const clip of v1Track?.clips ?? []) {
    await processVideoClip(clip);
  }
  for (const clip of v2Track?.clips ?? []) {
    if (clip.type === 'video' || clip.assetId) {
      await processVideoClip(clip);
    }
  }

  for (const entry of timeline) {
    if (coveredSceneIds.has(entry.scene.id)) continue;
    if (entry.scene.muteOriginalAudio) continue;
    const asset = findSceneVideoAsset(project, entry.scene.id);
    if (!asset) continue;
    const decoded = await getDecoded(asset);
    if (!decoded) continue;

    mixDecodedSegmentIntoBus(buses['track-video'], decoded, {
      startSeconds: entry.start,
      durationSeconds: entry.duration,
      sourceOffsetSeconds: 0,
      gain: clampRange(entry.scene.videoVolume, 0, 2, 1.0),
      totalFrames: frames,
      loop: true,
    });
    videoAudioAssets.push(asset);
    hasAnyAudio = true;
  }

  const busBuffers: AudioBusBuffers = {
    'track-a1': createAudioBufferFromChannels(buses['track-a1'], AUDIO_SAMPLE_RATE),
    'track-a2': createAudioBufferFromChannels(buses['track-a2'], AUDIO_SAMPLE_RATE),
    'track-a3': createAudioBufferFromChannels(buses['track-a3'], AUDIO_SAMPLE_RATE),
    'track-video': createAudioBufferFromChannels(buses['track-video'], AUDIO_SAMPLE_RATE),
  };

  const uniqueSceneNarrations = Array.from(
    new Map(mixedSceneNarrations.map((asset) => [asset.id, asset])).values()
  );

  return {
    durationSeconds,
    frames,
    sampleRate: AUDIO_SAMPLE_RATE,
    buses,
    busBuffers,
    hasAnyAudio,
    narrationAsset,
    sceneNarrationAssets: uniqueSceneNarrations,
    musicAsset,
    sfxAssets: mixedSfxAssets,
    videoAudioAssets,
    mixerState,
  };
}

/**
 * Mezcla los 4 buses aplicando Mute, Solo, ganancia por pista, volumen Master,
 * limitador look-ahead real y medición Peak/RMS.
 */
export function mixAudioStems(
  stems: PreparedAudioStems,
  mixerOverride?: Partial<ResolvedAudioMixerState>
): { buffer: AudioBuffer; meters: AudioMixTelemetry; effectiveState: ResolvedAudioMixerState } {
  const effectiveState: ResolvedAudioMixerState = mixerOverride
    ? {
        masterVolume: mixerOverride.masterVolume ?? stems.mixerState.masterVolume,
        duckingEnabled: mixerOverride.duckingEnabled ?? stems.mixerState.duckingEnabled,
        duckLevel: mixerOverride.duckLevel ?? stems.mixerState.duckLevel,
        muteOriginalVideoAudio:
          mixerOverride.muteOriginalVideoAudio ?? stems.mixerState.muteOriginalVideoAudio,
        tracks: {
          'track-a1': {
            ...stems.mixerState.tracks['track-a1'],
            ...(mixerOverride.tracks?.['track-a1'] ?? {}),
          },
          'track-a2': {
            ...stems.mixerState.tracks['track-a2'],
            ...(mixerOverride.tracks?.['track-a2'] ?? {}),
          },
          'track-a3': {
            ...stems.mixerState.tracks['track-a3'],
            ...(mixerOverride.tracks?.['track-a3'] ?? {}),
          },
          'track-video': {
            ...stems.mixerState.tracks['track-video'],
            ...(mixerOverride.tracks?.['track-video'] ?? {}),
            isMuted:
              (mixerOverride.muteOriginalVideoAudio ?? stems.mixerState.muteOriginalVideoAudio) ||
              (mixerOverride.tracks?.['track-video']?.isMuted ??
                stems.mixerState.tracks['track-video'].isMuted),
          },
        },
      }
    : stems.mixerState;

  const trackGains = computeEffectiveTrackGains(effectiveState);
  const masterVol = clampRange(effectiveState.masterVolume, 0, 1.5, 1.0);
  const frames = stems.frames;
  const masterChannels: Float32Array[] = [new Float32Array(frames), new Float32Array(frames)];
  const trackMeters: Record<string, AudioMeterMetrics> = {};

  (Object.keys(stems.buses) as Array<keyof AudioBusBuffers>).forEach((trackId) => {
    const gain = trackGains[trackId];
    const bus = stems.buses[trackId];
    const scaledBus = [new Float32Array(frames), new Float32Array(frames)];

    for (let ch = 0; ch < AUDIO_CHANNELS; ch++) {
      const src = bus[ch];
      const dst = scaledBus[ch];
      const m = masterChannels[ch];
      if (gain === 0) continue;
      for (let i = 0; i < frames; i++) {
        const s = src[i] * gain;
        dst[i] = s;
        m[i] += s * masterVol;
      }
    }
    trackMeters[trackId] = measureAudioLevels(scaledBus);
  });

  // Limitador real con codo suave: protege contra clipping sin recorte duro plano.
  applyMasterLimiter(masterChannels, { sampleRate: stems.sampleRate });

  const meters: AudioMixTelemetry = {
    master: measureAudioLevels(masterChannels),
    tracks: trackMeters,
  };

  return {
    buffer: createAudioBufferFromChannels(masterChannels, stems.sampleRate),
    meters,
    effectiveState,
  };
}

/**
 * Construye la pista de audio final del video usando el motor unificado:
 * A1 (narración), A2 (música en bucle con auto-ducking configurable), A3 (SFX) y
 * audio original de vídeo, aplicando Mute/Solo, ganancias, Master y Limitador.
 * Devuelve null si el proyecto no tiene ningún audio asignado.
 */
export async function prepareProjectAudio(
  project: Project,
  durationSeconds: number,
  options: PrepareAudioOptions = {}
): Promise<PreparedAudio | null> {
  const stems = await prepareProjectAudioStems(project, durationSeconds, options);
  if (!stems.hasAnyAudio) {
    return null;
  }

  const { buffer, meters, effectiveState } = mixAudioStems(stems, options.mixerState);

  return {
    buffer,
    stems,
    meters,
    mixerState: effectiveState,
    narrationAsset: stems.narrationAsset,
    sceneNarrationAssets: stems.sceneNarrationAssets,
    musicAsset: stems.musicAsset,
    sfxAssets: stems.sfxAssets,
    videoAudioAssets: stems.videoAudioAssets,
  };
}
