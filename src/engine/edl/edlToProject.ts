// Integración segura EDL → Project (Fase D).
//
// Convierte un `EDLDocument` aprobado en un `Project` editable preservando
// aritmética temporal racional (incluidos clips sub-segundo y 23.976/29.97/59.94 fps),
// pistas V1/V2, subtítulos, transiciones, transformaciones, velocidad, referencias de
// medios con `File`/`Blob` reales (sin URLs `blob:` efímeras) y el contrato exacto del
// motor de audio P0 (`audioTrack.ts`).
//
// Bloquea explícitamente propuestas no aprobadas, huellas modificadas/caducadas o
// propiedades EDL sin representación exacta en `Project`, sin pérdidas silenciosas ni
// mutación del proyecto origen.

import type {
  ClipAnimation,
  ClipTransition,
  GuidedAutoDirectorProfile,
  MediaAsset,
  Project,
  Scene,
  SubtitleCue,
  TimelineClip,
  TimelineTrack,
  TransitionType,
} from '../../types';
import type {
  AudioTrack,
  EDLClip,
  EDLDocument,
  MediaReference,
  Subtitle,
  Timebase,
  Transition,
} from '../../types/edl';
import {
  DEFAULT_SFX_VOLUME,
  TRACK_A1_ID,
  TRACK_A2_ID,
  TRACK_A3_ID,
  VIDEO_AUDIO_TRACK_ID,
} from '../audioTrack';
import { AUTO_DIRECTOR_RULES_VERSION } from './autoDirector';
import { projectToEdl } from './projectAdapter';
import {
  computeDeterministicHash,
  deterministicId,
  framesToMs,
  framesToSeconds,
  rationalFpsToDisplayNumber,
  resolveSequenceTimebase,
  timebaseToRationalFps,
} from './timebase';
import { validateEdlDocument } from './validator';
import { cloneProjectSnapshot } from '../../services/timeline/timelineEngine';

export type EdlCompatibilityIssueCode =
  | 'UNAPPROVED_PROPOSAL'
  | 'APPROVAL_ID_MISMATCH'
  | 'APPROVAL_HASH_MISMATCH'
  | 'APPROVAL_CONTENT_MISMATCH'
  | 'HASH_VERIFICATION_FAILED'
  | 'PROJECT_ID_MISMATCH'
  | 'INVALID_EDL'
  | 'EMPTY_SEQUENCE'
  | 'EMPTY_V1_TRACK'
  | 'V1_NON_CONTIGUOUS_OR_GAPS'
  | 'UNSUPPORTED_EXTRA_VIDEO_TRACKS'
  | 'UNSUPPORTED_V2_TRANSITIONS'
  | 'NON_ADJACENT_V1_TRANSITION'
  | 'DUPLICATE_V1_TRANSITION_TARGET'
  | 'SUBTITLE_OUTSIDE_V1_SCENE_WINDOW'
  | 'HETEROGENEOUS_SUBTITLE_STYLE'
  | 'UNREPRESENTABLE_SUBTITLE_SPEAKER'
  | 'UNSUPPORTED_EXTRA_AUDIO_TRACKS'
  | 'UNREPRESENTABLE_CLIP'
  | 'POST_CONVERSION_VALIDATION_FAILED';

export interface EdlCompatibilityIssue {
  code: EdlCompatibilityIssueCode;
  severity: 'error' | 'warning';
  message: string;
  path?: string;
  entityId?: string;
}

export interface EdlCompatibilityReport {
  compatible: boolean;
  approvalValid: boolean;
  validationValid: boolean;
  errors: EdlCompatibilityIssue[];
  warnings: EdlCompatibilityIssue[];
  issues: EdlCompatibilityIssue[];
  summary: {
    v1Clips: number;
    v2Clips: number;
    transitions: number;
    subtitles: number;
    audioTracks: number;
    missingMediaCount: number;
  };
}

export interface EdlToProjectOptions {
  /** Por defecto `true`: exige `project.guidedProduction.approvedProposal` coincidente. */
  requireApproved?: boolean;
  /** Por defecto `true`: verifica que `edl.deterministicHash` coincida con su contenido real. */
  verifyHash?: boolean;
  /** Timestamp opcional para pruebas deterministas. */
  nowMs?: number;
}

export interface EdlToProjectResult {
  success: boolean;
  project: Project;
  report: EdlCompatibilityReport;
  errors: string[];
  issues: EdlCompatibilityIssue[];
}

const KNOWN_PROFILES: readonly GuidedAutoDirectorProfile[] = [
  'narrative',
  'dynamic',
  'educational',
  'promotional',
];

function isEphemeralBlobUrl(url: string | undefined): boolean {
  return typeof url === 'string' && url.trim().toLowerCase().startsWith('blob:');
}

function sanitizePersistentUrl(url: string | undefined): string {
  if (!url || isEphemeralBlobUrl(url)) return '';
  return url;
}

function sanitizeOptionalPersistentUrl(url: string | undefined): string | undefined {
  if (!url || isEphemeralBlobUrl(url)) return undefined;
  return url;
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

function mapEdlTransitionToScene(type: TransitionType | undefined): Scene['transition'] {
  switch (type) {
    case 'cut':
    case undefined:
      return 'Cut';
    case 'slide-left':
    case 'slide-right':
    case 'slide-up':
    case 'slide-down':
      return 'Slide';
    case 'zoom-in':
    case 'zoom-out':
      return 'Zoom';
    case 'fade':
    case 'crossfade':
    case 'wipe-left':
    case 'wipe-right':
    case 'fade-to-black':
    case 'fade-from-black':
    default:
      return 'Fade';
  }
}

function clipUsesDefaultAudioTimingAndEnvelope(clip: EDLClip, expectedGain: number): boolean {
  const a = clip.audio;
  if (!a) return clip.sourceInFrame === 0 && clip.playbackRate === 1;
  return (
    !a.isMuted &&
    Math.abs(a.gain - expectedGain) < 1e-6 &&
    a.fadeInFrames === 0 &&
    a.fadeOutFrames === 0 &&
    a.jCutFrames === 0 &&
    a.lCutFrames === 0 &&
    clip.sourceInFrame === 0 &&
    clip.playbackRate === 1
  );
}

function cloneAnimations(animations: ClipAnimation[] | undefined): ClipAnimation[] | undefined {
  if (!animations || animations.length === 0) return undefined;
  return animations.map((anim) => ({
    property: anim.property,
    keyframes: anim.keyframes.map((kf) => ({ ...kf })),
  }));
}

/**
 * Huella canónica del contenido completo del `EDLDocument` para detectar cualquier
 * modificación posterior a la aprobación humana.
 */
export function computeEdlContentFingerprint(edl: EDLDocument): string {
  return computeDeterministicHash(edl);
}

/**
 * Verifica que `edl.deterministicHash` corresponde realmente al payload del EDL,
 * contemplando tanto propuestas generadas por `buildAutoDirectorProposal` como
 * documentos adaptados mediante `projectToEdl`.
 */
export function verifyEdlDeterministicHash(
  edl: EDLDocument,
  profileHint?: GuidedAutoDirectorProfile
): boolean {
  if (!edl.deterministicHash || typeof edl.deterministicHash !== 'string') {
    return false;
  }

  const projectAdapterHash = computeDeterministicHash({
    schemaVersion: edl.schemaVersion,
    projectId: edl.projectId,
    metadata: edl.metadata,
    mediaRegistry: edl.mediaRegistry,
    sequence: edl.sequence,
    defaultRenderProfile: edl.defaultRenderProfile,
  });

  if (projectAdapterHash === edl.deterministicHash) {
    return true;
  }

  const candidateProfiles: GuidedAutoDirectorProfile[] = profileHint
    ? [profileHint, ...KNOWN_PROFILES.filter((p) => p !== profileHint)]
    : [...KNOWN_PROFILES];

  for (const profile of candidateProfiles) {
    const directorHash = computeDeterministicHash({
      schemaVersion: edl.schemaVersion,
      projectId: edl.projectId,
      revision: edl.revision,
      rulesVersion: AUTO_DIRECTOR_RULES_VERSION,
      profile,
      metadata: edl.metadata,
      mediaRegistry: edl.mediaRegistry,
      sequence: edl.sequence,
      defaultRenderProfile: edl.defaultRenderProfile,
    });
    if (directorHash === edl.deterministicHash) {
      return true;
    }
  }

  return false;
}

/**
 * Comprueba que el `EDLDocument` cuenta con aprobación humana vigente registrada en el
 * proyecto y que no ha sufrido alteraciones posteriores ni deriva de huella.
 */
export function verifyApprovedEdlProposal(
  project: Project,
  edl: EDLDocument
): EdlCompatibilityIssue[] {
  const issues: EdlCompatibilityIssue[] = [];
  const approved = project.guidedProduction?.approvedProposal;

  if (!approved) {
    issues.push({
      code: 'UNAPPROVED_PROPOSAL',
      severity: 'error',
      message:
        'Solo se puede convertir e integrar una propuesta EDL previamente aprobada en la vista previa.',
      path: 'guidedProduction.approvedProposal',
    });
    return issues;
  }

  if (edl.projectId !== project.id) {
    issues.push({
      code: 'PROJECT_ID_MISMATCH',
      severity: 'error',
      message: `La propuesta EDL pertenece al proyecto "${edl.projectId}" y no al proyecto activo "${project.id}".`,
      path: 'projectId',
      entityId: edl.edlId,
    });
  }

  if (approved.edlId !== edl.edlId) {
    issues.push({
      code: 'APPROVAL_ID_MISMATCH',
      severity: 'error',
      message: `El edlId recibido ("${edl.edlId}") no coincide con la propuesta aprobada ("${approved.edlId}").`,
      path: 'edlId',
      entityId: edl.edlId,
    });
  }

  if (!edl.deterministicHash || approved.deterministicHash !== edl.deterministicHash) {
    issues.push({
      code: 'APPROVAL_HASH_MISMATCH',
      severity: 'error',
      message:
        'La huella determinista del EDL no coincide con la propuesta aprobada (propuesta caducada o alterada).',
      path: 'deterministicHash',
      entityId: edl.edlId,
    });
  }

  if (computeEdlContentFingerprint(approved.edl) !== computeEdlContentFingerprint(edl)) {
    issues.push({
      code: 'APPROVAL_CONTENT_MISMATCH',
      severity: 'error',
      message:
        'El contenido del EDL difiere de la instantánea aprobada por el usuario; vuelve a aprobar la propuesta antes de aplicarla.',
      path: 'sequence',
      entityId: edl.edlId,
    });
  }

  if (!verifyEdlDeterministicHash(edl, approved.profile)) {
    issues.push({
      code: 'HASH_VERIFICATION_FAILED',
      severity: 'error',
      message:
        'La huella deterministicHash no coincide con el contenido del EDLDocument (integridad comprometida).',
      path: 'deterministicHash',
      entityId: edl.edlId,
    });
  }

  return issues;
}

function findContainingV1Clip(
  subtitle: Subtitle,
  sortedV1Clips: EDLClip[]
): EDLClip | null {
  const subStart = subtitle.startFrame;
  const subEnd = subtitle.startFrame + subtitle.durationFrames;

  if (subtitle.sceneId) {
    const byScene = sortedV1Clips.find((clip) => clip.sceneId === subtitle.sceneId);
    if (
      byScene &&
      subStart >= byScene.startFrame &&
      subEnd <= byScene.startFrame + byScene.durationFrames
    ) {
      return byScene;
    }
  }

  for (const clip of sortedV1Clips) {
    const clipEnd = clip.startFrame + clip.durationFrames;
    if (subStart >= clip.startFrame && subEnd <= clipEnd) {
      return clip;
    }
  }

  return null;
}

/**
 * Audita de forma pura si un `EDLDocument` puede representarse de forma exacta en
 * `Project` sin pérdidas silenciosas de estructura, tiempos, pistas o estilo.
 */
export function analyzeEdlToProjectCompatibility(
  edl: EDLDocument,
  baseProject: Project,
  options: EdlToProjectOptions = {}
): EdlCompatibilityReport {
  const issues: EdlCompatibilityIssue[] = [];
  const requireApproved = options.requireApproved !== false;
  const verifyHash = options.verifyHash !== false;

  if (edl.projectId !== baseProject.id) {
    issues.push({
      code: 'PROJECT_ID_MISMATCH',
      severity: 'error',
      message: `El EDL ("${edl.projectId}") no corresponde al proyecto destino ("${baseProject.id}").`,
      path: 'projectId',
      entityId: edl.edlId,
    });
  }

  let approvalValid = true;
  if (requireApproved) {
    const approvalIssues = verifyApprovedEdlProposal(baseProject, edl);
    for (const issue of approvalIssues) {
      if (!issues.some((existing) => existing.code === issue.code)) {
        issues.push(issue);
      }
    }
    approvalValid = approvalIssues.length === 0;
  } else if (verifyHash) {
    const profileHint = baseProject.guidedProduction?.approvedProposal?.profile;
    if (!verifyEdlDeterministicHash(edl, profileHint)) {
      issues.push({
        code: 'HASH_VERIFICATION_FAILED',
        severity: 'error',
        message:
          'La huella deterministicHash del EDL no corresponde a su contenido actual.',
        path: 'deterministicHash',
        entityId: edl.edlId,
      });
    }
  }

  const validation = validateEdlDocument(edl, baseProject.mediaAssets);
  for (const err of validation.errors) {
    issues.push({
      code: 'INVALID_EDL',
      severity: 'error',
      message: err.message,
      path: err.path,
      entityId: err.entityId,
    });
  }
  for (const warn of validation.warnings) {
    issues.push({
      code: 'INVALID_EDL',
      severity: 'warning',
      message: warn.message,
      path: warn.path,
      entityId: warn.entityId,
    });
  }

  const seq = edl.sequence;
  if (!Number.isInteger(seq.durationFrames) || seq.durationFrames <= 0) {
    issues.push({
      code: 'EMPTY_SEQUENCE',
      severity: 'error',
      message: 'No se puede convertir un EDL vacío (durationFrames <= 0).',
      path: 'sequence.durationFrames',
    });
  }

  const extraVideoTracks = seq.videoTracks.filter(
    (t) =>
      t.id !== 'track-v1' &&
      t.id !== 'track-v2' &&
      (t.clips.length > 0 || t.transitions.length > 0)
  );
  if (extraVideoTracks.length > 0) {
    issues.push({
      code: 'UNSUPPORTED_EXTRA_VIDEO_TRACKS',
      severity: 'error',
      message: `El modelo Project solo representa V1 y V2; pistas no representables detectadas: ${extraVideoTracks
        .map((t) => t.id)
        .join(', ')}.`,
      path: 'sequence.videoTracks',
      entityId: extraVideoTracks[0].id,
    });
  }

  const v1Track = seq.videoTracks.find((t) => t.id === 'track-v1');
  const v2Track = seq.videoTracks.find((t) => t.id === 'track-v2');

  if (!v1Track || v1Track.clips.length === 0) {
    issues.push({
      code: 'EMPTY_V1_TRACK',
      severity: 'error',
      message: 'La secuencia EDL debe contener al menos un clip en la pista principal track-v1.',
      path: 'sequence.videoTracks',
    });
  }

  const sortedV1 = v1Track
    ? [...v1Track.clips].sort((a, b) => a.startFrame - b.startFrame)
    : [];

  if (sortedV1.length > 0) {
    if (sortedV1[0].startFrame !== 0) {
      issues.push({
        code: 'V1_NON_CONTIGUOUS_OR_GAPS',
        severity: 'error',
        message: `El primer plano de track-v1 comienza en el frame ${sortedV1[0].startFrame}; las escenas de Project requieren inicio exacto en 0 sin huecos.`,
        path: 'sequence.videoTracks[0].clips[0].startFrame',
        entityId: sortedV1[0].id,
      });
    }

    for (let i = 1; i < sortedV1.length; i++) {
      const prev = sortedV1[i - 1];
      const curr = sortedV1[i];
      const expectedStart = prev.startFrame + prev.durationFrames;
      if (curr.startFrame !== expectedStart) {
        issues.push({
          code: 'V1_NON_CONTIGUOUS_OR_GAPS',
          severity: 'error',
          message: `Hueco o solape incompatible en track-v1 entre "${prev.id}" (fin=${expectedStart}) y "${curr.id}" (inicio=${curr.startFrame}).`,
          path: `sequence.videoTracks[0].clips[${i}].startFrame`,
          entityId: curr.id,
        });
      }
    }

    const lastClip = sortedV1[sortedV1.length - 1];
    const v1TotalFrames = lastClip.startFrame + lastClip.durationFrames;
    if (seq.durationFrames > 0 && v1TotalFrames !== seq.durationFrames) {
      issues.push({
        code: 'V1_NON_CONTIGUOUS_OR_GAPS',
        severity: 'error',
        message: `La pista track-v1 cubre ${v1TotalFrames} frames pero la secuencia declara ${seq.durationFrames} frames; no se permiten colas vacías en Project.`,
        path: 'sequence.durationFrames',
      });
    }
  }

  for (const clip of [...sortedV1, ...(v2Track?.clips ?? [])]) {
    if (clip.kind === 'text' && clip.mediaRefId) {
      issues.push({
        code: 'UNREPRESENTABLE_CLIP',
        severity: 'error',
        message: `El clip de texto "${clip.id}" referencia un medio incompatible (${clip.mediaRefId}).`,
        path: `clip.${clip.id}`,
        entityId: clip.id,
      });
    }
  }

  if (v2Track && v2Track.transitions.length > 0) {
    issues.push({
      code: 'UNSUPPORTED_V2_TRANSITIONS',
      severity: 'error',
      message: 'Las transiciones en track-v2 no tienen representación equivalente en Project.',
      path: 'sequence.videoTracks[1].transitions',
      entityId: v2Track.transitions[0].id,
    });
  }

  if (v1Track && v1Track.transitions.length > 0 && sortedV1.length > 0) {
    const v1IndexById = new Map(sortedV1.map((c, idx) => [c.id, idx]));
    const seenTargets = new Set<string>();

    for (const tr of v1Track.transitions) {
      const fromIdx = v1IndexById.get(tr.fromClipId);
      const toIdx = v1IndexById.get(tr.toClipId);
      if (fromIdx === undefined || toIdx === undefined || toIdx !== fromIdx + 1) {
        issues.push({
          code: 'NON_ADJACENT_V1_TRANSITION',
          severity: 'error',
          message: `La transición "${tr.id}" (${tr.fromClipId} → ${tr.toClipId}) debe enlazar dos clips consecutivos en track-v1.`,
          path: 'sequence.videoTracks[0].transitions',
          entityId: tr.id,
        });
      }
      if (seenTargets.has(tr.toClipId)) {
        issues.push({
          code: 'DUPLICATE_V1_TRANSITION_TARGET',
          severity: 'error',
          message: `Múltiples transiciones apuntan al mismo clip entrante "${tr.toClipId}" en track-v1.`,
          path: 'sequence.videoTracks[0].transitions',
          entityId: tr.id,
        });
      }
      seenTargets.add(tr.toClipId);
    }
  }

  // Subtítulos: deben caer dentro de un único plano V1 y usar estilo uniforme + sin speaker
  let styleSignature: string | null = null;
  for (let i = 0; i < seq.subtitles.length; i++) {
    const sub = seq.subtitles[i];
    if (sub.speaker && sub.speaker.trim().length > 0) {
      issues.push({
        code: 'UNREPRESENTABLE_SUBTITLE_SPEAKER',
        severity: 'error',
        message: `El subtítulo "${sub.id}" define speaker="${sub.speaker}", que no existe en Scene.subtitles ni en SubtitleCue.`,
        path: `sequence.subtitles[${i}].speaker`,
        entityId: sub.id,
      });
    }

    if (sortedV1.length > 0 && !findContainingV1Clip(sub, sortedV1)) {
      issues.push({
        code: 'SUBTITLE_OUTSIDE_V1_SCENE_WINDOW',
        severity: 'error',
        message: `El subtítulo "${sub.id}" (${sub.startFrame}..${
          sub.startFrame + sub.durationFrames
        }) cae fuera o cruza límites entre escenas de track-v1.`,
        path: `sequence.subtitles[${i}]`,
        entityId: sub.id,
      });
    }

    if (sub.style && (sub.style.fontFamily || sub.style.color)) {
      const sig = JSON.stringify({
        fontFamily: sub.style.fontFamily ?? null,
        color: sub.style.color ?? null,
      });
      if (styleSignature === null) {
        styleSignature = sig;
      } else if (styleSignature !== sig) {
        issues.push({
          code: 'HETEROGENEOUS_SUBTITLE_STYLE',
          severity: 'error',
          message:
            'Los subtítulos tienen estilos heterogéneos por línea; Project solo admite un estilo tipográfico global en settings.',
          path: `sequence.subtitles[${i}].style`,
          entityId: sub.id,
        });
      }
    }
  }

  // Pistas de audio: el motor P0 solo mezcla A1, A2, A3 y vídeo embebido (V1/V2)
  const extraAudioTracks = seq.audioTracks.filter(
    (t) =>
      t.id !== TRACK_A1_ID &&
      t.id !== TRACK_A2_ID &&
      t.id !== TRACK_A3_ID &&
      t.clips.length > 0
  );
  if (extraAudioTracks.length > 0) {
    issues.push({
      code: 'UNSUPPORTED_EXTRA_AUDIO_TRACKS',
      severity: 'error',
      message: `El motor de audio P0 solo reproduce las pistas track-a1, track-a2 y track-a3; pistas no soportadas con clips: ${extraAudioTracks
        .map((t) => t.id)
        .join(', ')}.`,
      path: 'sequence.audioTracks',
      entityId: extraAudioTracks[0].id,
    });
  }

  const assetsById = new Map((baseProject.mediaAssets ?? []).map((a) => [a.id, a]));
  let missingMediaCount = 0;
  for (const ref of Object.values(edl.mediaRegistry)) {
    const asset = assetsById.get(ref.assetId);
    if (!asset || asset.isMissing) {
      missingMediaCount++;
    }
  }

  const errors = issues.filter((issue) => issue.severity === 'error');
  const warnings = issues.filter((issue) => issue.severity === 'warning');

  return {
    compatible: errors.length === 0,
    approvalValid,
    validationValid: validation.valid,
    errors,
    warnings,
    issues,
    summary: {
      v1Clips: sortedV1.length,
      v2Clips: v2Track?.clips.length ?? 0,
      transitions: v1Track?.transitions.length ?? 0,
      subtitles: seq.subtitles.length,
      audioTracks: seq.audioTracks.length,
      missingMediaCount,
    },
  };
}

function buildSynthesizedMissingAsset(ref: MediaReference): MediaAsset {
  return {
    id: ref.assetId,
    name: ref.name,
    type: ref.kind,
    url: '',
    mimeType: ref.mimeType,
    sizeBytes: ref.byteLength,
    ...(ref.width !== undefined ? { width: ref.width } : {}),
    ...(ref.height !== undefined ? { height: ref.height } : {}),
    ...(ref.durationMs !== undefined ? { durationSeconds: ref.durationMs / 1000 } : {}),
    ...(ref.sha256 ? { sha256: ref.sha256 } : {}),
    license: ref.license,
    provenance: ref.provenanceNote,
    createdAt: 0,
    isMissing: true,
  };
}

function buildTimelineClipFromEdlVideo(
  clip: EDLClip,
  sceneId: string | undefined,
  timebase: Timebase,
  incomingTransition?: Transition
): TimelineClip {
  const cg = clip.colorGrade;
  const clipTransition: ClipTransition | undefined = incomingTransition
    ? {
        id: incomingTransition.id,
        type: incomingTransition.type,
        durationMs: framesToMs(incomingTransition.durationFrames, timebase),
        easing: incomingTransition.easing,
        fromClipId: incomingTransition.fromClipId,
        toClipId: incomingTransition.toClipId,
      }
    : undefined;

  return {
    id: clip.id,
    name: clip.name,
    trackId: clip.trackId === 'track-v2' ? 'track-v2' : 'track-v1',
    ...(sceneId ? { sceneId } : {}),
    ...(clip.mediaRefId ? { assetId: clip.mediaRefId } : {}),
    type:
      clip.kind === 'video'
        ? 'video'
        : clip.kind === 'text'
        ? 'text'
        : 'image',
    startMs: framesToMs(clip.startFrame, timebase),
    durationMs: framesToMs(clip.durationFrames, timebase),
    offsetMs: framesToMs(clip.sourceInFrame, timebase),
    sourceOutMs: framesToMs(clip.sourceOutFrame, timebase),
    ...(clip.loopSource ? { loopSource: true } : {}),
    volume: clip.audio?.gain ?? 1.0,
    speed: clampNumber(clip.playbackRate, 0.25, 4.0, 1.0),
    opacity: clampNumber(clip.transform?.opacity, 0, 1, 1.0),
    fadeInSeconds: clip.audio ? framesToSeconds(clip.audio.fadeInFrames, timebase) : 0,
    fadeOutSeconds: clip.audio ? framesToSeconds(clip.audio.fadeOutFrames, timebase) : 0,
    jCutMs: clip.audio ? framesToMs(clip.audio.jCutFrames, timebase) : 0,
    lCutMs: clip.audio ? framesToMs(clip.audio.lCutFrames, timebase) : 0,
    muteOriginalAudio: Boolean(clip.audio?.muteEmbeddedAudio),
    isMuted: Boolean(clip.audio?.isMuted),
    isLocked: Boolean(clip.isLocked),
    transform: clip.transform
      ? {
          x: clip.transform.x,
          y: clip.transform.y,
          scale: clip.transform.scale,
          rotation: clip.transform.rotation,
        }
      : { x: 0, y: 0, scale: 1.0, rotation: 0 },
    ...(clip.transform?.framing ? { framing: clip.transform.framing } : {}),
    colorAdjustments: cg
      ? {
          brightness: (cg.brightness ?? 1.0) - 1.0,
          contrast: cg.contrast ?? 1.0,
          saturation: cg.saturation ?? 1.0,
          temperature: cg.temperature ?? 0,
          vignette: cg.vignette ?? 0,
        }
      : {
          brightness: 0,
          contrast: 1.0,
          saturation: 1.0,
          temperature: 0,
          vignette: 0,
        },
    ...(cg?.filterPreset ? { filterPreset: cg.filterPreset } : {}),
    ...(clip.textPayload ? { textPayload: clip.textPayload } : {}),
    ...(clip.textStyle ? { textStyle: { ...clip.textStyle } } : {}),
    ...(clipTransition ? { transition: clipTransition } : {}),
    ...(cloneAnimations(clip.animations) ? { animations: cloneAnimations(clip.animations) } : {}),
  };
}

function buildTimelineClipFromEdlAudio(
  clip: EDLClip,
  trackId: string,
  timebase: Timebase,
  defaultGain: number
): TimelineClip {
  return {
    id: clip.id,
    name: clip.name,
    trackId,
    ...(clip.sceneId ? { sceneId: clip.sceneId } : {}),
    ...(clip.mediaRefId ? { assetId: clip.mediaRefId } : {}),
    type: 'audio',
    startMs: framesToMs(clip.startFrame, timebase),
    durationMs: framesToMs(clip.durationFrames, timebase),
    offsetMs: framesToMs(clip.sourceInFrame, timebase),
    volume: clip.audio?.gain ?? defaultGain,
    speed: clampNumber(clip.playbackRate, 0.25, 4.0, 1.0),
    fadeInSeconds: clip.audio ? framesToSeconds(clip.audio.fadeInFrames, timebase) : 0,
    fadeOutSeconds: clip.audio ? framesToSeconds(clip.audio.fadeOutFrames, timebase) : 0,
    jCutMs: clip.audio ? framesToMs(clip.audio.jCutFrames, timebase) : 0,
    lCutMs: clip.audio ? framesToMs(clip.audio.lCutFrames, timebase) : 0,
    isMuted: Boolean(clip.audio?.isMuted),
    isLocked: Boolean(clip.isLocked),
  };
}

/**
 * Convierte un `EDLDocument` aprobado y compatible en un `Project` editable completo,
 * manteniendo intactos `baseProject`, los `File`/`Blob` originales, la precisión racional
 * y la equivalencia P0 de audio.
 */
export function edlToProject(
  edl: EDLDocument,
  baseProject: Project,
  options: EdlToProjectOptions = {}
): EdlToProjectResult {
  const report = analyzeEdlToProjectCompatibility(edl, baseProject, options);

  if (!report.compatible) {
    return {
      success: false,
      project: baseProject,
      report,
      errors: report.errors.map((e) => e.message),
      issues: report.issues,
    };
  }

  const clonedBase = cloneProjectSnapshot(baseProject);
  const seq = edl.sequence;
  const timebase = resolveSequenceTimebase(seq);
  const fpsRational = timebaseToRationalFps(timebase);
  const fps = rationalFpsToDisplayNumber(fpsRational);

  // 1. Medios: conservar File/Blob intactos y eliminar URLs blob: efímeras persistentes
  const mediaAssets: MediaAsset[] = (clonedBase.mediaAssets ?? []).map((asset) => ({
    ...asset,
    url: sanitizePersistentUrl(asset.url),
    ...(asset.thumbnailUrl !== undefined
      ? { thumbnailUrl: sanitizeOptionalPersistentUrl(asset.thumbnailUrl) }
      : {}),
  }));
  const assetById = new Map(mediaAssets.map((a) => [a.id, a]));

  for (const ref of Object.values(edl.mediaRegistry)) {
    if (!assetById.has(ref.assetId)) {
      const synthesized = buildSynthesizedMissingAsset(ref);
      mediaAssets.push(synthesized);
      assetById.set(synthesized.id, synthesized);
    }
  }

  const baseScenesById = new Map((clonedBase.script?.scenes ?? []).map((s) => [s.id, s]));

  // 2. Pistas de vídeo V1/V2 y transiciones
  const v1Track = seq.videoTracks.find((t) => t.id === 'track-v1')!;
  const v2Track = seq.videoTracks.find((t) => t.id === 'track-v2');

  const sortedV1EdlClips = [...v1Track.clips].sort((a, b) => a.startFrame - b.startFrame);
  const sortedV2EdlClips = [...(v2Track?.clips ?? [])].sort(
    (a, b) => a.startFrame - b.startFrame
  );

  const incomingTransitionByToClipId = new Map<string, Transition>(
    v1Track.transitions.map((tr) => [tr.toClipId, tr])
  );

  // Asignar sceneIds únicos a cada plano V1
  const usedSceneIds = new Set<string>();
  const resolvedSceneIds = sortedV1EdlClips.map((clip) => {
    let candidate = clip.sceneId || deterministicId('scene-edl', clip.id);
    if (usedSceneIds.has(candidate)) {
      candidate = `${candidate}-${clip.id}`;
    }
    usedSceneIds.add(candidate);
    return candidate;
  });

  // Agrupar subtítulos por clip V1 contenedor
  const subtitlesByV1ClipId = new Map<string, Subtitle[]>();
  for (const sub of seq.subtitles) {
    const owner = findContainingV1Clip(sub, sortedV1EdlClips);
    if (owner) {
      const list = subtitlesByV1ClipId.get(owner.id) ?? [];
      list.push(sub);
      subtitlesByV1ClipId.set(owner.id, list);
    }
  }

  // Audio por escena (A1 scene-narration y A3 scene-sfx) cuando corresponde
  const a1TrackEdl: AudioTrack | undefined = seq.audioTracks.find((t) => t.id === TRACK_A1_ID);
  const a2TrackEdl: AudioTrack | undefined = seq.audioTracks.find((t) => t.id === TRACK_A2_ID);
  const a3TrackEdl: AudioTrack | undefined = seq.audioTracks.find((t) => t.id === TRACK_A3_ID);

  const sceneNarrationAssetBySceneId = new Map<string, string>();
  const sceneSfxAssetBySceneId = new Map<string, string>();

  for (const clip of a1TrackEdl?.clips ?? []) {
    if (
      clip.binding === 'scene-narration' &&
      clip.sceneId &&
      clip.mediaRefId &&
      !clip.audio?.isMuted &&
      !sceneNarrationAssetBySceneId.has(clip.sceneId)
    ) {
      const refAssetId = edl.mediaRegistry[clip.mediaRefId]?.assetId ?? clip.mediaRefId;
      sceneNarrationAssetBySceneId.set(clip.sceneId, refAssetId);
    }
  }

  for (const clip of a3TrackEdl?.clips ?? []) {
    if (
      clip.binding === 'scene-sfx' &&
      clip.sceneId &&
      clip.mediaRefId &&
      !clip.audio?.isMuted &&
      !sceneSfxAssetBySceneId.has(clip.sceneId)
    ) {
      const refAssetId = edl.mediaRegistry[clip.mediaRefId]?.assetId ?? clip.mediaRefId;
      sceneSfxAssetBySceneId.set(clip.sceneId, refAssetId);
    }
  }

  // Reconstruir Scene[] y track-v1 TimelineClip[]
  const scenes: Scene[] = [];
  const v1TimelineClips: TimelineClip[] = [];
  const t1TimelineClips: TimelineClip[] = [];

  sortedV1EdlClips.forEach((edlClip, idx) => {
    const sceneId = resolvedSceneIds[idx];
    const prevBaseScene = edlClip.sceneId ? baseScenesById.get(edlClip.sceneId) : undefined;
    const incomingTr = incomingTransitionByToClipId.get(edlClip.id);
    const refAssetId = edlClip.mediaRefId
      ? edl.mediaRegistry[edlClip.mediaRefId]?.assetId ?? edlClip.mediaRefId
      : undefined;

    const sceneSubtitlesList = [...(subtitlesByV1ClipId.get(edlClip.id) ?? [])].sort(
      (a, b) => a.startFrame - b.startFrame
    );

    const cueEntries: SubtitleCue[] = sceneSubtitlesList.map((sub) => {
      const relativeStartFrames = Math.max(0, sub.startFrame - edlClip.startFrame);
      const startSeconds = framesToSeconds(relativeStartFrames, timebase);
      const durationSeconds = framesToSeconds(sub.durationFrames, timebase);
      t1TimelineClips.push({
        id: sub.id,
        name: sub.text.slice(0, 32) || `Sub #${t1TimelineClips.length + 1}`,
        trackId: 'track-t1',
        sceneId,
        type: 'caption',
        startMs: framesToMs(sub.startFrame, timebase),
        durationMs: framesToMs(sub.durationFrames, timebase),
        offsetMs: 0,
        textPayload: sub.text,
      });
      return {
        text: sub.text,
        startSeconds,
        durationSeconds,
        animation: sub.animation,
      };
    });

    const isVideo = edlClip.kind === 'video';
    const isImage = edlClip.kind === 'image';
    const narrationTextFromSubs = sceneSubtitlesList.map((s) => s.text).join(' ').trim();
    const preservedNarration =
      prevBaseScene?.narrationText ??
      (narrationTextFromSubs || edlClip.name);

    const transitionDurationSeconds = incomingTr
      ? framesToSeconds(incomingTr.durationFrames, timebase)
      : idx === 0
      ? 0
      : prevBaseScene?.transitionDurationSeconds;

    const sceneNarrationAssetId = sceneNarrationAssetBySceneId.get(sceneId);
    const sceneSfxAssetId = sceneSfxAssetBySceneId.get(sceneId);

    const scene: Scene = {
      id: sceneId,
      title: edlClip.name || prevBaseScene?.title || `Escena ${idx + 1}`,
      narrationText: preservedNarration,
      visualIntent:
        prevBaseScene?.visualIntent || edlClip.rationale?.summary || edlClip.name,
      cameraMotion: edlClip.cameraMotion ?? prevBaseScene?.cameraMotion ?? 'Static',
      transition: incomingTr ? mapEdlTransitionToScene(incomingTr.type) : 'Cut',
      ...(transitionDurationSeconds !== undefined ? { transitionDurationSeconds } : {}),
      durationSeconds: framesToSeconds(edlClip.durationFrames, timebase),
      ...(isImage && refAssetId ? { imageAssetId: refAssetId } : {}),
      ...(isImage && refAssetId && prevBaseScene?.imageAssetId === refAssetId
        ? { imageUrl: sanitizeOptionalPersistentUrl(prevBaseScene?.imageUrl) }
        : {}),
      ...(isVideo && refAssetId ? { videoAssetId: refAssetId } : {}),
      ...(isVideo && refAssetId && prevBaseScene?.videoAssetId === refAssetId
        ? { videoUrl: sanitizeOptionalPersistentUrl(prevBaseScene?.videoUrl) }
        : {}),
      ...(prevBaseScene?.secondaryImageAssetId
        ? { secondaryImageAssetId: prevBaseScene.secondaryImageAssetId }
        : {}),
      ...(prevBaseScene?.secondaryImageUrl
        ? { secondaryImageUrl: sanitizeOptionalPersistentUrl(prevBaseScene.secondaryImageUrl) }
        : {}),
      ...(prevBaseScene?.autoCuts !== undefined ? { autoCuts: prevBaseScene.autoCuts } : {}),
      ...(prevBaseScene?.audioUrl
        ? { audioUrl: sanitizeOptionalPersistentUrl(prevBaseScene.audioUrl) }
        : {}),
      ...(sceneNarrationAssetId ? { narrationAssetId: sceneNarrationAssetId } : {}),
      ...(sceneSfxAssetId ? { sfxAssetId: sceneSfxAssetId } : {}),
      muteOriginalAudio: Boolean(edlClip.audio?.muteEmbeddedAudio),
      // El volumen exacto del clip se preserva en `v1TimelineClip.volume`; mantenemos
      // `scene.videoVolume = 1.0` para evitar multiplicar dos veces en `audioTrack.ts`.
      videoVolume: 1.0,
      ...(edlClip.colorGrade
        ? {
            colorGrade: {
              ...(edlClip.colorGrade.brightness !== undefined
                ? { brightness: edlClip.colorGrade.brightness }
                : {}),
              ...(edlClip.colorGrade.contrast !== undefined
                ? { contrast: edlClip.colorGrade.contrast }
                : {}),
              ...(edlClip.colorGrade.saturation !== undefined
                ? { saturation: edlClip.colorGrade.saturation }
                : {}),
            },
          }
        : {}),
      ...(cueEntries.length > 0 ? { subtitles: cueEntries } : {}),
      ...(prevBaseScene?.notes ? { notes: prevBaseScene.notes } : {}),
    };
    scenes.push(scene);

    v1TimelineClips.push(
      buildTimelineClipFromEdlVideo(
        refAssetId && refAssetId !== edlClip.mediaRefId
          ? { ...edlClip, mediaRefId: refAssetId }
          : edlClip,
        sceneId,
        timebase,
        incomingTr
      )
    );
  });

  const v1TimelineTransitions: ClipTransition[] = v1Track.transitions.map((tr) => ({
    id: tr.id,
    type: tr.type,
    durationMs: framesToMs(tr.durationFrames, timebase),
    easing: tr.easing,
    fromClipId: tr.fromClipId,
    toClipId: tr.toClipId,
  }));

  const v2TimelineClips: TimelineClip[] = sortedV2EdlClips.map((edlClip) => {
    const resolvedAssetId = edlClip.mediaRefId
      ? edl.mediaRegistry[edlClip.mediaRefId]?.assetId ?? edlClip.mediaRefId
      : undefined;
    const normalizedClip =
      resolvedAssetId && resolvedAssetId !== edlClip.mediaRefId
        ? { ...edlClip, mediaRefId: resolvedAssetId }
        : edlClip;
    return buildTimelineClipFromEdlVideo(normalizedClip, edlClip.sceneId, timebase);
  });

  // 3. Reconstruir audio P0 (A1, A2, A3 y mixerSettings) sin duplicaciones
  let narrationAssetId: string | undefined;
  let musicAssetId: string | undefined;

  const a1TimelineClips: TimelineClip[] = [];
  for (const clip of a1TrackEdl?.clips ?? []) {
    const resolvedAssetId = clip.mediaRefId
      ? edl.mediaRegistry[clip.mediaRefId]?.assetId ?? clip.mediaRefId
      : undefined;
    if (
      clip.binding === 'global-narration' &&
      resolvedAssetId &&
      clipUsesDefaultAudioTimingAndEnvelope(clip, 1.0) &&
      sceneNarrationAssetBySceneId.size === 0
    ) {
      narrationAssetId = resolvedAssetId;
      continue;
    }
    a1TimelineClips.push(
      buildTimelineClipFromEdlAudio(
        resolvedAssetId ? { ...clip, mediaRefId: resolvedAssetId } : clip,
        TRACK_A1_ID,
        timebase,
        1.0
      )
    );
  }

  const a2TimelineClips: TimelineClip[] = [];
  for (const clip of a2TrackEdl?.clips ?? []) {
    const resolvedAssetId = clip.mediaRefId
      ? edl.mediaRegistry[clip.mediaRefId]?.assetId ?? clip.mediaRefId
      : undefined;
    if (
      clip.binding === 'global-music' &&
      clip.loopSource &&
      resolvedAssetId &&
      clipUsesDefaultAudioTimingAndEnvelope(clip, 1.0)
    ) {
      musicAssetId = resolvedAssetId;
      continue;
    }
    a2TimelineClips.push(
      buildTimelineClipFromEdlAudio(
        resolvedAssetId ? { ...clip, mediaRefId: resolvedAssetId } : clip,
        TRACK_A2_ID,
        timebase,
        1.0
      )
    );
  }

  const a3TimelineClips: TimelineClip[] = [];
  for (const clip of a3TrackEdl?.clips ?? []) {
    const resolvedAssetId = clip.mediaRefId
      ? edl.mediaRegistry[clip.mediaRefId]?.assetId ?? clip.mediaRefId
      : undefined;
    a3TimelineClips.push(
      buildTimelineClipFromEdlAudio(
        resolvedAssetId ? { ...clip, mediaRefId: resolvedAssetId } : clip,
        TRACK_A3_ID,
        timebase,
        DEFAULT_SFX_VOLUME
      )
    );
  }

  const timelineTracks: TimelineTrack[] = [
    {
      id: 'track-v1',
      name: v1Track.name || 'Video 1 (Base)',
      type: 'video',
      order: 0,
      isMuted: false,
      isLocked: v1Track.isLocked,
      isVisible: v1Track.isVisible,
      clips: v1TimelineClips,
      ...(v1TimelineTransitions.length > 0 ? { transitions: v1TimelineTransitions } : {}),
    },
    {
      id: 'track-v2',
      name: v2Track?.name || 'Video 2 (Capas / Overlays)',
      type: 'video',
      order: 1,
      isMuted: false,
      isLocked: v2Track?.isLocked ?? false,
      isVisible: v2Track?.isVisible ?? true,
      clips: v2TimelineClips,
    },
    {
      id: TRACK_A1_ID,
      name: a1TrackEdl?.name ?? 'Audio 1 (Locución)',
      type: 'audio',
      order: 2,
      isMuted: a1TrackEdl?.isMuted ?? false,
      isLocked: a1TrackEdl?.isLocked ?? false,
      isVisible: true,
      clips: a1TimelineClips,
    },
    {
      id: TRACK_A2_ID,
      name: a2TrackEdl?.name ?? 'Audio 2 (Música)',
      type: 'audio',
      order: 3,
      isMuted: a2TrackEdl?.isMuted ?? false,
      isLocked: a2TrackEdl?.isLocked ?? false,
      isVisible: true,
      clips: a2TimelineClips,
    },
    {
      id: TRACK_A3_ID,
      name: a3TrackEdl?.name ?? 'Audio 3 (Efectos)',
      type: 'audio',
      order: 4,
      isMuted: a3TrackEdl?.isMuted ?? false,
      isLocked: a3TrackEdl?.isLocked ?? false,
      isVisible: true,
      clips: a3TimelineClips,
    },
    {
      id: 'track-t1',
      name: 'Texto 1 (Subtítulos)',
      type: 'text',
      order: 5,
      isMuted: false,
      isLocked: false,
      isVisible: true,
      clips: t1TimelineClips,
    },
  ];

  // Estilo global de subtítulos (uniforme o heredado de metadata)
  const firstStyledSub = seq.subtitles.find(
    (s) => s.style?.fontFamily || s.style?.color
  );
  const subtitleFontFamily =
    firstStyledSub?.style?.fontFamily ??
    edl.metadata.subtitleFontFamily ??
    clonedBase.settings.subtitleFontFamily;
  const subtitleColor =
    firstStyledSub?.style?.color ??
    edl.metadata.subtitleColor ??
    clonedBase.settings.subtitleColor;

  const trackVolumes: Record<string, number> = {
    [TRACK_A1_ID]: a1TrackEdl?.volume ?? 1.0,
    [TRACK_A2_ID]: a2TrackEdl?.volume ?? clonedBase.settings.musicVolume ?? 0.6,
    [TRACK_A3_ID]: a3TrackEdl?.volume ?? 1.0,
    [VIDEO_AUDIO_TRACK_ID]: seq.audioMix.embeddedVideoTrack.volume,
  };
  const trackMutes: Record<string, boolean> = {
    [TRACK_A1_ID]: a1TrackEdl?.isMuted ?? false,
    [TRACK_A2_ID]: a2TrackEdl?.isMuted ?? false,
    [TRACK_A3_ID]: a3TrackEdl?.isMuted ?? false,
    [VIDEO_AUDIO_TRACK_ID]: seq.audioMix.embeddedVideoTrack.isMuted,
  };
  const trackSolos: Record<string, boolean> = {
    [TRACK_A1_ID]: a1TrackEdl?.isSolo ?? false,
    [TRACK_A2_ID]: a2TrackEdl?.isSolo ?? false,
    [TRACK_A3_ID]: a3TrackEdl?.isSolo ?? false,
    [VIDEO_AUDIO_TRACK_ID]: seq.audioMix.embeddedVideoTrack.isSolo,
  };

  const approvedProfile: GuidedAutoDirectorProfile =
    clonedBase.guidedProduction?.approvedProposal?.profile ??
    clonedBase.guidedProduction?.directorProfile ??
    'narrative';

  const updatedProject: Project = {
    ...clonedBase,
    title: edl.metadata.title || clonedBase.title,
    description: edl.metadata.description ?? clonedBase.description,
    updatedAt: options.nowMs ?? Date.now(),
    mediaAssets,
    narrationAssetId,
    musicAssetId,
    script: {
      ...clonedBase.script,
      scenes,
    },
    settings: {
      ...clonedBase.settings,
      fps,
      fpsRational: { num: fpsRational.num, den: fpsRational.den },
      resolution: {
        width: Math.max(2, Math.round(seq.canvas.width)),
        height: Math.max(2, Math.round(seq.canvas.height)),
      },
      aspectRatio: seq.canvas.aspectRatio,
      musicVolume: a2TrackEdl?.volume ?? clonedBase.settings.musicVolume ?? 0.6,
      audioMixer: {
        masterVolume: seq.audioMix.masterVolume,
        duckingEnabled: seq.audioMix.duckingEnabled,
        duckLevel: seq.audioMix.duckLevel,
        muteOriginalVideoAudio: seq.audioMix.muteOriginalVideoAudio,
        trackVolumes,
        trackMutes,
        trackSolos,
      },
      ...(edl.metadata.introHookEnabled !== undefined
        ? { introHookEnabled: edl.metadata.introHookEnabled }
        : {}),
      ...(edl.metadata.introHookText !== undefined
        ? { introHookText: edl.metadata.introHookText }
        : {}),
      ...(subtitleFontFamily !== undefined ? { subtitleFontFamily } : {}),
      ...(subtitleColor !== undefined ? { subtitleColor } : {}),
    },
    timeline: {
      tracks: timelineTracks,
      activeTrackId: 'track-v1',
      markers: clonedBase.timeline?.markers ? [...clonedBase.timeline.markers] : [],
    },
    guidedProduction: {
      ...clonedBase.guidedProduction,
      lastAppliedEdl: {
        edlId: edl.edlId,
        deterministicHash: edl.deterministicHash,
        appliedAt: options.nowMs ?? Date.now(),
        ...(clonedBase.guidedProduction?.lastAppliedEdl?.backupVersionId
          ? { backupVersionId: clonedBase.guidedProduction.lastAppliedEdl.backupVersionId }
          : {}),
        profile: approvedProfile,
        fps,
        fpsRational: { num: fpsRational.num, den: fpsRational.den },
        durationFrames: seq.durationFrames,
      },
    },
  };

  // Validación post-conversión sobre el Project resultante y su proyección EDL inversa
  const roundtripEdl = projectToEdl(updatedProject);
  const roundtripValidation = validateEdlDocument(roundtripEdl, updatedProject.mediaAssets);
  if (!roundtripValidation.valid || roundtripEdl.sequence.durationFrames <= 0) {
    const postIssues: EdlCompatibilityIssue[] = [
      ...report.issues,
      {
        code: 'POST_CONVERSION_VALIDATION_FAILED',
        severity: 'error',
        message:
          'El proyecto convertido no superó la validación estructural EDL posterior.',
      },
    ];
    return {
      success: false,
      project: baseProject,
      report: {
        ...report,
        compatible: false,
        errors: postIssues.filter((i) => i.severity === 'error'),
        issues: postIssues,
      },
      errors: postIssues.filter((i) => i.severity === 'error').map((i) => i.message),
      issues: postIssues,
    };
  }

  return {
    success: true,
    project: updatedProject,
    report,
    errors: [],
    issues: report.issues,
  };
}
