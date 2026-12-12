// Validador técnico puro para EDLDocument v1.
//
// Inspecciona integridad de escala temporal, frames/duraciones enteros, referencias
// estables de medios, rangos fuente, colisiones de IDs, límites de secuencia,
// coherencia de transiciones/subtítulos/mezcla de audio y reglas explícitas de solapamiento.
// Nunca muta el EDL recibido ni introduce efectos secundarios.

import type { MediaAsset } from '../../types';
import type {
  AudioTrack,
  EDLClip,
  EDLDocument,
  MediaReference,
  VideoTrack,
} from '../../types/edl';
import {
  isSupportedFps,
  isSupportedTimebase,
  isValidRationalRate,
  isValidTimebase,
  rationalFpsToTimebase,
  timebaseMatchesFps,
} from './timebase';

export type EDLValidationSeverity = 'error' | 'warning';

export type EDLValidationCode =
  | 'INVALID_SCHEMA_VERSION'
  | 'MISSING_EDL_ID'
  | 'INVALID_FPS'
  | 'INVALID_TIMEBASE'
  | 'TIMEBASE_FPS_MISMATCH'
  | 'INVALID_SEQUENCE_DURATION'
  | 'EMPTY_SEQUENCE'
  | 'INVALID_CANVAS_DIMENSIONS'
  | 'DUPLICATE_MEDIA_REF_ID'
  | 'INVALID_MEDIA_REF'
  | 'DUPLICATE_TRACK_ID'
  | 'DUPLICATE_CLIP_ID'
  | 'DUPLICATE_TRANSITION_ID'
  | 'DUPLICATE_SUBTITLE_ID'
  | 'CLIP_TRACK_MISMATCH'
  | 'MISSING_MEDIA_REF'
  | 'MEDIA_ASSET_NOT_FOUND_IN_LIBRARY'
  | 'MEDIA_KIND_MISMATCH'
  | 'INVALID_CLIP_START_FRAME'
  | 'INVALID_CLIP_DURATION_FRAMES'
  | 'INVALID_SOURCE_RANGE'
  | 'SOURCE_EXCEEDS_MEDIA_DURATION'
  | 'CLIP_EXCEEDS_SEQUENCE'
  | 'INVALID_PLAYBACK_RATE'
  | 'INVALID_AUDIO_SETTINGS'
  | 'ILLEGAL_VIDEO_OVERLAP'
  | 'DUPLICATE_AUDIO_EVENT'
  | 'INVALID_TRANSITION'
  | 'DANGLING_TRANSITION_CLIP'
  | 'TRANSITION_EXCEEDS_CLIPS'
  | 'INVALID_SUBTITLE_RANGE'
  | 'SUBTITLE_EXCEEDS_SEQUENCE'
  | 'OVERLAPPING_SUBTITLES'
  | 'INVALID_AUDIO_MIX_CONFIG';

export interface EDLValidationIssue {
  severity: EDLValidationSeverity;
  code: EDLValidationCode;
  path: string;
  message: string;
  entityId?: string;
}

export interface EDLValidationResult {
  valid: boolean;
  errors: EDLValidationIssue[];
  warnings: EDLValidationIssue[];
  issues: EDLValidationIssue[];
  summary: {
    errorCount: number;
    warningCount: number;
    videoTrackCount: number;
    audioTrackCount: number;
    totalClipCount: number;
    subtitleCount: number;
    mediaRefCount: number;
  };
}

/**
 * Reglas explícitas de solapamiento en EDL v1:
 * - Entre pistas distintas (cross-track video/video, audio/audio, video/audio): PERMITIDO.
 * - Dentro de la misma pista de audio (intra-track audio): PERMITIDO (mezcla aditiva y J/L cuts),
 *   emitiendo únicamente advertencia si dos clips idénticos comparten exacto `mediaRefId`,
 *   `startFrame` y `sourceInFrame`.
 * - Dentro de la misma pista de vídeo (intra-track video): ILEGAL (`error`), salvo que ambos
 *   clips estén enlazados explícitamente por una `Transition` cuya duración cubra el solape.
 * - Subtítulos en la secuencia: PERMITIDO con advertencia (`warning`) porque el renderizador
 *   actual muestra una sola caja de subtítulo por instante.
 */
export const EDL_OVERLAP_RULES = {
  crossTrackVideo: 'allowed',
  crossTrackAudio: 'allowed',
  intraTrackAudio: 'allowed-additive',
  intraTrackVideoWithoutTransition: 'error',
  intraTrackVideoCoveredByTransition: 'allowed',
  intraSequenceSubtitlesOverlap: 'warning',
} as const;

function pushIssue(
  issues: EDLValidationIssue[],
  severity: EDLValidationSeverity,
  code: EDLValidationCode,
  path: string,
  message: string,
  entityId?: string
): void {
  issues.push({
    severity,
    code,
    path,
    message,
    ...(entityId ? { entityId } : {}),
  });
}

function clipsOverlap(a: EDLClip, b: EDLClip): boolean {
  return a.startFrame < b.startFrame + b.durationFrames && b.startFrame < a.startFrame + a.durationFrames;
}

function isMediaKindCompatible(clipKind: EDLClip['kind'], mediaKind: MediaReference['kind']): boolean {
  if (clipKind === 'audio') return mediaKind === 'audio';
  if (clipKind === 'video') return mediaKind === 'video';
  if (clipKind === 'image') return mediaKind === 'image';
  return true;
}

function validateClipCommon(
  clip: EDLClip,
  expectedTrackId: string,
  path: string,
  sequenceDurationFrames: number,
  edl: EDLDocument,
  assetById: Map<string, MediaAsset> | null,
  issues: EDLValidationIssue[]
): void {
  if (clip.trackId !== expectedTrackId) {
    pushIssue(
      issues,
      'error',
      'CLIP_TRACK_MISMATCH',
      `${path}.trackId`,
      `El clip "${clip.id}" declara trackId "${clip.trackId}" pero pertenece a "${expectedTrackId}".`,
      clip.id
    );
  }

  if (!Number.isInteger(clip.startFrame) || clip.startFrame < 0) {
    pushIssue(
      issues,
      'error',
      'INVALID_CLIP_START_FRAME',
      `${path}.startFrame`,
      `startFrame debe ser un entero >= 0 (recibido: ${String(clip.startFrame)}).`,
      clip.id
    );
  }

  if (!Number.isInteger(clip.durationFrames) || clip.durationFrames < 1) {
    pushIssue(
      issues,
      'error',
      'INVALID_CLIP_DURATION_FRAMES',
      `${path}.durationFrames`,
      `durationFrames debe ser un entero >= 1 (recibido: ${String(clip.durationFrames)}).`,
      clip.id
    );
  }

  if (
    Number.isInteger(clip.startFrame) &&
    Number.isInteger(clip.durationFrames) &&
    sequenceDurationFrames >= 0 &&
    clip.startFrame + clip.durationFrames > sequenceDurationFrames
  ) {
    pushIssue(
      issues,
      'error',
      'CLIP_EXCEEDS_SEQUENCE',
      path,
      `El clip "${clip.id}" (${clip.startFrame}..${clip.startFrame + clip.durationFrames}) excede durationFrames de la secuencia (${sequenceDurationFrames}).`,
      clip.id
    );
  }

  if (
    !Number.isInteger(clip.sourceInFrame) ||
    clip.sourceInFrame < 0 ||
    !Number.isInteger(clip.sourceOutFrame) ||
    clip.sourceOutFrame <= clip.sourceInFrame
  ) {
    pushIssue(
      issues,
      'error',
      'INVALID_SOURCE_RANGE',
      path,
      `Rango fuente inválido en "${clip.id}": sourceInFrame=${String(clip.sourceInFrame)}, sourceOutFrame=${String(clip.sourceOutFrame)}.`,
      clip.id
    );
  }

  if (!Number.isFinite(clip.playbackRate) || clip.playbackRate < 0.25 || clip.playbackRate > 4.0) {
    pushIssue(
      issues,
      'error',
      'INVALID_PLAYBACK_RATE',
      `${path}.playbackRate`,
      `playbackRate fuera de rango [0.25, 4.0] en "${clip.id}": ${String(clip.playbackRate)}.`,
      clip.id
    );
  }

  if (clip.audio) {
    const a = clip.audio;
    if (
      !Number.isFinite(a.gain) ||
      a.gain < 0 ||
      a.gain > 2 ||
      !Number.isInteger(a.fadeInFrames) ||
      a.fadeInFrames < 0 ||
      !Number.isInteger(a.fadeOutFrames) ||
      a.fadeOutFrames < 0 ||
      !Number.isInteger(a.jCutFrames) ||
      a.jCutFrames < 0 ||
      !Number.isInteger(a.lCutFrames) ||
      a.lCutFrames < 0
    ) {
      pushIssue(
        issues,
        'error',
        'INVALID_AUDIO_SETTINGS',
        `${path}.audio`,
        `Ajustes de audio inválidos en clip "${clip.id}".`,
        clip.id
      );
    }
  }

  if (clip.mediaRefId) {
    const mediaRef = edl.mediaRegistry[clip.mediaRefId];
    if (!mediaRef) {
      pushIssue(
        issues,
        'error',
        'MISSING_MEDIA_REF',
        `${path}.mediaRefId`,
        `El clip "${clip.id}" referencia un mediaRefId inexistente en mediaRegistry: "${clip.mediaRefId}".`,
        clip.id
      );
    } else {
      if (!isMediaKindCompatible(clip.kind, mediaRef.kind)) {
        pushIssue(
          issues,
          'error',
          'MEDIA_KIND_MISMATCH',
          `${path}.mediaRefId`,
          `El clip "${clip.id}" es de tipo "${clip.kind}" pero la referencia "${mediaRef.id}" es "${mediaRef.kind}".`,
          clip.id
        );
      }

      if (
        !clip.loopSource &&
        mediaRef.durationFrames !== undefined &&
        Number.isInteger(clip.sourceOutFrame) &&
        clip.sourceOutFrame > mediaRef.durationFrames
      ) {
        pushIssue(
          issues,
          'error',
          'SOURCE_EXCEEDS_MEDIA_DURATION',
          `${path}.sourceOutFrame`,
          `sourceOutFrame (${clip.sourceOutFrame}) excede la duración de "${mediaRef.id}" (${mediaRef.durationFrames} frames).`,
          clip.id
        );
      }

      if (assetById && !mediaRef.assetId.startsWith('scene-video-') && !assetById.has(mediaRef.assetId)) {
        pushIssue(
          issues,
          'warning',
          'MEDIA_ASSET_NOT_FOUND_IN_LIBRARY',
          `${path}.mediaRefId`,
          `El recurso "${mediaRef.assetId}" referenciado por "${clip.id}" no está cargado en mediaAssets.`,
          clip.id
        );
      }
    }
  } else if (clip.kind === 'audio') {
    pushIssue(
      issues,
      'warning',
      'MISSING_MEDIA_REF',
      `${path}.mediaRefId`,
      `Clip de audio "${clip.id}" sin mediaRefId asociado.`,
      clip.id
    );
  }
}

function validateVideoTrack(
  track: VideoTrack,
  trackIndex: number,
  sequenceDurationFrames: number,
  edl: EDLDocument,
  assetById: Map<string, MediaAsset> | null,
  seenClipIds: Set<string>,
  seenTransitionIds: Set<string>,
  issues: EDLValidationIssue[]
): void {
  const trackPath = `sequence.videoTracks[${trackIndex}]`;
  const clipById = new Map<string, EDLClip>();

  track.clips.forEach((clip, clipIdx) => {
    const clipPath = `${trackPath}.clips[${clipIdx}]`;
    if (seenClipIds.has(clip.id)) {
      pushIssue(
        issues,
        'error',
        'DUPLICATE_CLIP_ID',
        `${clipPath}.id`,
        `ID de clip duplicado en la secuencia: "${clip.id}".`,
        clip.id
      );
    } else {
      seenClipIds.add(clip.id);
    }
    clipById.set(clip.id, clip);
    validateClipCommon(clip, track.id, clipPath, sequenceDurationFrames, edl, assetById, issues);
  });

  // Validar transiciones dentro de la pista
  const allowedTransitionPairs = new Set<string>();

  track.transitions.forEach((tr, trIdx) => {
    const trPath = `${trackPath}.transitions[${trIdx}]`;
    if (seenTransitionIds.has(tr.id)) {
      pushIssue(
        issues,
        'error',
        'DUPLICATE_TRANSITION_ID',
        `${trPath}.id`,
        `ID de transición duplicado: "${tr.id}".`,
        tr.id
      );
    } else {
      seenTransitionIds.add(tr.id);
    }

    if (!Number.isInteger(tr.durationFrames) || tr.durationFrames < 0) {
      pushIssue(
        issues,
        'error',
        'INVALID_TRANSITION',
        `${trPath}.durationFrames`,
        `Duración de transición inválida en "${tr.id}": ${String(tr.durationFrames)}.`,
        tr.id
      );
    }

    const fromClip = clipById.get(tr.fromClipId);
    const toClip = clipById.get(tr.toClipId);
    if (!fromClip || !toClip || tr.fromClipId === tr.toClipId) {
      pushIssue(
        issues,
        'error',
        'DANGLING_TRANSITION_CLIP',
        trPath,
        `La transición "${tr.id}" debe enlazar dos clips válidos y distintos en "${track.id}".`,
        tr.id
      );
      return;
    }

    const maxAllowedFrames = Math.min(fromClip.durationFrames, toClip.durationFrames);
    if (tr.durationFrames > maxAllowedFrames) {
      pushIssue(
        issues,
        'error',
        'TRANSITION_EXCEEDS_CLIPS',
        `${trPath}.durationFrames`,
        `La transición "${tr.id}" (${tr.durationFrames} frames) supera la duración del clip más corto (${maxAllowedFrames} frames).`,
        tr.id
      );
    }

    allowedTransitionPairs.add(`${fromClip.id}->${toClip.id}`);
    allowedTransitionPairs.add(`${toClip.id}->${fromClip.id}`);
  });

  // Regla de solapamiento intra-pista en vídeo: prohibido salvo cobertura explícita por transición
  const sorted = [...track.clips].sort((a, b) => a.startFrame - b.startFrame);
  for (let i = 0; i < sorted.length; i++) {
    const a = sorted[i];
    for (let j = i + 1; j < sorted.length; j++) {
      const b = sorted[j];
      if (b.startFrame >= a.startFrame + a.durationFrames) break;
      if (!clipsOverlap(a, b)) continue;

      const pairKey = `${a.id}->${b.id}`;
      const overlapFrames =
        Math.min(a.startFrame + a.durationFrames, b.startFrame + b.durationFrames) -
        Math.max(a.startFrame, b.startFrame);

      const coveringTransition = track.transitions.find(
        (tr) =>
          (tr.fromClipId === a.id && tr.toClipId === b.id) ||
          (tr.fromClipId === b.id && tr.toClipId === a.id)
      );

      if (
        allowedTransitionPairs.has(pairKey) &&
        coveringTransition &&
        coveringTransition.durationFrames >= overlapFrames
      ) {
        continue;
      }

      pushIssue(
        issues,
        'error',
        'ILLEGAL_VIDEO_OVERLAP',
        trackPath,
        `Solapamiento ilegal intra-pista de vídeo en "${track.id}" entre "${a.id}" y "${b.id}" (${overlapFrames} frames) sin transición que lo cubra.`,
        b.id
      );
    }
  }
}

function validateAudioTrack(
  track: AudioTrack,
  trackIndex: number,
  sequenceDurationFrames: number,
  edl: EDLDocument,
  assetById: Map<string, MediaAsset> | null,
  seenClipIds: Set<string>,
  issues: EDLValidationIssue[]
): void {
  const trackPath = `sequence.audioTracks[${trackIndex}]`;

  if (!Number.isFinite(track.volume) || track.volume < 0 || track.volume > 1.5) {
    pushIssue(
      issues,
      'error',
      'INVALID_AUDIO_MIX_CONFIG',
      `${trackPath}.volume`,
      `Volumen de pista "${track.id}" fuera de rango [0, 1.5]: ${String(track.volume)}.`,
      track.id
    );
  }

  track.clips.forEach((clip, clipIdx) => {
    const clipPath = `${trackPath}.clips[${clipIdx}]`;
    if (seenClipIds.has(clip.id)) {
      pushIssue(
        issues,
        'error',
        'DUPLICATE_CLIP_ID',
        `${clipPath}.id`,
        `ID de clip duplicado en la secuencia: "${clip.id}".`,
        clip.id
      );
    } else {
      seenClipIds.add(clip.id);
    }
    validateClipCommon(clip, track.id, clipPath, sequenceDurationFrames, edl, assetById, issues);
  });

  // Solapamiento intra-pista en audio es legal (mezcla aditiva / J-L cuts); advertir solo duplicado exacto
  const seenSignatures = new Set<string>();
  for (const clip of track.clips) {
    if (!clip.mediaRefId) continue;
    const signature = `${clip.mediaRefId}:${clip.startFrame}:${clip.sourceInFrame}:${clip.durationFrames}`;
    if (seenSignatures.has(signature)) {
      pushIssue(
        issues,
        'warning',
        'DUPLICATE_AUDIO_EVENT',
        trackPath,
        `Posible evento de audio duplicado en "${track.id}": mismo medio "${clip.mediaRefId}" y ventana temporal (frame ${clip.startFrame}).`,
        clip.id
      );
    } else {
      seenSignatures.add(signature);
    }
  }
}

/**
 * Valida técnicamente un `EDLDocument` de forma pura y determinista.
 */
export function validateEdlDocument(
  edl: EDLDocument,
  mediaAssets?: MediaAsset[]
): EDLValidationResult {
  const issues: EDLValidationIssue[] = [];
  const assetById = mediaAssets ? new Map(mediaAssets.map((a) => [a.id, a])) : null;

  if (edl.schemaVersion !== '1.0') {
    pushIssue(
      issues,
      'error',
      'INVALID_SCHEMA_VERSION',
      'schemaVersion',
      `Versión de esquema EDL no soportada: ${String(edl.schemaVersion)}.`
    );
  }

  if (!edl.edlId || !edl.projectId) {
    pushIssue(
      issues,
      'error',
      'MISSING_EDL_ID',
      'edlId',
      'EDLDocument requiere edlId y projectId no vacíos.'
    );
  }

  const { sequence } = edl;
  if (!isSupportedFps(sequence.fps)) {
    pushIssue(
      issues,
      'error',
      'INVALID_FPS',
      'sequence.fps',
      `FPS no soportado: ${String(sequence.fps)}. Valores admitidos: 23.976, 24, 25, 29.97, 30, 50, 59.94, 60.`
    );
  }

  if (sequence.fpsRational !== undefined) {
    if (!isValidRationalRate(sequence.fpsRational) || !isSupportedFps(sequence.fpsRational)) {
      pushIssue(
        issues,
        'error',
        'INVALID_FPS',
        'sequence.fpsRational',
        `fpsRational inválido o no soportado: ${JSON.stringify(sequence.fpsRational)}.`
      );
    }
  }

  if (!isValidTimebase(sequence.timebase)) {
    pushIssue(
      issues,
      'error',
      'INVALID_TIMEBASE',
      'sequence.timebase',
      'Timebase inválido en la secuencia (num y den deben ser enteros > 0).'
    );
  } else {
    if (!isSupportedTimebase(sequence.timebase)) {
      pushIssue(
        issues,
        'error',
        'INVALID_TIMEBASE',
        'sequence.timebase',
        `Timebase (${sequence.timebase.num}/${sequence.timebase.den}) no corresponde a una frecuencia soportada en EDL v1.1.`
      );
    }
    if (isSupportedFps(sequence.fps) && !timebaseMatchesFps(sequence.timebase, sequence.fps)) {
      pushIssue(
        issues,
        'error',
        'TIMEBASE_FPS_MISMATCH',
        'sequence.timebase',
        `Timebase (${sequence.timebase.num}/${sequence.timebase.den}) no corresponde a fps=${sequence.fps}.`
      );
    }
    if (
      sequence.fpsRational !== undefined &&
      isValidRationalRate(sequence.fpsRational) &&
      sequence.fpsRational.num * sequence.timebase.num !==
        sequence.fpsRational.den * sequence.timebase.den
    ) {
      pushIssue(
        issues,
        'error',
        'TIMEBASE_FPS_MISMATCH',
        'sequence.fpsRational',
        `fpsRational (${sequence.fpsRational.num}/${sequence.fpsRational.den}) discrepa del timebase (${sequence.timebase.num}/${sequence.timebase.den}).`
      );
    }
    if (
      sequence.fpsRational !== undefined &&
      isValidRationalRate(sequence.fpsRational) &&
      isSupportedFps(sequence.fps) &&
      !timebaseMatchesFps(rationalFpsToTimebase(sequence.fpsRational), sequence.fps)
    ) {
      pushIssue(
        issues,
        'error',
        'TIMEBASE_FPS_MISMATCH',
        'sequence.fpsRational',
        `fpsRational (${sequence.fpsRational.num}/${sequence.fpsRational.den}) no coincide con fps=${sequence.fps}.`
      );
    }
  }

  if (!Number.isInteger(sequence.durationFrames) || sequence.durationFrames < 0) {
    pushIssue(
      issues,
      'error',
      'INVALID_SEQUENCE_DURATION',
      'sequence.durationFrames',
      `durationFrames de secuencia inválido: ${String(sequence.durationFrames)}.`
    );
  } else if (sequence.durationFrames === 0) {
    pushIssue(
      issues,
      'warning',
      'EMPTY_SEQUENCE',
      'sequence.durationFrames',
      'La secuencia EDL tiene duración 0 frames (proyecto vacío o sin escenas).'
    );
  }

  if (
    !Number.isFinite(sequence.canvas.width) ||
    sequence.canvas.width <= 0 ||
    !Number.isFinite(sequence.canvas.height) ||
    sequence.canvas.height <= 0
  ) {
    pushIssue(
      issues,
      'error',
      'INVALID_CANVAS_DIMENSIONS',
      'sequence.canvas',
      'Dimensiones del lienzo inválidas.'
    );
  }

  // Validar mediaRegistry
  const seenRegistryAssetIds = new Set<string>();
  for (const [key, ref] of Object.entries(edl.mediaRegistry)) {
    if (key !== ref.id || !ref.id || !ref.assetId) {
      pushIssue(
        issues,
        'error',
        'INVALID_MEDIA_REF',
        `mediaRegistry.${key}`,
        `Referencia de medio inválida o clave desalineada: key="${key}", id="${ref.id}".`,
        ref.id
      );
    }
    if (seenRegistryAssetIds.has(ref.id)) {
      pushIssue(
        issues,
        'error',
        'DUPLICATE_MEDIA_REF_ID',
        `mediaRegistry.${key}`,
        `ID duplicado en mediaRegistry: "${ref.id}".`,
        ref.id
      );
    } else {
      seenRegistryAssetIds.add(ref.id);
    }
    if (ref.durationFrames !== undefined && (!Number.isInteger(ref.durationFrames) || ref.durationFrames < 1)) {
      pushIssue(
        issues,
        'error',
        'INVALID_MEDIA_REF',
        `mediaRegistry.${key}.durationFrames`,
        `durationFrames inválido en mediaRegistry["${key}"]: ${String(ref.durationFrames)}.`,
        ref.id
      );
    }
  }

  // Validar mezcla de audio
  const mix = sequence.audioMix;
  if (
    !Number.isFinite(mix.masterVolume) ||
    mix.masterVolume < 0 ||
    mix.masterVolume > 1.5 ||
    !Number.isFinite(mix.duckLevel) ||
    mix.duckLevel < 0.05 ||
    mix.duckLevel > 1.0 ||
    !Number.isFinite(mix.embeddedVideoTrack.volume) ||
    mix.embeddedVideoTrack.volume < 0 ||
    mix.embeddedVideoTrack.volume > 1.5
  ) {
    pushIssue(
      issues,
      'error',
      'INVALID_AUDIO_MIX_CONFIG',
      'sequence.audioMix',
      'Parámetros globales de audioMix fuera de los límites seguros del motor.'
    );
  }

  const seenTrackIds = new Set<string>();
  const seenClipIds = new Set<string>();
  const seenTransitionIds = new Set<string>();

  sequence.videoTracks.forEach((track, idx) => {
    if (seenTrackIds.has(track.id)) {
      pushIssue(
        issues,
        'error',
        'DUPLICATE_TRACK_ID',
        `sequence.videoTracks[${idx}].id`,
        `ID de pista duplicado: "${track.id}".`,
        track.id
      );
    } else {
      seenTrackIds.add(track.id);
    }
    validateVideoTrack(
      track,
      idx,
      sequence.durationFrames,
      edl,
      assetById,
      seenClipIds,
      seenTransitionIds,
      issues
    );
  });

  sequence.audioTracks.forEach((track, idx) => {
    if (seenTrackIds.has(track.id)) {
      pushIssue(
        issues,
        'error',
        'DUPLICATE_TRACK_ID',
        `sequence.audioTracks[${idx}].id`,
        `ID de pista duplicado: "${track.id}".`,
        track.id
      );
    } else {
      seenTrackIds.add(track.id);
    }
    validateAudioTrack(
      track,
      idx,
      sequence.durationFrames,
      edl,
      assetById,
      seenClipIds,
      issues
    );
  });

  // Validar subtítulos
  const seenSubtitleIds = new Set<string>();
  const sortedSubs = [...sequence.subtitles].sort((a, b) => a.startFrame - b.startFrame);

  sequence.subtitles.forEach((sub, idx) => {
    const subPath = `sequence.subtitles[${idx}]`;
    if (seenSubtitleIds.has(sub.id)) {
      pushIssue(
        issues,
        'error',
        'DUPLICATE_SUBTITLE_ID',
        `${subPath}.id`,
        `ID de subtítulo duplicado: "${sub.id}".`,
        sub.id
      );
    } else {
      seenSubtitleIds.add(sub.id);
    }

    if (
      !Number.isInteger(sub.startFrame) ||
      sub.startFrame < 0 ||
      !Number.isInteger(sub.durationFrames) ||
      sub.durationFrames < 1
    ) {
      pushIssue(
        issues,
        'error',
        'INVALID_SUBTITLE_RANGE',
        subPath,
        `Subtítulo "${sub.id}" con startFrame/durationFrames inválidos.`,
        sub.id
      );
    } else if (
      sequence.durationFrames >= 0 &&
      sub.startFrame + sub.durationFrames > sequence.durationFrames
    ) {
      pushIssue(
        issues,
        'error',
        'SUBTITLE_EXCEEDS_SEQUENCE',
        subPath,
        `El subtítulo "${sub.id}" excede durationFrames de la secuencia.`,
        sub.id
      );
    }
  });

  for (let i = 0; i < sortedSubs.length - 1; i++) {
    const curr = sortedSubs[i];
    const next = sortedSubs[i + 1];
    if (
      Number.isInteger(curr.startFrame) &&
      Number.isInteger(curr.durationFrames) &&
      next.startFrame < curr.startFrame + curr.durationFrames
    ) {
      pushIssue(
        issues,
        'warning',
        'OVERLAPPING_SUBTITLES',
        'sequence.subtitles',
        `Los subtítulos "${curr.id}" y "${next.id}" se solapan en frames.`,
        next.id
      );
    }
  }

  const errors = issues.filter((issue) => issue.severity === 'error');
  const warnings = issues.filter((issue) => issue.severity === 'warning');
  const totalClipCount =
    sequence.videoTracks.reduce((sum, t) => sum + t.clips.length, 0) +
    sequence.audioTracks.reduce((sum, t) => sum + t.clips.length, 0);

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    issues,
    summary: {
      errorCount: errors.length,
      warningCount: warnings.length,
      videoTrackCount: sequence.videoTracks.length,
      audioTrackCount: sequence.audioTracks.length,
      totalClipCount,
      subtitleCount: sequence.subtitles.length,
      mediaRefCount: Object.keys(edl.mediaRegistry).length,
    },
  };
}
