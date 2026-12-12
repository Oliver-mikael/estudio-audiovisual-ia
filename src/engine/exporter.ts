// Client-side Video Exporter using WebCodecs (MP4/WebM) with MediaRecorder fallback
import { Muxer as Mp4Muxer, ArrayBufferTarget as Mp4ArrayBufferTarget } from 'mp4-muxer';
import { Muxer as WebmMuxer, ArrayBufferTarget as WebmArrayBufferTarget } from 'webm-muxer';
import { Project } from '../types';
import type { RationalRate, Timebase } from '../types/edl';
import { CanvasRenderEngine } from './renderEngine';
import { TimelineEngine } from '../services/timeline/timelineEngine';
import {
  NARRATION_SAMPLE_RATE,
  NARRATION_CHANNELS,
  prepareProjectAudio,
  PreparedAudio,
} from './audioTrack';
import { effectiveSettings, isLimitedForMobile } from './capabilities';
import { resolveSceneMediaUrls } from './mediaResolver';
import { ThumbnailFrameRenderer, generateExportThumbnail, slugifyProjectTitle } from './thumbnail';
import { EdlCanvasRenderer } from './edl/edlCanvasRenderer';
import { edlDurationSeconds } from './edl/edlPreview';
import {
  buildEffectiveExportEdl,
  collectExportLimitations,
  prepareEdlExportBundle,
  shouldUseEdlRenderPipeline,
} from './edl/edlExportBridge';
import {
  createTimebase,
  framesToSeconds,
  normalizeRationalFps,
  rationalFpsToDisplayNumber,
  resolveSequenceTimebase,
  timebaseToRationalFps,
} from './edl/timebase';

export interface ExportProgressCallback {
  (progress: number, statusMessage: string): void;
}

export interface VideoExportResult {
  blob: Blob;
  mimeType: string;
  /** Extensión real que debe llevar el archivo descargado. */
  extension: 'webm' | 'mp4';
  durationSeconds: number;
  totalFrames: number;
  /** true = exportación cuadro por cuadro con WebCodecs; false = respaldo MediaRecorder. */
  usedWebCodecs: boolean;
  narrationAssetName: string | null;
  /** Cuántas escenas tienen su propia voz de narración. */
  sceneNarrationCount: number;
  /** Nombre de la música de fondo mezclada, o null si no hay. */
  musicAssetName: string | null;
  /** Nombres de los efectos de sonido mezclados (uno por escena). */
  sfxAssetNames: string[];
  /** Ajustes realmente usados (pueden estar limitados en móvil). */
  width: number;
  height: number;
  fps: number;
  /** Frecuencia racional exacta usada en la secuencia exportada. */
  fpsRational?: RationalRate;
  /** true si se usó el renderizador EDL unificado (EdlCanvasRenderer + audio bridge). */
  usedEdlRenderer?: boolean;
  /** Avisos honestos de capacidades/limitaciones o recursos faltantes detectados. */
  warnings?: string[];
  /** Nombres de recursos no disponibles en el momento de exportar. */
  missingMediaNames?: string[];
  /** Códec real de la pista de audio ('AAC-LC (mp4a.40.2)', 'Opus' o 'sin audio'). */
  audioCodec: string;
  /** Miniatura JPEG automática de 1280×720 generada al terminar la exportación. */
  thumbnailBlob?: Blob;
  thumbnailFileName?: string;
}

/** Contenedor de salida elegido para la exportación. */
export type ExportContainer = 'webm' | 'mp4';

interface VideoCodecPlan {
  encoderCodec: string;
  muxerCodec: 'V_VP9' | 'V_VP8' | 'avc';
  container: ExportContainer;
}

/** Perfil H.264 baseline nivel 3.0, el que admite WebCodecs con más frecuencia. */
export const MP4_VIDEO_CODEC = 'avc1.42E01E';

/** AAC-LC: el códec de audio que hace falta para la máxima compatibilidad en MP4. */
export const MP4_AUDIO_CODEC = 'mp4a.40.2';

export type Mp4MuxerAudioCodec = 'aac' | 'opus';

export interface AudioCodecPlan {
  /** Códec que se pasa a AudioEncoder.configure(). */
  encoderCodec: 'mp4a.40.2' | 'opus';
  /** Códec que espera el empaquetador. */
  muxerCodec: Mp4MuxerAudioCodec;
  /** Nombre legible para el modal y el informe.
   */
  label: string;
  container: ExportContainer;
}

/**
 * Configuración de AudioEncoder común a los dos códecs. En AAC se pide el
 * formato crudo (`aac`), que es el que mp4-muxer empaqueta con su `esds`.
 */
function audioEncoderConfig(codec: AudioCodecPlan['encoderCodec']) {
  return {
    codec,
    sampleRate: NARRATION_SAMPLE_RATE,
    numberOfChannels: NARRATION_CHANNELS,
    bitrate: AUDIO_BITRATE,
    ...(codec === MP4_AUDIO_CODEC ? { aac: { format: 'aac' as const } } : {}),
  };
}

/** Resultado del sondeo de codificadores (se cachea por sesión y por implementación de AudioEncoder). */
const audioEncoderSupportByImpl = new WeakMap<typeof AudioEncoder, Map<string, boolean>>();

function getAudioEncoderSupportCache(): Map<string, boolean> | null {
  if (typeof AudioEncoder === 'undefined') return null;
  let cache = audioEncoderSupportByImpl.get(AudioEncoder);
  if (!cache) {
    cache = new Map<string, boolean>();
    audioEncoderSupportByImpl.set(AudioEncoder, cache);
  }
  return cache;
}

/**
 * Comprueba de verdad que AudioEncoder puede codificar este códec.
 *
 * `isConfigSupported` no basta: Chrome para Linux sin el codificador AAC de
 * FFmpeg responde `supported: true` y luego lanza `NotSupportedError` al
 * configurar o al enviar la primera trama. Por eso, además de la consulta, se
 * codifica una trama de silencio y se espera al `flush`.
 */
async function canEncodeAudio(codec: AudioCodecPlan['encoderCodec']): Promise<boolean> {
  if (typeof AudioEncoder === 'undefined' || typeof AudioData === 'undefined') return false;
  const audioEncoderSupport = getAudioEncoderSupportCache();
  const cached = audioEncoderSupport?.get(codec);
  if (cached !== undefined) return cached;

  const config = audioEncoderConfig(codec);
  try {
    const support = await AudioEncoder.isConfigSupported(config);
    if (!support.supported) {
      audioEncoderSupport?.set(codec, false);
      return false;
    }
  } catch {
    audioEncoderSupport?.set(codec, false);
    return false;
  }

  const works = await new Promise<boolean>((resolve) => {
    let settled = false;
    let encoder: AudioEncoder | null = null;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      resolve(value);
      try {
        encoder?.close();
      } catch {
        // Ya estaba cerrado.
      }
    };

    try {
      encoder = new AudioEncoder({ output: () => undefined, error: () => finish(false) });
      encoder.configure(config);
      const frames = 960; // 20 ms @ 48 kHz
      encoder.encode(
        new AudioData({
          format: 'f32-planar',
          sampleRate: NARRATION_SAMPLE_RATE,
          numberOfFrames: frames,
          numberOfChannels: NARRATION_CHANNELS,
          timestamp: 0,
          data: new Float32Array(frames * NARRATION_CHANNELS),
        })
      );
      encoder.flush().then(
        () => finish(true),
        () => finish(false)
      );
    } catch {
      finish(false);
    }
    // Ningún navegador debería tardar 3 s en codificar 20 ms de silencio.
    setTimeout(() => finish(false), 3000);
  });

  audioEncoderSupport?.set(codec, works);
  return works;
}

/**
 * Códec de audio real de este navegador. En MP4 se prefiere AAC-LC
 * (`mp4a.40.2`); si AudioEncoder no lo puede codificar de verdad se usa Opus,
 * que el empaquetador también sabe escribir dentro de un MP4.
 */
export async function planAudioCodec(container: ExportContainer): Promise<AudioCodecPlan | null> {
  if (typeof AudioEncoder === 'undefined' || typeof AudioData === 'undefined') return null;

  const candidates: AudioCodecPlan[] =
    container === 'mp4'
      ? [
          {
            encoderCodec: MP4_AUDIO_CODEC,
            muxerCodec: 'aac',
            label: 'AAC-LC (mp4a.40.2)',
            container,
          },
          { encoderCodec: 'opus', muxerCodec: 'opus', label: 'Opus (este navegador no codifica AAC)', container },
        ]
      : [{ encoderCodec: 'opus', muxerCodec: 'opus', label: 'Opus', container }];

  for (const candidate of candidates) {
    if (await canEncodeAudio(candidate.encoderCodec)) return candidate;
  }
  return null;
}

export const AUDIO_BITRATE = 192_000;
export const KEYFRAME_INTERVAL_SECONDS = 2;
const AUDIO_CHUNK_FRAMES = 960; // 20 ms @ 48 kHz

export function videoBitrateForResolution(width: number, height: number): number {
  const shortSide = Math.min(width, height);
  if (shortSide >= 1080) return 2_500_000;
  if (shortSide >= 720) return 1_500_000;
  return 800_000;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function projectDurationSeconds(project: Project): number {
  return project.script.scenes.reduce((sum, scene) => sum + scene.durationSeconds, 0);
}

/** Deriva la extensión del archivo desde el MIME real del blob exportado. */
export function extensionForMimeType(mimeType: string): 'webm' | 'mp4' {
  return mimeType.toLowerCase().includes('mp4') ? 'mp4' : 'webm';
}

/**
 * Nombre de archivo seguro: sin acentos ni caracteres que el navegador descarta
 * (por ejemplo ":"), y siempre terminado en la extensión real del archivo.
 */
export function buildExportFileName(project: Project, extension: 'webm' | 'mp4'): string {
  const slug = slugifyProjectTitle(project.title);
  return `${slug}-${project.settings.resolution.height}p.${extension}`;
}

async function isVideoEncoderConfigSupported(config: VideoEncoderConfig): Promise<boolean> {
  try {
    const support = await VideoEncoder.isConfigSupported(config);
    return Boolean(support.supported);
  } catch {
    return false;
  }
}

async function planVideoCodec(
  width: number,
  height: number,
  fps: number,
  container: ExportContainer = 'webm'
): Promise<(VideoCodecPlan & { bitrateMode?: BitrateMode }) | null> {
  if (typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined') return null;

  const bitrate = videoBitrateForResolution(width, height);

  if (container === 'mp4') {
    for (const bitrateMode of ['constant', 'variable'] as const) {
      if (
        await isVideoEncoderConfigSupported({
          codec: MP4_VIDEO_CODEC,
          width,
          height,
          bitrate,
          bitrateMode,
          framerate: fps,
          avc: { format: 'avc' },
        })
      ) {
        return { encoderCodec: MP4_VIDEO_CODEC, muxerCodec: 'avc', container: 'mp4', bitrateMode };
      }
    }
    return null;
  }

  const candidates: VideoCodecPlan[] = [
    { encoderCodec: 'vp09.00.10.08', muxerCodec: 'V_VP9', container: 'webm' },
    { encoderCodec: 'vp8', muxerCodec: 'V_VP8', container: 'webm' },
  ];

  for (const candidate of candidates) {
    for (const bitrateMode of ['constant', 'variable'] as const) {
      if (
        await isVideoEncoderConfigSupported({
          codec: candidate.encoderCodec,
          width,
          height,
          bitrate,
          bitrateMode,
          framerate: fps,
        })
      ) {
        return { ...candidate, bitrateMode };
      }
    }
  }
  return null;
}

interface MuxerSink {
  addVideoChunk(chunk: EncodedVideoChunk, meta?: EncodedVideoChunkMetadata): void;
  addAudioChunk(chunk: EncodedAudioChunk, meta?: EncodedAudioChunkMetadata): void;
}

interface CreatedMuxer {
  sink: MuxerSink;
  finalize: () => { buffer: ArrayBuffer; mimeType: string; container: ExportContainer };
}

/** Crea el empaquetador del contenedor pedido (WebM/VP9 o MP4/H.264 + AAC/Opus). */
function createMuxer(
  plan: VideoCodecPlan,
  width: number,
  height: number,
  fps: number,
  audioCodec: AudioCodecPlan | null
): CreatedMuxer {
  if (plan.container === 'mp4') {
    const target = new Mp4ArrayBufferTarget();
    const muxer = new Mp4Muxer({
      target,
      video: { codec: 'avc', width, height, frameRate: Math.max(1, Math.round(fps)) },
      ...(audioCodec
        ? {
            audio: {
              codec: audioCodec.muxerCodec,
              numberOfChannels: NARRATION_CHANNELS,
              sampleRate: NARRATION_SAMPLE_RATE,
            },
          }
        : {}),
      fastStart: 'in-memory',
      firstTimestampBehavior: 'offset',
    });
    return {
      sink: muxer as unknown as MuxerSink,
      finalize: () => {
        muxer.finalize();
        return { buffer: target.buffer, mimeType: 'video/mp4', container: 'mp4' as const };
      },
    };
  }

  const target = new WebmArrayBufferTarget();
  const muxer = new WebmMuxer({
    target,
    video: { codec: plan.muxerCodec as 'V_VP9' | 'V_VP8', width, height, frameRate: fps },
    ...(audioCodec
      ? {
          audio: {
            codec: 'A_OPUS' as const,
            numberOfChannels: NARRATION_CHANNELS,
            sampleRate: NARRATION_SAMPLE_RATE,
          },
        }
      : {}),
    firstTimestampBehavior: 'offset',
  });
  return {
    sink: muxer as unknown as MuxerSink,
    finalize: () => {
      muxer.finalize();
      return { buffer: target.buffer, mimeType: 'video/webm', container: 'webm' as const };
    },
  };
}

export interface ExportFormatInfo {
  container: string;
  videoCodec: string;
  audioCodec: string;
  mode: string;
  usedWebCodecs: boolean;
  width: number;
  height: number;
  fps: number;
  /** true si el dispositivo es móvil y se han recortado los ajustes. */
  mobileLimited: boolean;
  /** Frecuencia racional efectiva tras aplicar reglas del dispositivo. */
  fpsRational?: RationalRate;
  /** true si el proyecto usará la canalización unificada EdlCanvasRenderer. */
  usesEdlPipeline?: boolean;
  /** Advertencias reales detectadas antes de exportar (móvil, MediaRecorder, Canvas 2D, medios faltantes). */
  limitations?: string[];
  /** Contenedor pedido por el usuario. */
  requestedContainer: ExportContainer;
  /** false cuando este navegador no puede producir el contenedor pedido. */
  supported: boolean;
  /** Explicación del motivo cuando `supported` es false. */
  message: string | null;
  /** Aviso no bloqueante sobre el códec de audio elegido. */
  audioNote: string | null;
}

const MP4_UNSUPPORTED_MESSAGE =
  'Este navegador no soporta la codificación H.264 en WebCodecs, así que no puede exportar MP4. Elige WebM o usa Chrome/Edge de escritorio actualizado.';
const MP4_AUDIO_UNSUPPORTED_MESSAGE =
  'Este navegador no puede codificar audio AAC ni Opus para el MP4. Elige WebM o usa Chrome/Edge de escritorio actualizado.';
const MP4_AUDIO_OPUS_NOTE =
  'Este navegador no puede codificar AAC-LC (mp4a.40.2): la pista de audio del MP4 se guarda en Opus, que también es válido dentro de un MP4. El empaquetador no admite PCM sin comprimir en MP4; para audio sin comprimir usa «Exportar audio» (WAV de 48 kHz).';

/**
 * Describe el formato que producirá realmente la exportación en este navegador,
 * para poder mostrarlo antes de iniciarla (sin adivinar).
 */
export async function describeExportFormat(
  project: Project,
  hasAudio: boolean,
  container: ExportContainer = 'webm'
): Promise<ExportFormatInfo> {
  const settings = effectiveSettings(project);
  const fpsRational = normalizeRationalFps(settings.fpsRational ?? settings.fps);
  const fps = rationalFpsToDisplayNumber(fpsRational);
  const width = Math.max(2, Math.round(settings.resolution.width / 2) * 2);
  const height = Math.max(2, Math.round(settings.resolution.height / 2) * 2);
  const mobileLimited = isLimitedForMobile(project.settings);

  const settingsProject: Project = {
    ...project,
    settings: {
      ...project.settings,
      ...settings,
      fps,
      fpsRational,
      resolution: { width, height },
    },
  };
  const usesEdlPipeline = shouldUseEdlRenderPipeline(settingsProject);
  const edl = buildEffectiveExportEdl(settingsProject);

  const plan = await planVideoCodec(width, height, fps, container);
  const audioPlan = hasAudio ? await planAudioCodec(container) : null;
  const audioOk = hasAudio ? Boolean(audioPlan) : true;
  const audioLabel = audioPlan ? audioPlan.label : 'sin audio';
  const opusFallbackNote =
    container === 'mp4' && audioPlan?.muxerCodec === 'opus' ? MP4_AUDIO_OPUS_NOTE : null;
  const usedWebCodecs = Boolean(plan && audioOk);
  const limitations = collectExportLimitations(project, edl, {
    container,
    usedWebCodecs,
  });

  if (container === 'mp4') {
    if (!plan) {
      return {
        container: 'MP4',
        videoCodec: 'H.264',
        audioCodec: hasAudio ? audioLabel : 'sin audio',
        mode: 'no disponible',
        usedWebCodecs: false,
        width,
        height,
        fps,
        fpsRational,
        usesEdlPipeline,
        limitations,
        mobileLimited,
        requestedContainer: 'mp4',
        supported: false,
        message: MP4_UNSUPPORTED_MESSAGE,
        audioNote: null,
      };
    }
    if (!audioOk) {
      return {
        container: 'MP4',
        videoCodec: 'H.264',
        audioCodec: 'sin audio',
        mode: 'no disponible',
        usedWebCodecs: false,
        width,
        height,
        fps,
        fpsRational,
        usesEdlPipeline,
        limitations,
        mobileLimited,
        requestedContainer: 'mp4',
        supported: false,
        message: MP4_AUDIO_UNSUPPORTED_MESSAGE,
        audioNote: null,
      };
    }
    return {
      container: 'MP4',
      videoCodec: 'H.264 (avc1.42E01E)',
      audioCodec: hasAudio ? audioLabel : 'sin audio',
      mode: 'cuadro por cuadro (WebCodecs)',
      usedWebCodecs: true,
      width,
      height,
      fps,
      fpsRational,
      usesEdlPipeline,
      limitations,
      mobileLimited,
      requestedContainer: 'mp4',
      supported: true,
      message: null,
      audioNote: opusFallbackNote,
    };
  }

  if (plan && audioOk) {
    return {
      container: 'WebM',
      videoCodec: plan.muxerCodec === 'V_VP9' ? 'VP9' : 'VP8',
      audioCodec: hasAudio ? audioLabel : 'sin audio',
      mode: 'cuadro por cuadro (WebCodecs)',
      usedWebCodecs: true,
      width,
      height,
      fps,
      fpsRational,
      usesEdlPipeline,
      limitations,
      mobileLimited,
      requestedContainer: 'webm',
      supported: true,
      message: null,
      audioNote: null,
    };
  }

  return {
    container: 'WebM',
    videoCodec: 'VP9/VP8',
    audioCodec: hasAudio ? audioLabel : 'sin audio',
    mode: 'tiempo real (MediaRecorder)',
    usedWebCodecs: false,
    width,
    height,
    fps,
    fpsRational,
    usesEdlPipeline,
    limitations,
    mobileLimited,
    requestedContainer: 'webm',
    supported: true,
    message: null,
    audioNote: null,
  };
}

export class ExportCancelledError extends Error {
  constructor(message: string = 'Exportación cancelada por el usuario.') {
    super(message);
    this.name = 'ExportCancelledError';
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new ExportCancelledError();
  }
}

interface ExportContext {
  project: Project;
  canvas: HTMLCanvasElement;
  renderEngine: ThumbnailFrameRenderer;
  durationSeconds: number;
  totalFrames: number;
  fps: number;
  fpsRational: RationalRate;
  timebase: Timebase;
  usedEdlRenderer: boolean;
  warnings: string[];
  missingMediaNames: string[];
  onProgress: ExportProgressCallback;
  signal?: AbortSignal;
}

export interface ExportVideoOptions {
  container?: ExportContainer;
  signal?: AbortSignal;
}

export class VideoExporter {
  public static async exportProjectVideo(
    project: Project,
    onProgress: ExportProgressCallback,
    options: ExportVideoOptions = {}
  ): Promise<VideoExportResult> {
    const container: ExportContainer = options.container ?? 'webm';
    const signal = options.signal;
    throwIfAborted(signal);
    onProgress(0, 'Iniciando motor de renderizado y mezcla de audio...');

    const timelineProject = TimelineEngine.ensureTimeline(project);
    const useEdlPipeline = shouldUseEdlRenderPipeline(timelineProject);
    const settings = effectiveSettings(timelineProject);
    const baseRational = normalizeRationalFps(settings.fpsRational ?? settings.fps);
    const width = Math.max(2, Math.round(settings.resolution.width / 2) * 2);
    const height = Math.max(2, Math.round(settings.resolution.height / 2) * 2);

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;

    if (useEdlPipeline) {
      const exportProject: Project = {
        ...timelineProject,
        settings: {
          ...timelineProject.settings,
          ...settings,
          fps: rationalFpsToDisplayNumber(baseRational),
          fpsRational: baseRational,
          resolution: { width, height },
        },
      };

      onProgress(3, 'Resolviendo recursos EDL en memoria e IndexedDB...');
      const bundle = await prepareEdlExportBundle(exportProject);
      const edl = bundle.edl;
      const timebase = resolveSequenceTimebase(edl.sequence);
      const fpsRational = timebaseToRationalFps(timebase);
      const fps = rationalFpsToDisplayNumber(fpsRational);
      const durationSeconds = edlDurationSeconds(edl);
      if (durationSeconds <= 0 || edl.sequence.durationFrames <= 0) {
        throw new Error('La secuencia EDL no tiene clips con duración válida.');
      }
      const totalFrames = Math.max(1, edl.sequence.durationFrames);

      const edlRenderer = new EdlCanvasRenderer(canvas);
      try {
        onProgress(5, 'Precargando medios de pistas V1/V2...');
        await edlRenderer.preloadMedia(bundle.resolvedMedia);

        onProgress(8, 'Preparando mezcla de audio P0 (A1/A2/A3 + vídeo)...');
        const audio = await prepareProjectAudio(bundle.audioProject, durationSeconds);

        const codecPlan = await planVideoCodec(width, height, fps, container);
        const audioPlan = audio ? await planAudioCodec(container) : null;
        const audioOk = audio ? Boolean(audioPlan) : true;

        if (container === 'mp4' && !codecPlan) {
          throw new Error(MP4_UNSUPPORTED_MESSAGE);
        }
        if (container === 'mp4' && !audioOk) {
          throw new Error(MP4_AUDIO_UNSUPPORTED_MESSAGE);
        }

        const usedWebCodecs = Boolean(codecPlan && audioOk);
        const warnings = collectExportLimitations(timelineProject, edl, {
          container,
          usedWebCodecs,
          missingRefs: bundle.missingRefs,
        });
        const missingMediaNames = bundle.missingRefs.map((r) => r.name);

        if (warnings.length > 0) {
          onProgress(10, `Avisos previos: ${warnings[0]}`);
        }

        const renderAdapter: ThumbnailFrameRenderer = {
          prepareFrame: async (_proj, timeSeconds) => {
            await edlRenderer.renderFrameAt(edl, timeSeconds, bundle.resolvedMedia, {
              mode: 'export',
            });
          },
          renderFrame: () => {
            // El cuadro completo ya quedó dibujado en canvas por EdlCanvasRenderer.renderFrameAt
          },
        };

        const context: ExportContext = {
          project: exportProject,
          canvas,
          renderEngine: renderAdapter,
          durationSeconds,
          totalFrames,
          fps,
          fpsRational,
          timebase,
          usedEdlRenderer: true,
          warnings,
          missingMediaNames,
          onProgress,
          signal,
        };

        throwIfAborted(signal);
        if (codecPlan && audioOk) {
          return await VideoExporter.exportWithWebCodecs(context, codecPlan, audio, audioPlan);
        }

        return await VideoExporter.exportWithMediaRecorder(context, audio);
      } finally {
        edlRenderer.dispose();
      }
    }

    // Ruta clásica heredada (proyectos simples basados únicamente en escenas)
    const resolvedProject = await resolveSceneMediaUrls(timelineProject);
    const fps = rationalFpsToDisplayNumber(baseRational);
    const timebase = createTimebase(baseRational);

    const exportProject: Project = {
      ...resolvedProject,
      settings: {
        ...resolvedProject.settings,
        fps,
        fpsRational: baseRational,
        resolution: { width, height },
      },
    };

    const durationSeconds = projectDurationSeconds(exportProject);
    if (durationSeconds <= 0) {
      throw new Error('El proyecto no tiene escenas con duración válida.');
    }
    const totalFrames = Math.max(1, Math.ceil(durationSeconds * fps));

    const renderEngine = new CanvasRenderEngine(canvas);

    onProgress(4, 'Precargando recursos visuales...');
    await renderEngine.preloadImages(exportProject.script.scenes);
    await renderEngine.preloadVideos(exportProject.script.scenes);

    onProgress(8, 'Preparando mezcla de audio...');
    const audio = await prepareProjectAudio(exportProject, durationSeconds);

    const codecPlan = await planVideoCodec(width, height, fps, container);
    const audioPlan = audio ? await planAudioCodec(container) : null;
    const audioOk = audio ? Boolean(audioPlan) : true;

    if (container === 'mp4' && !codecPlan) {
      throw new Error(MP4_UNSUPPORTED_MESSAGE);
    }
    if (container === 'mp4' && !audioOk) {
      throw new Error(MP4_AUDIO_UNSUPPORTED_MESSAGE);
    }

    const usedWebCodecs = Boolean(codecPlan && audioOk);
    const warnings = collectExportLimitations(timelineProject, buildEffectiveExportEdl(exportProject), {
      container,
      usedWebCodecs,
    });

    const context: ExportContext = {
      project: exportProject,
      canvas,
      renderEngine,
      durationSeconds,
      totalFrames,
      fps,
      fpsRational: baseRational,
      timebase,
      usedEdlRenderer: false,
      warnings,
      missingMediaNames: [],
      onProgress,
      signal,
    };

    throwIfAborted(signal);
    if (codecPlan && audioOk) {
      return VideoExporter.exportWithWebCodecs(context, codecPlan, audio, audioPlan);
    }

    return VideoExporter.exportWithMediaRecorder(context, audio);
  }

  private static describeAudio(audio: PreparedAudio | null) {
    if (!audio) {
      return {
        narrationAssetName: null,
        sceneNarrationCount: 0,
        musicAssetName: null,
        sfxAssetNames: [] as string[],
        label: 'sin audio',
      };
    }
    const parts: string[] = [];
    if (audio.narrationAsset) parts.push(`narración "${audio.narrationAsset.name}"`);
    if (audio.sceneNarrationAssets.length > 0) {
      parts.push(
        `${audio.sceneNarrationAssets.length} voz(es) por escena: ${audio.sceneNarrationAssets
          .map((asset) => asset.name)
          .join(', ')}`
      );
    }
    if (audio.musicAsset) parts.push(`música "${audio.musicAsset.name}"`);
    if (audio.sfxAssets.length > 0) {
      parts.push(`${audio.sfxAssets.length} efecto(s): ${audio.sfxAssets.map((a) => a.name).join(', ')}`);
    }
    if (audio.videoAudioAssets && audio.videoAudioAssets.length > 0) {
      parts.push(`audio original (${audio.videoAudioAssets.length} vídeo/s)`);
    }
    return {
      narrationAssetName: audio.narrationAsset ? audio.narrationAsset.name : null,
      sceneNarrationCount: audio.sceneNarrationAssets.length,
      musicAssetName: audio.musicAsset ? audio.musicAsset.name : null,
      sfxAssetNames: audio.sfxAssets.map((asset) => asset.name),
      label: parts.length > 0 ? parts.join(' + ') : 'sin audio',
    };
  }

  private static async exportWithWebCodecs(
    context: ExportContext,
    codecPlan: VideoCodecPlan & { bitrateMode?: BitrateMode },
    audio: PreparedAudio | null,
    audioPlan: AudioCodecPlan | null
  ): Promise<VideoExportResult> {
    const {
      project,
      canvas,
      renderEngine,
      durationSeconds,
      totalFrames,
      fps,
      fpsRational,
      timebase,
      usedEdlRenderer,
      warnings,
      missingMediaNames,
      onProgress,
      signal,
    } = context;
    const muxer = createMuxer(codecPlan, canvas.width, canvas.height, fps, audioPlan);
    const audioNames = VideoExporter.describeAudio(audio);
    const audioCodecLabel = audioPlan ? audioPlan.label : 'sin audio';
    const videoBitrate = videoBitrateForResolution(canvas.width, canvas.height);

    let encoderError: Error | null = null;
    const videoEncoder = new VideoEncoder({
      output: (chunk, meta) => muxer.sink.addVideoChunk(chunk, meta),
      error: (err) => {
        encoderError = err instanceof Error ? err : new Error(String(err));
      },
    });

    try {
      videoEncoder.configure({
        codec: codecPlan.encoderCodec,
        width: canvas.width,
        height: canvas.height,
        bitrate: videoBitrate,
        ...(codecPlan.bitrateMode ? { bitrateMode: codecPlan.bitrateMode } : {}),
        framerate: fps,
        ...(codecPlan.container === 'mp4' ? { avc: { format: 'avc' as const } } : {}),
      });

      const keyFrameInterval = Math.max(1, Math.round(fps * KEYFRAME_INTERVAL_SECONDS));
      const frameDurationUs = Math.max(1, Math.round((timebase.num * 1_000_000) / timebase.den));

      for (let frameIndex = 0; frameIndex < totalFrames; frameIndex++) {
        throwIfAborted(signal);
        if (encoderError) throw encoderError;

        const timeSeconds = framesToSeconds(frameIndex, timebase);
        const timestampUs = Math.round((frameIndex * timebase.num * 1_000_000) / timebase.den);
        await renderEngine.prepareFrame(project, timeSeconds);
        throwIfAborted(signal);
        renderEngine.renderFrame(project, timeSeconds);

        const frame = new VideoFrame(canvas, {
          timestamp: timestampUs,
          duration: frameDurationUs,
        });
        try {
          videoEncoder.encode(frame, { keyFrame: frameIndex % keyFrameInterval === 0 });
        } finally {
          frame.close();
        }

        // Contrapresión real para no saturar la memoria de MediaCodec en Android WebView.
        let backpressureWaits = 0;
        while (
          videoEncoder.encodeQueueSize > 8 &&
          !encoderError &&
          !signal?.aborted &&
          backpressureWaits < 200
        ) {
          await sleep(15);
          backpressureWaits++;
        }

        const progress = 12 + Math.floor(((frameIndex + 1) / totalFrames) * 82);
        onProgress(
          Math.min(progress, 94),
          `Codificando cuadro ${frameIndex + 1} de ${totalFrames} (${timeSeconds.toFixed(2)}s / ${durationSeconds.toFixed(2)}s)...`
        );
      }

      throwIfAborted(signal);
      await videoEncoder.flush();
      if (encoderError) throw encoderError;
    } finally {
      try {
        if (videoEncoder.state !== 'closed') videoEncoder.close();
      } catch {
        // Ignorar cierre si ya fue cerrado
      }
    }

    throwIfAborted(signal);
    if (audio && audioPlan) {
      onProgress(95, `Codificando pista de audio (${audioCodecLabel})...`);
      await VideoExporter.encodeAudioBuffer(muxer.sink, audio.buffer, audioPlan, signal);
    }

    throwIfAborted(signal);
    onProgress(98, `Empaquetando archivo ${codecPlan.container === 'mp4' ? 'MP4' : 'WebM'}...`);
    const output = muxer.finalize();
    const mimeType = output.mimeType;

    let thumbnailBlob: Blob | undefined;
    let thumbnailFileName: string | undefined;
    try {
      const thumb = await generateExportThumbnail(project, renderEngine, canvas, durationSeconds);
      thumbnailBlob = thumb.blob;
      thumbnailFileName = thumb.fileName;
    } catch {
      // Si el canvas no soporta toBlob en algún entorno, el video exportado sigue siendo válido.
    }

    onProgress(100, 'Exportación finalizada exitosamente.');
    return {
      blob: new Blob([output.buffer], { type: mimeType }),
      mimeType,
      extension: output.container,
      durationSeconds,
      totalFrames,
      usedWebCodecs: true,
      narrationAssetName: audioNames.narrationAssetName,
      sceneNarrationCount: audioNames.sceneNarrationCount,
      musicAssetName: audioNames.musicAssetName,
      sfxAssetNames: audioNames.sfxAssetNames,
      width: canvas.width,
      height: canvas.height,
      fps,
      fpsRational,
      usedEdlRenderer,
      warnings,
      missingMediaNames,
      audioCodec: audioCodecLabel,
      thumbnailBlob,
      thumbnailFileName,
    };
  }

  private static async encodeAudioBuffer(
    muxer: MuxerSink,
    buffer: AudioBuffer,
    audioPlan: AudioCodecPlan,
    signal?: AbortSignal
  ): Promise<void> {
    let encoderError: Error | null = null;
    const encoder = new AudioEncoder({
      output: (chunk, meta) => muxer.addAudioChunk(chunk, meta),
      error: (error) => {
        encoderError = error instanceof Error ? error : new Error(String(error));
      },
    });

    try {
      encoder.configure(audioEncoderConfig(audioPlan.encoderCodec));

      const totalFrames = buffer.length;
      const channels = Math.min(NARRATION_CHANNELS, buffer.numberOfChannels);
      const channelArrays = Array.from({ length: NARRATION_CHANNELS }, (_, ch) =>
        buffer.getChannelData(Math.min(ch, channels - 1))
      );

      for (let offset = 0; offset < totalFrames; offset += AUDIO_CHUNK_FRAMES) {
        throwIfAborted(signal);
        if (encoderError) throw encoderError;
        const chunkFrames = Math.min(AUDIO_CHUNK_FRAMES, totalFrames - offset);
        const planar = new Float32Array(chunkFrames * NARRATION_CHANNELS);
        for (let ch = 0; ch < NARRATION_CHANNELS; ch++) {
          planar.set(channelArrays[ch].subarray(offset, offset + chunkFrames), ch * chunkFrames);
        }

        const audioData = new AudioData({
          format: 'f32-planar',
          sampleRate: NARRATION_SAMPLE_RATE,
          numberOfFrames: chunkFrames,
          numberOfChannels: NARRATION_CHANNELS,
          timestamp: Math.round((offset / NARRATION_SAMPLE_RATE) * 1_000_000),
          data: planar,
        });
        try {
          encoder.encode(audioData);
        } finally {
          audioData.close();
        }
      }

      throwIfAborted(signal);
      await encoder.flush();
      if (encoderError) throw encoderError;
    } finally {
      try {
        if (encoder.state !== 'closed') encoder.close();
      } catch {
        // Ignorar cierre si ya estaba cerrado
      }
    }
  }

  private static async exportWithMediaRecorder(
    context: ExportContext,
    audio: PreparedAudio | null
  ): Promise<VideoExportResult> {
    const {
      project,
      canvas,
      renderEngine,
      durationSeconds,
      totalFrames,
      fps,
      fpsRational,
      timebase,
      usedEdlRenderer,
      warnings,
      missingMediaNames,
      onProgress,
      signal,
    } = context;
    const audioNames = VideoExporter.describeAudio(audio);

    const canvasStream = canvas.captureStream(0);
    const videoTrack = canvasStream.getVideoTracks()[0] as CanvasCaptureMediaStreamTrack | undefined;
    const tracks: MediaStreamTrack[] = videoTrack ? [videoTrack] : [];

    let audioCtx: AudioContext | null = null;
    let audioSource: AudioBufferSourceNode | null = null;

    if (audio && typeof AudioContext !== 'undefined') {
      audioCtx = new AudioContext({ sampleRate: NARRATION_SAMPLE_RATE });
      if (audioCtx.state === 'suspended') {
        await audioCtx.resume().catch(() => undefined);
      }
      const dest = audioCtx.createMediaStreamDestination();
      audioSource = audioCtx.createBufferSource();
      audioSource.buffer = audio.buffer;
      audioSource.connect(dest);
      tracks.push(...dest.stream.getAudioTracks());
    }

    const combinedStream = new MediaStream(tracks);
    const mimeType = pickRecorderMimeType(Boolean(audio));
    const recorderOptions: MediaRecorderOptions = {
      videoBitsPerSecond: videoBitrateForResolution(canvas.width, canvas.height),
      audioBitsPerSecond: AUDIO_BITRATE,
    };
    if (mimeType) recorderOptions.mimeType = mimeType;

    const recorder = new MediaRecorder(combinedStream, recorderOptions);
    const chunks: Blob[] = [];
    let recorderError: Error | null = null;
    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) chunks.push(event.data);
    };

    const stopped = new Promise<void>((resolve, reject) => {
      recorder.onstop = () => {
        if (recorderError) reject(recorderError);
        else resolve();
      };
      recorder.onerror = (event) => {
        const err = (event as unknown as { error?: unknown }).error;
        recorderError =
          err instanceof Error ? err : new Error('MediaRecorder falló durante la captura en WebView.');
        reject(recorderError);
      };
    });
    // Evitar unhandledRejection si recorder.onerror se dispara mientras el bucle espera.
    stopped.catch(() => undefined);

    try {
      recorder.start(100);
      audioSource?.start();

      const startTime = performance.now();
      for (let frameIndex = 0; frameIndex < totalFrames; frameIndex++) {
        throwIfAborted(signal);
        if (recorderError) throw recorderError;

        const frameTimeSeconds = framesToSeconds(frameIndex, timebase);
        const targetTime = startTime + frameTimeSeconds * 1000;
        const wait = targetTime - performance.now();
        if (wait > 0) await sleep(wait);
        throwIfAborted(signal);
        if (recorderError) throw recorderError;

        await renderEngine.prepareFrame(project, frameTimeSeconds);
        renderEngine.renderFrame(project, frameTimeSeconds);
        videoTrack?.requestFrame?.();

        const progress = 12 + Math.floor(((frameIndex + 1) / totalFrames) * 85);
        onProgress(
          Math.min(progress, 97),
          `Capturando cuadro ${frameIndex + 1} de ${totalFrames} (${frameTimeSeconds.toFixed(2)}s / ${durationSeconds.toFixed(2)}s)...`
        );
      }

      await sleep(Math.ceil(1000 / fps) + 300);
      if (recorder.state !== 'inactive') {
        recorder.stop();
      }
      audioSource?.stop();
      await stopped;
    } finally {
      try {
        if (recorder.state !== 'inactive') recorder.stop();
      } catch {
        // Ignorar si ya estaba inactivo
      }
      try {
        audioSource?.stop();
      } catch {
        // Ignorar si ya se detuvo
      }
      videoTrack?.stop();
      if (audioCtx && audioCtx.state !== 'closed') {
        await audioCtx.close().catch(() => undefined);
      }
    }

    const actualMimeType = recorder.mimeType || mimeType || 'video/webm';

    let thumbnailBlob: Blob | undefined;
    let thumbnailFileName: string | undefined;
    try {
      const thumb = await generateExportThumbnail(project, renderEngine, canvas, durationSeconds);
      thumbnailBlob = thumb.blob;
      thumbnailFileName = thumb.fileName;
    } catch {
      // Si el canvas no soporta toBlob en algún entorno, el video exportado sigue siendo válido.
    }

    onProgress(100, 'Exportación finalizada exitosamente.');
    return {
      blob: new Blob(chunks, { type: actualMimeType }),
      mimeType: actualMimeType,
      extension: extensionForMimeType(actualMimeType),
      durationSeconds,
      totalFrames,
      usedWebCodecs: false,
      narrationAssetName: audioNames.narrationAssetName,
      sceneNarrationCount: audioNames.sceneNarrationCount,
      musicAssetName: audioNames.musicAssetName,
      sfxAssetNames: audioNames.sfxAssetNames,
      width: canvas.width,
      height: canvas.height,
      fps,
      fpsRational,
      usedEdlRenderer,
      warnings,
      missingMediaNames,
      audioCodec: audio ? 'Opus' : 'sin audio',
      thumbnailBlob,
      thumbnailFileName,
    };
  }
}

function pickRecorderMimeType(withAudio: boolean): string {
  const candidates = withAudio
    ? [
        'video/webm;codecs=vp9,opus',
        'video/webm;codecs=vp8,opus',
        'video/webm;codecs=opus',
        'video/webm',
        'video/mp4',
      ]
    : ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm', 'video/mp4'];

  for (const candidate of candidates) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(candidate)) {
      return candidate;
    }
  }
  return '';
}
