// AutoDirector determinista v1 para EDLDocument.
//
// Construye una propuesta de montaje audiovisual reproducible, explicable y no
// destructiva a partir de un EDL inicial, escenas con intención narrativa,
// biblioteca de medios, duración objetivo, perfil de dirección y reglas explícitas.
//
// Principios clave:
// - 100 % puro y determinista: prohibidos Math.random() y Date.now().
// - No muta el EDL inicial, las escenas ni los recursos recibidos.
// - No inventa metadatos visuales inexistentes; declara incertidumbre y faltantes.
// - Conserva pistas, clips y mezcla del motor de audio P0.
// - Valida toda propuesta con `validateEdlDocument()` sin ocultar errores.

import type {
  EasingCurve,
  MediaAsset,
  Scene,
  TransitionType,
} from '../../types';
import type {
  AudioTrack,
  EDLClip,
  EDLDocument,
  MediaReference,
  Provenance,
  RationalRate,
  Rationale,
  Subtitle,
  Timebase,
  Transition,
  VideoTrack,
} from '../../types/edl';
import {
  AUDIO_SAMPLE_RATE,
  DEFAULT_SFX_VOLUME,
  TRACK_A1_ID,
  TRACK_A2_ID,
  TRACK_A3_ID,
} from '../audioTrack';
import { subtitleCues } from '../renderEngine';
import {
  computeDeterministicHash,
  createTimebase,
  deterministicId,
  framesToSeconds,
  isValidRationalRate,
  isValidTimebase,
  normalizeRationalFps,
  rationalFpsToTimebase,
  secondsToFrames,
  timebaseToRationalFps,
} from './timebase';
import {
  type EDLValidationIssue,
  type EDLValidationResult,
  validateEdlDocument,
} from './validator';

export const AUTO_DIRECTOR_RULES_VERSION = 'auto-director-v1.0.0';
const DEFAULT_PROPOSAL_ISO = '1970-01-01T00:00:00.000Z';

export type AutoDirectorProfile =
  | 'narrative'
  | 'dynamic'
  | 'educational'
  | 'promotional';

export interface AutoDirectorRules {
  minSceneSeconds: number;
  maxSceneSeconds: number;
  preferredCutSeconds: number;
  wordsPerSecond: number;
  defaultTransition: TransitionType;
  transitionSeconds: number;
  transitionEasing: EasingCurve;
  videoWeight: number;
  imageWeight: number;
  explicitAssignmentWeight: number;
  intentTokenWeight: number;
  narrativeTokenWeight: number;
  resolutionQualityWeight: number;
  aspectMatchBonus: number;
  aspectMismatchPenalty: number;
  reusePenalty: number;
  openingBonusWeight: number;
  closingBonusWeight: number;
  subtitleHoldSeconds: number;
  allowBrollOverlay: boolean;
  brollScoreThreshold: number;
  brollRatioOfBeat: number;
  strictMetadataMatching: boolean;
  preserveAudioTracks: boolean;
  preserveEmbeddedVideoAudio: boolean;
}

export interface AutoDirectorProfilePreset {
  profile: AutoDirectorProfile;
  label: string;
  description: string;
  rules: AutoDirectorRules;
}

export const AUTO_DIRECTOR_PROFILE_PRESETS: Record<
  AutoDirectorProfile,
  AutoDirectorProfilePreset
> = {
  narrative: {
    profile: 'narrative',
    label: 'Narrativo',
    description: 'Prioriza continuidad dramática, inteligibilidad de locución y transiciones suaves.',
    rules: {
      minSceneSeconds: 2.5,
      maxSceneSeconds: 12.0,
      preferredCutSeconds: 5.0,
      wordsPerSecond: 2.25,
      defaultTransition: 'fade',
      transitionSeconds: 0.5,
      transitionEasing: 'ease-in-out',
      videoWeight: 1.2,
      imageWeight: 1.0,
      explicitAssignmentWeight: 100,
      intentTokenWeight: 12,
      narrativeTokenWeight: 6,
      resolutionQualityWeight: 1.0,
      aspectMatchBonus: 4.0,
      aspectMismatchPenalty: 3.0,
      reusePenalty: 1.5,
      openingBonusWeight: 1.1,
      closingBonusWeight: 1.05,
      subtitleHoldSeconds: 0.2,
      allowBrollOverlay: true,
      brollScoreThreshold: 14,
      brollRatioOfBeat: 0.45,
      strictMetadataMatching: false,
      preserveAudioTracks: true,
      preserveEmbeddedVideoAudio: true,
    },
  },
  dynamic: {
    profile: 'dynamic',
    label: 'Dinámico',
    description: 'Prioriza ritmo ágil, variedad de planos, B-roll frecuente y cambios enérgicos.',
    rules: {
      minSceneSeconds: 1.2,
      maxSceneSeconds: 6.0,
      preferredCutSeconds: 2.8,
      wordsPerSecond: 2.8,
      defaultTransition: 'slide-left',
      transitionSeconds: 0.35,
      transitionEasing: 'ease-out',
      videoWeight: 2.4,
      imageWeight: 0.8,
      explicitAssignmentWeight: 100,
      intentTokenWeight: 12,
      narrativeTokenWeight: 6,
      resolutionQualityWeight: 1.2,
      aspectMatchBonus: 4.0,
      aspectMismatchPenalty: 3.0,
      reusePenalty: 4.5,
      openingBonusWeight: 1.05,
      closingBonusWeight: 1.0,
      subtitleHoldSeconds: 0.0,
      allowBrollOverlay: true,
      brollScoreThreshold: 8,
      brollRatioOfBeat: 0.55,
      strictMetadataMatching: false,
      preserveAudioTracks: true,
      preserveEmbeddedVideoAudio: true,
    },
  },
  educational: {
    profile: 'educational',
    label: 'Educativo',
    description: 'Prioriza claridad expositiva, tiempo de lectura y estabilidad visual sin distracciones.',
    rules: {
      minSceneSeconds: 3.0,
      maxSceneSeconds: 15.0,
      preferredCutSeconds: 6.5,
      wordsPerSecond: 1.9,
      defaultTransition: 'fade',
      transitionSeconds: 0.4,
      transitionEasing: 'ease-in-out',
      videoWeight: 1.0,
      imageWeight: 1.6,
      explicitAssignmentWeight: 100,
      intentTokenWeight: 13,
      narrativeTokenWeight: 7,
      resolutionQualityWeight: 1.6,
      aspectMatchBonus: 4.5,
      aspectMismatchPenalty: 3.5,
      reusePenalty: 1.0,
      openingBonusWeight: 1.05,
      closingBonusWeight: 1.1,
      subtitleHoldSeconds: 0.5,
      allowBrollOverlay: false,
      brollScoreThreshold: 20,
      brollRatioOfBeat: 0.4,
      strictMetadataMatching: false,
      preserveAudioTracks: true,
      preserveEmbeddedVideoAudio: true,
    },
  },
  promotional: {
    profile: 'promotional',
    label: 'Promocional',
    description: 'Prioriza gancho inicial, exhibición clara del producto y cierre con llamada a la acción.',
    rules: {
      minSceneSeconds: 1.5,
      maxSceneSeconds: 7.0,
      preferredCutSeconds: 3.2,
      wordsPerSecond: 2.6,
      defaultTransition: 'zoom-in',
      transitionSeconds: 0.35,
      transitionEasing: 'ease-in-out',
      videoWeight: 2.0,
      imageWeight: 1.1,
      explicitAssignmentWeight: 100,
      intentTokenWeight: 12,
      narrativeTokenWeight: 6,
      resolutionQualityWeight: 1.8,
      aspectMatchBonus: 5.0,
      aspectMismatchPenalty: 4.0,
      reusePenalty: 3.0,
      openingBonusWeight: 1.25,
      closingBonusWeight: 1.3,
      subtitleHoldSeconds: 0.15,
      allowBrollOverlay: true,
      brollScoreThreshold: 10,
      brollRatioOfBeat: 0.5,
      strictMetadataMatching: false,
      preserveAudioTracks: true,
      preserveEmbeddedVideoAudio: true,
    },
  },
};

export interface AutoDirectorInput {
  initialEdl: EDLDocument;
  scenes: Scene[];
  mediaAssets?: MediaAsset[];
  targetDurationSeconds?: number;
  targetDurationFrames?: number;
  profile?: AutoDirectorProfile;
  rules?: Partial<AutoDirectorRules>;
  revisionTimestampIso?: string;
}

export type NarrativeBeatRole =
  | 'hook'
  | 'development'
  | 'product-showcase'
  | 'resolution'
  | 'cta';

export type VisualMatchStrategy =
  | 'explicit-scene-binding'
  | 'metadata-token-match'
  | 'technical-availability-fallback'
  | 'missing-visual-fallback';

export interface DiscardedCandidate {
  assetId: string;
  name: string;
  kind: MediaReference['kind'];
  score: number;
  reason: string;
}

export interface AutoDirectorJustification {
  decisionId: string;
  beatIndex: number;
  sceneId: string;
  sceneTitle: string;
  beatRole: NarrativeBeatRole;
  visualIntent: string;
  selectedMediaRefId: string | null;
  selectedAssetName: string | null;
  selectedKind: EDLClip['kind'];
  matchStrategy: VisualMatchStrategy;
  matchedTokens: string[];
  score: number;
  reason: string;
  discardedAlternatives: DiscardedCandidate[];
  limitations: string[];
}

export interface AutoDirectorDecision {
  id: string;
  category: 'shot-selection' | 'broll-overlay' | 'pacing-duration' | 'transition' | 'audio-preservation';
  beatIndex?: number;
  sceneId?: string;
  clipId?: string;
  selectedMediaRefId?: string;
  startFrame: number;
  durationFrames: number;
  provenance: Provenance;
  rationale: Rationale;
}

export type AutoDirectorIssueCode =
  | 'NO_SCENES'
  | 'INSUFFICIENT_NARRATIVE_INTENT'
  | 'MISSING_VISUAL_RESOURCE'
  | 'MISSING_DECLARED_ASSET'
  | 'LOW_SEMANTIC_CONFIDENCE'
  | 'INCOMPLETE_MEDIA_METADATA'
  | 'TARGET_DURATION_CONSTRAINED'
  | 'SOURCE_SHORTER_THAN_BEAT'
  | 'AUDIO_CLIP_TRUNCATED_TO_TARGET'
  | 'INVALID_PROPOSED_EDL';

export interface AutoDirectorWarning {
  code: AutoDirectorIssueCode | EDLValidationIssue['code'];
  message: string;
  sceneId?: string;
  assetId?: string;
  path?: string;
}

export interface AutoDirectorError {
  code: AutoDirectorIssueCode | EDLValidationIssue['code'];
  message: string;
  path?: string;
  entityId?: string;
}

export interface MissingResourceReport {
  sceneId: string;
  sceneTitle: string;
  expectedKind: 'video' | 'image' | 'audio';
  requestedAssetId?: string;
  reason: string;
}

export interface NarrativeCoverageMetrics {
  totalBeats: number;
  beatsWithSufficientIntent: number;
  beatsCoveredByRealMedia: number;
  beatsUsingFallbackPlaceholder: number;
  beatsWithNarrationAudio: number;
  brollOverlaysPlaced: number;
  targetDurationFrames: number;
  proposedDurationFrames: number;
  durationDeltaFrames: number;
  visualCoverageRatio: number;
  intentCoverageRatio: number;
}

export interface AutoDirectorProposal {
  rulesVersion: string;
  profile: AutoDirectorProfile;
  appliedRules: AutoDirectorRules;
  proposedEdl: EDLDocument;
  validation: EDLValidationResult;
  valid: boolean;
  decisions: AutoDirectorDecision[];
  justifications: AutoDirectorJustification[];
  warnings: AutoDirectorWarning[];
  errors: AutoDirectorError[];
  missingResources: MissingResourceReport[];
  coverage: NarrativeCoverageMetrics;
}

interface CandidateAssetRecord {
  id: string;
  name: string;
  kind: 'video' | 'image';
  mimeType: string;
  byteLength: number;
  width?: number;
  height?: number;
  aspectRatio?: string;
  durationSeconds?: number;
  durationFrames?: number;
  tags: string[];
  isMissing: boolean;
  license: string;
  provenanceNote: string;
  sha256?: string;
  tokens: Set<string>;
}

const STOP_WORDS = new Set([
  'para', 'como', 'entre', 'sobre', 'desde', 'hasta', 'hacia', 'donde', 'cuando',
  'porque', 'pero', 'sino', 'esta', 'este', 'estos', 'estas', 'unos', 'unas',
  'unos', 'todo', 'toda', 'todos', 'todas', 'cada', 'otro', 'otra', 'otros',
  'con', 'sin', 'por', 'una', 'uno', 'los', 'las', 'del', 'que', 'the', 'and',
  'for', 'with', 'from', 'into', 'that', 'this', 'mostrar', 'escena', 'plano',
]);

function normalizeText(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

function tokenize(text: string): string[] {
  const cleaned = normalizeText(text).replace(/[^a-z0-9]+/g, ' ').trim();
  if (!cleaned) return [];
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const part of cleaned.split(/\s+/)) {
    if (part.length < 3 || STOP_WORDS.has(part)) continue;
    if (!seen.has(part)) {
      seen.add(part);
      unique.push(part);
    }
  }
  return unique;
}

function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

function parseAspectRatioValue(aspect: string | undefined, width?: number, height?: number): number | null {
  if (width && height && width > 0 && height > 0) {
    return width / height;
  }
  if (!aspect) return null;
  const parts = aspect.split(':').map(Number);
  if (parts.length === 2 && parts[0] > 0 && parts[1] > 0) {
    return parts[0] / parts[1];
  }
  return null;
}

function inferBeatRole(
  scene: Scene,
  index: number,
  totalScenes: number,
  profile: AutoDirectorProfile
): NarrativeBeatRole {
  if (index === 0) return 'hook';
  const combined = normalizeText(`${scene.title} ${scene.visualIntent} ${scene.narrationText}`);
  const isLast = index === totalScenes - 1;
  if (
    isLast &&
    (profile === 'promotional' ||
      /compra|descubre|visita|contact|suscrib|registr|llamada|cta|prueba|empieza/.test(combined))
  ) {
    return 'cta';
  }
  if (isLast) return 'resolution';
  if (
    profile === 'promotional' &&
    /producto|caracteristica|beneficio|demo|solucion|marca|servicio/.test(combined)
  ) {
    return 'product-showcase';
  }
  return 'development';
}

function mapSceneTransition(
  sceneTransition: Scene['transition'] | undefined,
  fallback: TransitionType
): TransitionType {
  switch (sceneTransition) {
    case 'Fade':
      return 'fade';
    case 'Slide':
      return 'slide-left';
    case 'Zoom':
      return 'zoom-in';
    case 'Cut':
      return 'cut';
    default:
      return fallback;
  }
}

function buildAssetPool(
  initialEdl: EDLDocument,
  mediaAssets: MediaAsset[] | undefined,
  timebase: Timebase
): {
  visualCandidates: CandidateAssetRecord[];
  allAssetsById: Map<string, MediaAsset>;
  registry: Record<string, MediaReference>;
} {
  const registry: Record<string, MediaReference> = {};
  for (const [k, ref] of Object.entries(initialEdl.mediaRegistry)) {
    registry[k] = { ...ref };
  }

  const allAssetsById = new Map<string, MediaAsset>();
  for (const asset of mediaAssets ?? []) {
    allAssetsById.set(asset.id, asset);
    if (!registry[asset.id]) {
      const hasDur =
        typeof asset.durationSeconds === 'number' &&
        Number.isFinite(asset.durationSeconds) &&
        asset.durationSeconds > 0;
      registry[asset.id] = {
        id: asset.id,
        assetId: asset.id,
        kind: asset.type,
        name: asset.name,
        mimeType: asset.mimeType || 'application/octet-stream',
        ...(asset.sha256 ? { sha256: asset.sha256 } : {}),
        byteLength: Math.max(0, Math.round(asset.sizeBytes ?? 0)),
        ...(asset.width !== undefined ? { width: asset.width } : {}),
        ...(asset.height !== undefined ? { height: asset.height } : {}),
        ...(hasDur
          ? {
              durationMs: Math.round(asset.durationSeconds! * 1000),
              durationFrames: secondsToFrames(asset.durationSeconds!, timebase, 1),
            }
          : {}),
        ...(asset.type === 'audio' || asset.type === 'video'
          ? { sampleRate: AUDIO_SAMPLE_RATE }
          : {}),
        license: asset.license || 'Unverified',
        provenanceNote: asset.provenance || 'Biblioteca',
      };
    }
  }

  const candidateMap = new Map<string, CandidateAssetRecord>();

  for (const ref of Object.values(registry)) {
    if (ref.kind !== 'video' && ref.kind !== 'image') continue;
    const asset = allAssetsById.get(ref.assetId);
    const tags = asset?.tags ? [...asset.tags] : [];
    const tokens = new Set<string>([
      ...tokenize(ref.name),
      ...tags.flatMap((t) => tokenize(t)),
    ]);
    const durationSeconds =
      asset?.durationSeconds ?? (ref.durationMs !== undefined ? ref.durationMs / 1000 : undefined);
    const durationFrames =
      ref.durationFrames ??
      (durationSeconds !== undefined && durationSeconds > 0
        ? secondsToFrames(durationSeconds, timebase, 1)
        : undefined);

    candidateMap.set(ref.id, {
      id: ref.id,
      name: asset?.name ?? ref.name,
      kind: ref.kind,
      mimeType: asset?.mimeType ?? ref.mimeType,
      byteLength: asset?.sizeBytes ?? ref.byteLength,
      width: asset?.width ?? ref.width,
      height: asset?.height ?? ref.height,
      aspectRatio: asset?.aspectRatio,
      durationSeconds,
      durationFrames,
      tags,
      isMissing: Boolean(asset?.isMissing),
      license: asset?.license ?? ref.license,
      provenanceNote: asset?.provenance ?? ref.provenanceNote,
      sha256: asset?.sha256 ?? ref.sha256,
      tokens,
    });
  }

  // Orden determinista estable por ID
  const visualCandidates = Array.from(candidateMap.values()).sort((a, b) =>
    a.id.localeCompare(b.id)
  );

  return { visualCandidates, allAssetsById, registry };
}

function resolveTargetFrames(
  input: AutoDirectorInput,
  timebase: Timebase,
  scenes: Scene[]
): { targetFrames: number; explicitTargetProvided: boolean } {
  if (
    typeof input.targetDurationFrames === 'number' &&
    Number.isInteger(input.targetDurationFrames) &&
    input.targetDurationFrames >= 0
  ) {
    return { targetFrames: input.targetDurationFrames, explicitTargetProvided: true };
  }
  if (
    typeof input.targetDurationSeconds === 'number' &&
    Number.isFinite(input.targetDurationSeconds) &&
    input.targetDurationSeconds >= 0
  ) {
    return {
      targetFrames: secondsToFrames(input.targetDurationSeconds, timebase, 0),
      explicitTargetProvided: true,
    };
  }
  const sumSceneSeconds = scenes.reduce(
    (sum, s) => sum + (Number.isFinite(s.durationSeconds) && s.durationSeconds > 0 ? s.durationSeconds : 0),
    0
  );
  if (sumSceneSeconds > 0) {
    return {
      targetFrames: secondsToFrames(sumSceneSeconds, timebase, 1),
      explicitTargetProvided: false,
    };
  }
  return {
    targetFrames: Math.max(0, input.initialEdl.sequence.durationFrames),
    explicitTargetProvided: false,
  };
}

function allocateBeatDurations(
  scenes: Scene[],
  targetFrames: number,
  explicitTargetProvided: boolean,
  timebase: Timebase,
  profile: AutoDirectorProfile,
  rules: AutoDirectorRules
): {
  frameDurations: number[];
  constrainedWarning?: string;
} {
  const n = scenes.length;
  if (n === 0) return { frameDurations: [] };

  const minFrames = Math.max(1, secondsToFrames(rules.minSceneSeconds, timebase, 1));
  const maxFrames = Math.max(minFrames, secondsToFrames(rules.maxSceneSeconds, timebase, minFrames));

  const desiredWeights = scenes.map((scene, idx) => {
    const role = inferBeatRole(scene, idx, n, profile);
    const words = countWords(scene.narrationText);
    const speechSeconds =
      words > 0
        ? words / Math.max(0.5, rules.wordsPerSecond) + rules.subtitleHoldSeconds
        : rules.preferredCutSeconds;
    const requestedSeconds =
      Number.isFinite(scene.durationSeconds) && scene.durationSeconds > 0
        ? scene.durationSeconds
        : rules.preferredCutSeconds;

    let baseSeconds =
      words > 0
        ? requestedSeconds * 0.55 + speechSeconds * 0.45
        : requestedSeconds * 0.7 + rules.preferredCutSeconds * 0.3;

    if (role === 'hook') baseSeconds *= rules.openingBonusWeight;
    if (role === 'cta') baseSeconds *= rules.closingBonusWeight;

    const clampedSeconds = Math.max(
      rules.minSceneSeconds,
      Math.min(rules.maxSceneSeconds, baseSeconds)
    );
    return secondsToFrames(clampedSeconds, timebase, minFrames);
  });

  if (!explicitTargetProvided) {
    // Sin restricción explícita de duración objetivo, respetar la cadencia del perfil.
    return { frameDurations: desiredWeights };
  }

  if (targetFrames <= 0) {
    return {
      frameDurations: scenes.map(() => 1),
      constrainedWarning:
        'targetDuration es 0 frames con escenas presentes; se asignó el mínimo técnico de 1 frame por escena.',
    };
  }

  let effectiveMin = minFrames;
  let effectiveMax = maxFrames;
  let constrainedWarning: string | undefined;

  if (effectiveMin * n > targetFrames) {
    effectiveMin = Math.max(1, Math.floor(targetFrames / n));
    constrainedWarning = `La duración objetivo (${framesToSeconds(targetFrames, timebase).toFixed(2)} s) es inferior al mínimo ideal del perfil para ${n} escenas; se redujo el mínimo por plano a ${effectiveMin} frames.`;
  }
  if (effectiveMax * n < targetFrames) {
    effectiveMax = targetFrames;
    constrainedWarning = `La duración objetivo (${framesToSeconds(targetFrames, timebase).toFixed(2)} s) supera el máximo ideal del perfil para ${n} escenas; se amplió el límite máximo por plano.`;
  }

  const desiredTotal = desiredWeights.reduce((a, b) => a + b, 0);
  const allocations = desiredWeights.map((w) => {
    const scaled = desiredTotal > 0 ? Math.round((w / desiredTotal) * targetFrames) : Math.round(targetFrames / n);
    return Math.max(effectiveMin, Math.min(effectiveMax, scaled));
  });

  // Ajuste entero exacto (algoritmo del mayor residuo determinista) para sumar exactamente `targetFrames`
  let currentSum = allocations.reduce((a, b) => a + b, 0);
  let guard = 0;
  const maxIter = Math.abs(targetFrames - currentSum) + n * 4 + 10;

  while (currentSum !== targetFrames && guard < maxIter) {
    guard++;
    if (currentSum < targetFrames) {
      let bestIdx = -1;
      let bestSlack = -Infinity;
      for (let i = 0; i < n; i++) {
        if (allocations[i] >= effectiveMax) continue;
        const slack = desiredWeights[i] - allocations[i];
        if (slack > bestSlack) {
          bestSlack = slack;
          bestIdx = i;
        }
      }
      if (bestIdx === -1) break;
      allocations[bestIdx] += 1;
      currentSum += 1;
    } else {
      let bestIdx = -1;
      let bestExcess = -Infinity;
      for (let i = 0; i < n; i++) {
        if (allocations[i] <= effectiveMin) continue;
        const excess = allocations[i] - desiredWeights[i];
        if (excess > bestExcess) {
          bestExcess = excess;
          bestIdx = i;
        }
      }
      if (bestIdx === -1) break;
      allocations[bestIdx] -= 1;
      currentSum -= 1;
    }
  }

  return { frameDurations: allocations, constrainedWarning };
}

function makeDirectorProvenance(
  createdAtIso: string,
  sourceIds: string[],
  confidence: number
): Provenance {
  return {
    actorType: 'auto-director',
    actorId: AUTO_DIRECTOR_RULES_VERSION,
    createdAtIso,
    sourceIds,
    confidence: Number(Math.max(0, Math.min(1, confidence)).toFixed(3)),
  };
}

function computeClipSourceOut(
  sourceInFrame: number,
  durationFrames: number,
  playbackRate: number,
  mediaRef: MediaReference | undefined,
  loopSource: boolean
): number {
  const advance = Math.max(1, Math.round(durationFrames * Math.max(0.25, playbackRate)));
  const candidateOut = sourceInFrame + advance;
  if (
    mediaRef?.durationFrames !== undefined &&
    Number.isInteger(mediaRef.durationFrames) &&
    mediaRef.durationFrames > 0
  ) {
    if (loopSource) {
      return Math.min(mediaRef.durationFrames, Math.max(sourceInFrame + 1, candidateOut));
    }
    if (sourceInFrame < mediaRef.durationFrames) {
      return Math.min(mediaRef.durationFrames, candidateOut);
    }
  }
  return candidateOut;
}

interface CandidateEval {
  candidate: CandidateAssetRecord;
  score: number;
  isExplicit: boolean;
  matchedIntentTokens: string[];
  matchedNarrativeTokens: string[];
  hasDimensions: boolean;
  aspectCompatible: boolean | null;
  discardReasonIfNotChosen: string;
}

function evaluateCandidate(
  candidate: CandidateAssetRecord,
  scene: Scene,
  intentTokens: string[],
  narrativeTokens: string[],
  targetAspectRatio: number | null,
  usageCount: number,
  rules: AutoDirectorRules,
  beatDurationSeconds: number
): CandidateEval {
  let score = 0;
  let isExplicit = false;

  if (scene.videoAssetId === candidate.id) {
    score += rules.explicitAssignmentWeight;
    isExplicit = true;
  } else if (scene.imageAssetId === candidate.id) {
    score += rules.explicitAssignmentWeight - 5;
    isExplicit = true;
  }

  const matchedIntentTokens = intentTokens.filter((tok) => candidate.tokens.has(tok));
  const intentSet = new Set(matchedIntentTokens);
  const matchedNarrativeTokens = narrativeTokens.filter(
    (tok) => !intentSet.has(tok) && candidate.tokens.has(tok)
  );

  score += matchedIntentTokens.length * rules.intentTokenWeight;
  score += matchedNarrativeTokens.length * rules.narrativeTokenWeight;

  // Afinidad del perfil por tipo de recurso
  score += candidate.kind === 'video' ? rules.videoWeight * 4 : rules.imageWeight * 4;

  // Compatibilidad de resolución y relación de aspecto (solo si existen metadatos reales)
  const hasDimensions =
    typeof candidate.width === 'number' &&
    candidate.width > 0 &&
    typeof candidate.height === 'number' &&
    candidate.height > 0;
  const candidateAspect = parseAspectRatioValue(
    candidate.aspectRatio,
    candidate.width,
    candidate.height
  );

  let aspectCompatible: boolean | null = null;
  if (candidateAspect !== null && targetAspectRatio !== null) {
    const diff = Math.abs(candidateAspect - targetAspectRatio);
    aspectCompatible = diff <= 0.12;
    score += aspectCompatible ? rules.aspectMatchBonus : -rules.aspectMismatchPenalty;
  }

  if (hasDimensions && candidate.width! >= 1280 && candidate.height! >= 720) {
    score += rules.resolutionQualityWeight * 2;
  }

  // Duración del vídeo frente al beat
  if (candidate.kind === 'video' && candidate.durationSeconds !== undefined) {
    if (candidate.durationSeconds >= beatDurationSeconds) {
      score += 3;
    } else {
      score -= 1;
    }
  }

  // Penalización por reutilización para evitar monotonía visual
  score -= usageCount * rules.reusePenalty;

  let discardReason = 'Superado en puntuación total por el plano seleccionado';
  if (matchedIntentTokens.length === 0 && matchedNarrativeTokens.length === 0 && !isExplicit) {
    discardReason = 'Sin coincidencia léxica en nombre o etiquetas reales con el beat';
  } else if (usageCount > 0) {
    discardReason = `Penalizado por reutilización previa (${usageCount}x) frente a alternativa disponible`;
  } else if (aspectCompatible === false) {
    discardReason = 'Relación de aspecto incompatible con el lienzo objetivo';
  }

  return {
    candidate,
    score: Number(score.toFixed(3)),
    isExplicit,
    matchedIntentTokens,
    matchedNarrativeTokens,
    hasDimensions,
    aspectCompatible,
    discardReasonIfNotChosen: discardReason,
  };
}

/**
 * Construye de forma pura y determinista una propuesta de montaje EDL v1
 * a partir de un EDL inicial, escenas, biblioteca de medios y perfil de dirección.
 */
export function buildAutoDirectorProposal(
  input: AutoDirectorInput
): AutoDirectorProposal {
  const { initialEdl, scenes } = input;
  const profile: AutoDirectorProfile = input.profile ?? 'narrative';
  const preset = AUTO_DIRECTOR_PROFILE_PRESETS[profile];
  const appliedRules: AutoDirectorRules = {
    ...preset.rules,
    ...(input.rules ?? {}),
  };

  const inputTb = initialEdl.sequence.timebase;
  const inputRational = initialEdl.sequence.fpsRational;
  const hasValidInputTb = isValidTimebase(inputTb);
  const calcTimebase: Timebase = hasValidInputTb
    ? { num: inputTb.num, den: inputTb.den }
    : isValidRationalRate(inputRational)
    ? rationalFpsToTimebase(inputRational)
    : createTimebase(normalizeRationalFps(initialEdl.sequence.fps));

  // Conservar la identidad temporal de entrada para que `validateEdlDocument()` detecte timebases
  // inválidos o incoherencias sin lanzar excepciones no controladas durante la asignación de frames.
  const proposedTimebase: Timebase = inputTb
    ? { num: inputTb.num, den: inputTb.den }
    : { ...calcTimebase };
  const fpsRational: RationalRate = isValidRationalRate(inputRational)
    ? { num: inputRational.num, den: inputRational.den }
    : hasValidInputTb
    ? timebaseToRationalFps(calcTimebase)
    : normalizeRationalFps(initialEdl.sequence.fps);
  const fps = initialEdl.sequence.fps;

  const createdAtIso =
    input.revisionTimestampIso ||
    initialEdl.metadata.updatedAtIso ||
    initialEdl.metadata.createdAtIso ||
    DEFAULT_PROPOSAL_ISO;

  const warnings: AutoDirectorWarning[] = [];
  const errors: AutoDirectorError[] = [];
  const decisions: AutoDirectorDecision[] = [];
  const justifications: AutoDirectorJustification[] = [];
  const missingResources: MissingResourceReport[] = [];

  const { visualCandidates, allAssetsById, registry } = buildAssetPool(
    initialEdl,
    input.mediaAssets,
    calcTimebase
  );
  const availableVisualPool = visualCandidates.filter((c) => !c.isMissing);
  const targetAspectRatio = parseAspectRatioValue(
    initialEdl.sequence.canvas.aspectRatio,
    initialEdl.sequence.canvas.width,
    initialEdl.sequence.canvas.height
  );

  // Mapa de clips previos en V1 del initialEdl para conservar ajustes de audio embebido cuando existan
  const initialV1ClipByScene = new Map<string, EDLClip>();
  for (const vt of initialEdl.sequence.videoTracks) {
    for (const clip of vt.clips) {
      if (clip.sceneId && !initialV1ClipByScene.has(clip.sceneId)) {
        initialV1ClipByScene.set(clip.sceneId, clip);
      }
    }
  }

  const { targetFrames, explicitTargetProvided } = resolveTargetFrames(input, calcTimebase, scenes);
  const { frameDurations, constrainedWarning } = allocateBeatDurations(
    scenes,
    targetFrames,
    explicitTargetProvided,
    calcTimebase,
    profile,
    appliedRules
  );

  if (constrainedWarning) {
    warnings.push({
      code: 'TARGET_DURATION_CONSTRAINED',
      message: constrainedWarning,
    });
  }

  if (scenes.length === 0) {
    warnings.push({
      code: 'NO_SCENES',
      message:
        'No se proporcionaron escenas narrativas; se devuelve un montaje vacío válido sin inventar contenido.',
    });
  }

  const v1Clips: EDLClip[] = [];
  const v2Clips: EDLClip[] = [];
  const v1Transitions: Transition[] = [];
  const proposedSubtitles: Subtitle[] = [];
  const assetUsageCount = new Map<string, number>();

  // Mapeo de ventana temporal de cada escena para alinear pistas de audio y subtítulos
  const beatWindowBySceneId = new Map<
    string,
    { startFrame: number; durationFrames: number }
  >();

  let cursorFrame = 0;
  let beatsWithSufficientIntent = 0;
  let beatsCoveredByRealMedia = 0;
  let beatsUsingFallbackPlaceholder = 0;
  let brollOverlaysPlaced = 0;

  scenes.forEach((scene, beatIdx) => {
    const durationFrames = frameDurations[beatIdx] ?? 1;
    const startFrame = cursorFrame;
    const beatDurationSeconds = framesToSeconds(durationFrames, calcTimebase);
    cursorFrame += durationFrames;
    beatWindowBySceneId.set(scene.id, { startFrame, durationFrames });

    const beatRole = inferBeatRole(scene, beatIdx, scenes.length, profile);
    const visualIntentText = (scene.visualIntent ?? '').trim();
    const narrationText = (scene.narrationText ?? '').trim();
    const titleText = (scene.title ?? '').trim();

    const intentTokens = tokenize(`${visualIntentText} ${titleText}`);
    const narrativeTokens = tokenize(`${narrationText} ${scene.notes ?? ''}`);
    const hasExplicitVisualBinding = Boolean(scene.videoAssetId || scene.imageAssetId);
    const insufficientIntent =
      visualIntentText.length < 4 &&
      narrationText.length < 4 &&
      !hasExplicitVisualBinding;

    if (insufficientIntent) {
      warnings.push({
        code: 'INSUFFICIENT_NARRATIVE_INTENT',
        sceneId: scene.id,
        message: `La escena "${scene.title || scene.id}" carece de intención visual y narración suficientes; selección sujeta a incertidumbre.`,
      });
    } else {
      beatsWithSufficientIntent++;
    }

    // Verificar si la escena declara recursos explícitos faltantes o marcados como isMissing
    const declaredChecks: Array<{
      assetId: string | undefined;
      expectedKind: 'video' | 'image' | 'audio';
    }> = [
      { assetId: scene.videoAssetId, expectedKind: 'video' },
      { assetId: scene.imageAssetId, expectedKind: 'image' },
      { assetId: scene.secondaryImageAssetId, expectedKind: 'image' },
      { assetId: scene.narrationAssetId, expectedKind: 'audio' },
      { assetId: scene.sfxAssetId, expectedKind: 'audio' },
    ];

    for (const check of declaredChecks) {
      if (!check.assetId) continue;
      const inRegistry = registry[check.assetId];
      const inLibrary = allAssetsById.get(check.assetId);
      const isMarkedMissing = Boolean(inLibrary?.isMissing);
      if (!inRegistry || isMarkedMissing) {
        const reason = !inRegistry
          ? `El recurso declarado "${check.assetId}" (${check.expectedKind}) no existe en la biblioteca ni en el EDL.`
          : `El recurso declarado "${inLibrary?.name ?? check.assetId}" (${check.assetId}) está marcado como faltante (isMissing).`;
        missingResources.push({
          sceneId: scene.id,
          sceneTitle: scene.title || scene.id,
          expectedKind: check.expectedKind,
          requestedAssetId: check.assetId,
          reason,
        });
        warnings.push({
          code: 'MISSING_DECLARED_ASSET',
          sceneId: scene.id,
          assetId: check.assetId,
          message: reason,
        });
      }
    }

    // Evaluar todos los candidatos visuales disponibles de manera determinista
    const evaluations = availableVisualPool
      .map((candidate) =>
        evaluateCandidate(
          candidate,
          scene,
          intentTokens,
          narrativeTokens,
          targetAspectRatio,
          assetUsageCount.get(candidate.id) ?? 0,
          appliedRules,
          beatDurationSeconds
        )
      )
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return a.candidate.id.localeCompare(b.candidate.id);
      });

    const topEval = evaluations[0];
    const hasSemanticOrExplicitMatch = Boolean(
      topEval &&
        (topEval.isExplicit ||
          topEval.matchedIntentTokens.length > 0 ||
          topEval.matchedNarrativeTokens.length > 0)
    );

    let chosenEval: CandidateEval | null = null;
    let matchStrategy: VisualMatchStrategy = 'missing-visual-fallback';

    if (topEval && (hasSemanticOrExplicitMatch || !appliedRules.strictMetadataMatching)) {
      chosenEval = topEval;
      if (topEval.isExplicit) {
        matchStrategy = 'explicit-scene-binding';
      } else if (
        topEval.matchedIntentTokens.length > 0 ||
        topEval.matchedNarrativeTokens.length > 0
      ) {
        matchStrategy = 'metadata-token-match';
      } else {
        matchStrategy = 'technical-availability-fallback';
      }
    }

    const limitations: string[] = [];
    if (insufficientIntent) {
      limitations.push('Intención narrativa insuficiente en la escena.');
    }

    let clipKind: EDLClip['kind'] = 'generated-bg';
    let mediaRefId: string | undefined;
    let selectedName: string | null = null;
    let loopSource = false;
    let sourceOutFrame = durationFrames;
    let confidence = 0.25;

    if (chosenEval) {
      const chosen = chosenEval.candidate;
      clipKind = chosen.kind;
      mediaRefId = chosen.id;
      selectedName = chosen.name;
      assetUsageCount.set(chosen.id, (assetUsageCount.get(chosen.id) ?? 0) + 1);
      beatsCoveredByRealMedia++;

      if (!chosenEval.hasDimensions) {
        limitations.push('El recurso carece de metadatos width/height; encuadre no verificado.');
        warnings.push({
          code: 'INCOMPLETE_MEDIA_METADATA',
          sceneId: scene.id,
          assetId: chosen.id,
          message: `Recurso "${chosen.name}" sin dimensiones width/height verificables.`,
        });
      }

      if (chosen.kind === 'video') {
        if (chosen.durationSeconds === undefined) {
          limitations.push('Duración real del vídeo fuente desconocida en metadatos.');
        } else if (chosen.durationFrames !== undefined && chosen.durationFrames < durationFrames) {
          loopSource = true;
          limitations.push(
            `El vídeo fuente dura ${chosen.durationSeconds.toFixed(2)}s (< ${beatDurationSeconds.toFixed(2)}s del beat); se habilita loopSource.`
          );
          warnings.push({
            code: 'SOURCE_SHORTER_THAN_BEAT',
            sceneId: scene.id,
            assetId: chosen.id,
            message: `Vídeo "${chosen.name}" más corto que el beat "${scene.title || scene.id}"; marcado con loopSource.`,
          });
        }
      }

      if (matchStrategy === 'technical-availability-fallback') {
        confidence = 0.4;
        limitations.push(
          'Sin coincidencia semántica directa con visualIntent; seleccionado por disponibilidad técnica.'
        );
        warnings.push({
          code: 'LOW_SEMANTIC_CONFIDENCE',
          sceneId: scene.id,
          assetId: chosen.id,
          message: `Baja afinidad semántica para "${scene.title || scene.id}": seleccionado "${chosen.name}" por disponibilidad técnica.`,
        });
      } else if (matchStrategy === 'explicit-scene-binding') {
        confidence = 0.98;
      } else {
        confidence = Math.min(
          0.95,
          0.55 +
            chosenEval.matchedIntentTokens.length * 0.12 +
            chosenEval.matchedNarrativeTokens.length * 0.06
        );
      }

      const ref = registry[chosen.id];
      sourceOutFrame = computeClipSourceOut(0, durationFrames, 1, ref, loopSource);
    } else {
      beatsUsingFallbackPlaceholder++;
      const missingReason =
        availableVisualPool.length === 0
          ? 'No existen recursos de vídeo o imagen disponibles en la biblioteca.'
          : 'Ningún recurso cumple el criterio estricto de coincidencia con la intención visual.';
      limitations.push(missingReason);
      missingResources.push({
        sceneId: scene.id,
        sceneTitle: scene.title || scene.id,
        expectedKind: 'video',
        reason: missingReason,
      });
      warnings.push({
        code: 'MISSING_VISUAL_RESOURCE',
        sceneId: scene.id,
        message: `Beat "${scene.title || scene.id}" sin recurso visual asignable: se usa marcador generated-bg.`,
      });
    }

    const prevV1 = initialV1ClipByScene.get(scene.id);
    const clipId = deterministicId('ad-clip-v1', `${beatIdx}:${scene.id}`);
    const matchedTokensAll = chosenEval
      ? [...chosenEval.matchedIntentTokens, ...chosenEval.matchedNarrativeTokens]
      : [];

    const reasonText =
      matchStrategy === 'explicit-scene-binding'
        ? `Recurso "${selectedName}" asignado explícitamente por la escena "${scene.title || scene.id}".`
        : matchStrategy === 'metadata-token-match'
        ? `Seleccionado "${selectedName}" por coincidencia de metadatos (${matchedTokensAll.join(', ')}) y perfil ${preset.label}.`
        : matchStrategy === 'technical-availability-fallback'
        ? `Seleccionado "${selectedName}" como respaldo técnico según perfil ${preset.label} al no haber coincidencia léxica directa.`
        : `Sin recurso visual compatible disponible para "${scene.title || scene.id}"; generado fondo de marcador.`;

    const discardedAlternatives: DiscardedCandidate[] = evaluations
      .filter((e) => e.candidate.id !== mediaRefId)
      .slice(0, 3)
      .map((e) => ({
        assetId: e.candidate.id,
        name: e.candidate.name,
        kind: e.candidate.kind,
        score: e.score,
        reason: e.discardReasonIfNotChosen,
      }));

    const clipProvenance = makeDirectorProvenance(
      createdAtIso,
      [scene.id, ...(mediaRefId ? [mediaRefId] : [])],
      confidence
    );
    const clipRationale: Rationale = {
      summary: reasonText,
      ruleOrCriterion: `${preset.profile}:${matchStrategy}`,
      metricsSnapshot: {
        beatIndex: beatIdx,
        beatRole,
        score: chosenEval?.score ?? 0,
        durationFrames,
        matchedTokenCount: matchedTokensAll.length,
      },
    };

    const audioSettings = appliedRules.preserveEmbeddedVideoAudio
      ? prevV1?.audio
        ? { ...prevV1.audio }
        : {
            gain:
              typeof scene.videoVolume === 'number' && Number.isFinite(scene.videoVolume)
                ? Math.max(0, Math.min(2, scene.videoVolume))
                : 1.0,
            isMuted: false,
            muteEmbeddedAudio: Boolean(scene.muteOriginalAudio),
            fadeInFrames: 0,
            fadeOutFrames: 0,
            jCutFrames: 0,
            lCutFrames: 0,
          }
      : undefined;

    const v1Clip: EDLClip = {
      id: clipId,
      trackId: 'track-v1',
      kind: clipKind,
      name: scene.title || selectedName || `Plano #${beatIdx + 1}`,
      sceneId: scene.id,
      ...(mediaRefId ? { mediaRefId } : {}),
      binding:
        matchStrategy === 'explicit-scene-binding'
          ? scene.videoAssetId
            ? 'scene-video'
            : 'scene-visual'
          : 'scene-visual',
      startFrame,
      durationFrames,
      sourceInFrame: 0,
      sourceOutFrame,
      playbackRate: 1,
      loopSource,
      cameraMotion: scene.cameraMotion,
      ...(scene.colorGrade ? { colorGrade: { ...scene.colorGrade } } : {}),
      ...(audioSettings ? { audio: audioSettings } : {}),
      provenance: clipProvenance,
      rationale: clipRationale,
    };
    v1Clips.push(v1Clip);

    const decisionId = deterministicId('ad-dec', `${beatIdx}:${scene.id}:${clipId}`);
    decisions.push({
      id: decisionId,
      category: 'shot-selection',
      beatIndex: beatIdx,
      sceneId: scene.id,
      clipId,
      ...(mediaRefId ? { selectedMediaRefId: mediaRefId } : {}),
      startFrame,
      durationFrames,
      provenance: clipProvenance,
      rationale: clipRationale,
    });

    decisions.push({
      id: deterministicId('ad-pace', `${beatIdx}:${scene.id}`),
      category: 'pacing-duration',
      beatIndex: beatIdx,
      sceneId: scene.id,
      clipId,
      startFrame,
      durationFrames,
      provenance: makeDirectorProvenance(createdAtIso, [scene.id], 0.9),
      rationale: {
        summary: `Duración de ${durationFrames} frames (${beatDurationSeconds.toFixed(2)}s) para rol "${beatRole}" bajo perfil ${preset.label}.`,
        ruleOrCriterion: `${preset.profile}:pacing-allocation`,
        metricsSnapshot: {
          requestedSeconds: scene.durationSeconds,
          assignedFrames: durationFrames,
          wordCount: countWords(narrationText),
        },
      },
    });

    justifications.push({
      decisionId,
      beatIndex: beatIdx,
      sceneId: scene.id,
      sceneTitle: scene.title || scene.id,
      beatRole,
      visualIntent: visualIntentText,
      selectedMediaRefId: mediaRefId ?? null,
      selectedAssetName: selectedName,
      selectedKind: clipKind,
      matchStrategy,
      matchedTokens: matchedTokensAll,
      score: chosenEval?.score ?? 0,
      reason: reasonText,
      discardedAlternatives,
      limitations,
    });

    // B-roll secundario en track-v2 si la escena define secondaryImageAssetId o el perfil lo habilita con candidato distinto
    if (durationFrames >= 4) {
      const secondaryCandidate = scene.secondaryImageAssetId
        ? availableVisualPool.find(
            (c) => c.id === scene.secondaryImageAssetId && c.id !== mediaRefId
          )
        : appliedRules.allowBrollOverlay
        ? evaluations.find(
            (e) =>
              e.candidate.id !== mediaRefId &&
              e.score >= appliedRules.brollScoreThreshold &&
              (e.matchedIntentTokens.length > 0 || e.matchedNarrativeTokens.length > 0)
          )?.candidate
        : undefined;

      if (secondaryCandidate) {
        const brollStart = startFrame + Math.floor(durationFrames * 0.25);
        const brollDuration = Math.max(
          1,
          Math.min(
            durationFrames - (brollStart - startFrame),
            Math.round(durationFrames * appliedRules.brollRatioOfBeat)
          )
        );
        const brollRef = registry[secondaryCandidate.id];
        const brollLoop =
          secondaryCandidate.kind === 'video' &&
          secondaryCandidate.durationFrames !== undefined &&
          secondaryCandidate.durationFrames < brollDuration;
        const brollClipId = deterministicId('ad-clip-v2', `${beatIdx}:${scene.id}:${secondaryCandidate.id}`);

        const brollProv = makeDirectorProvenance(
          createdAtIso,
          [scene.id, secondaryCandidate.id],
          scene.secondaryImageAssetId === secondaryCandidate.id ? 0.92 : 0.78
        );
        const brollRat: Rationale = {
          summary: `B-roll "${secondaryCandidate.name}" insertado en V2 sobre beat "${scene.title || scene.id}".`,
          ruleOrCriterion: `${preset.profile}:broll-overlay`,
          metricsSnapshot: { brollStart, brollDuration },
        };

        v2Clips.push({
          id: brollClipId,
          trackId: 'track-v2',
          kind: secondaryCandidate.kind,
          name: `${secondaryCandidate.name} (B-Roll)`,
          sceneId: scene.id,
          mediaRefId: secondaryCandidate.id,
          binding: 'scene-visual',
          startFrame: brollStart,
          durationFrames: brollDuration,
          sourceInFrame: 0,
          sourceOutFrame: computeClipSourceOut(0, brollDuration, 1, brollRef, brollLoop),
          playbackRate: 1,
          loopSource: brollLoop,
          audio: {
            gain: 0,
            isMuted: true,
            muteEmbeddedAudio: true,
            fadeInFrames: 0,
            fadeOutFrames: 0,
            jCutFrames: 0,
            lCutFrames: 0,
          },
          provenance: brollProv,
          rationale: brollRat,
        });
        brollOverlaysPlaced++;
        decisions.push({
          id: deterministicId('ad-broll', brollClipId),
          category: 'broll-overlay',
          beatIndex: beatIdx,
          sceneId: scene.id,
          clipId: brollClipId,
          selectedMediaRefId: secondaryCandidate.id,
          startFrame: brollStart,
          durationFrames: brollDuration,
          provenance: brollProv,
          rationale: brollRat,
        });
      }
    }

    // Transiciones entre planos consecutivos de V1
    if (beatIdx > 0) {
      const prevClip = v1Clips[beatIdx - 1];
      const trType = mapSceneTransition(scene.transition, appliedRules.defaultTransition);
      const requestedTrSeconds =
        scene.transition === 'Cut'
          ? 0
          : scene.transitionDurationSeconds ?? appliedRules.transitionSeconds;
      const maxAllowedFrames = Math.floor(Math.min(prevClip.durationFrames, durationFrames) / 2);
      const trFrames =
        trType === 'cut'
          ? 0
          : Math.min(maxAllowedFrames, secondsToFrames(requestedTrSeconds, calcTimebase, 0));

      if (trFrames > 0) {
        const trId = deterministicId('ad-tr', `${prevClip.id}:${clipId}`);
        const trProv = makeDirectorProvenance(createdAtIso, [prevClip.id, clipId], 0.9);
        const trRat: Rationale = {
          summary: `Transición "${trType}" (${trFrames} frames) coherente con perfil ${preset.label}.`,
          ruleOrCriterion: `${preset.profile}:transition-rule`,
        };
        v1Transitions.push({
          id: trId,
          type: trType,
          durationFrames: trFrames,
          easing: appliedRules.transitionEasing,
          fromClipId: prevClip.id,
          toClipId: clipId,
          provenance: trProv,
          rationale: trRat,
        });
        decisions.push({
          id: deterministicId('ad-dec-tr', trId),
          category: 'transition',
          beatIndex: beatIdx,
          sceneId: scene.id,
          clipId,
          startFrame,
          durationFrames: trFrames,
          provenance: trProv,
          rationale: trRat,
        });
      }
    }

    // Subtítulos reales del guion realineados proporcionalmente al beat propuesto
    const cues = subtitleCues(scene);
    const origSceneDur =
      Number.isFinite(scene.durationSeconds) && scene.durationSeconds > 0
        ? scene.durationSeconds
        : beatDurationSeconds;

    for (const cue of cues) {
      const relStart = origSceneDur > 0 ? cue.start / origSceneDur : 0;
      const relEnd = origSceneDur > 0 ? cue.end / origSceneDur : 1;
      const subStart = startFrame + Math.round(relStart * durationFrames);
      const subEnd = Math.min(
        startFrame + durationFrames,
        startFrame + Math.round(relEnd * durationFrames)
      );
      const subDur = subEnd - subStart;
      if (subDur < 1) continue;

      proposedSubtitles.push({
        id: deterministicId('ad-sub', `${scene.id}:${cue.index}:${cue.text}`),
        sceneId: scene.id,
        text: cue.text,
        startFrame: subStart,
        durationFrames: subDur,
        animation: cue.animation ?? 'Fade',
        ...(initialEdl.metadata.subtitleFontFamily || initialEdl.metadata.subtitleColor
          ? {
              style: {
                ...(initialEdl.metadata.subtitleFontFamily
                  ? { fontFamily: initialEdl.metadata.subtitleFontFamily }
                  : {}),
                ...(initialEdl.metadata.subtitleColor
                  ? { color: initialEdl.metadata.subtitleColor }
                  : {}),
              },
            }
          : {}),
        source: 'script-sync',
        provenance: makeDirectorProvenance(createdAtIso, [scene.id], 0.95),
        rationale: {
          summary: `Subtítulo sincronizado con la ventana del beat "${scene.title || scene.id}".`,
          ruleOrCriterion: 'subtitle-beat-alignment',
        },
      });
    }
  });

  const proposedDurationFrames = cursorFrame;

  // Conservar y alinear pistas de audio P0 (`track-a1`, `track-a2`, `track-a3` y pistas adicionales)
  const sceneIdsWithNarration = new Set<string>();
  let hasGlobalNarration = false;
  const audioTracks: AudioTrack[] = [];

  if (appliedRules.preserveAudioTracks) {
    for (const origTrack of initialEdl.sequence.audioTracks) {
      const mappedClips: EDLClip[] = [];

      for (const clip of origTrack.clips) {
        if (proposedDurationFrames === 0) continue;

        const mediaRef = clip.mediaRefId ? registry[clip.mediaRefId] : undefined;

        if (clip.binding === 'global-music' || clip.binding === 'global-narration') {
          if (clip.binding === 'global-narration') hasGlobalNarration = true;
          const dur = Math.max(1, proposedDurationFrames);
          mappedClips.push({
            ...clip,
            ...(clip.audio ? { audio: { ...clip.audio } } : {}),
            startFrame: 0,
            durationFrames: dur,
            sourceOutFrame: computeClipSourceOut(
              clip.sourceInFrame,
              dur,
              clip.playbackRate,
              mediaRef,
              clip.loopSource
            ),
            provenance: makeDirectorProvenance(
              createdAtIso,
              [clip.id, ...(clip.mediaRefId ? [clip.mediaRefId] : [])],
              0.98
            ),
            rationale: {
              summary: `Recurso global "${clip.name}" preservado y ajustado a la duración de la propuesta.`,
              ruleOrCriterion: 'p0-audio-global-preservation',
            },
          });
          continue;
        }

        if (clip.sceneId && beatWindowBySceneId.has(clip.sceneId)) {
          const win = beatWindowBySceneId.get(clip.sceneId)!;
          if (origTrack.id === TRACK_A1_ID && clip.mediaRefId) {
            sceneIdsWithNarration.add(clip.sceneId);
          }
          const dur =
            clip.binding === 'scene-sfx'
              ? Math.max(1, proposedDurationFrames - win.startFrame)
              : win.durationFrames;
          mappedClips.push({
            ...clip,
            ...(clip.audio ? { audio: { ...clip.audio } } : {}),
            startFrame: win.startFrame,
            durationFrames: dur,
            sourceOutFrame: computeClipSourceOut(
              clip.sourceInFrame,
              dur,
              clip.playbackRate,
              mediaRef,
              clip.loopSource
            ),
            provenance: makeDirectorProvenance(
              createdAtIso,
              [clip.id, clip.sceneId, ...(clip.mediaRefId ? [clip.mediaRefId] : [])],
              0.96
            ),
            rationale: {
              summary: `Audio de escena "${clip.name}" realineado al nuevo inicio/duración del beat.`,
              ruleOrCriterion: 'p0-audio-scene-alignment',
            },
          });
          continue;
        }

        // Clip manual del timeline: conservar dentro de los límites de secuencia
        if (clip.startFrame >= proposedDurationFrames) {
          warnings.push({
            code: 'AUDIO_CLIP_TRUNCATED_TO_TARGET',
            assetId: clip.mediaRefId,
            message: `Clip de audio "${clip.name}" fuera de la duración objetivo (${proposedDurationFrames} frames); omitido en esta propuesta.`,
          });
          continue;
        }
        const boundedDuration = Math.min(
          clip.durationFrames,
          proposedDurationFrames - clip.startFrame
        );
        if (boundedDuration < clip.durationFrames) {
          warnings.push({
            code: 'AUDIO_CLIP_TRUNCATED_TO_TARGET',
            assetId: clip.mediaRefId,
            message: `Clip de audio "${clip.name}" recortado de ${clip.durationFrames} a ${boundedDuration} frames para respetar la duración objetivo.`,
          });
        }
        if (origTrack.id === TRACK_A1_ID && clip.sceneId && clip.mediaRefId) {
          sceneIdsWithNarration.add(clip.sceneId);
        }
        mappedClips.push({
          ...clip,
          ...(clip.audio ? { audio: { ...clip.audio } } : {}),
          durationFrames: boundedDuration,
          sourceOutFrame: computeClipSourceOut(
            clip.sourceInFrame,
            boundedDuration,
            clip.playbackRate,
            mediaRef,
            clip.loopSource
          ),
        });
      }

      audioTracks.push({
        ...origTrack,
        clips: mappedClips,
      });
    }

    // Añadir narraciones o SFX declarados en `scenes` que no estuvieran ya en las pistas del EDL inicial
    const a1Track = audioTracks.find((t) => t.id === TRACK_A1_ID);
    const a3Track = audioTracks.find((t) => t.id === TRACK_A3_ID);

    for (const scene of scenes) {
      const win = beatWindowBySceneId.get(scene.id);
      if (!win) continue;

      if (
        scene.narrationAssetId &&
        a1Track &&
        !sceneIdsWithNarration.has(scene.id) &&
        registry[scene.narrationAssetId]
      ) {
        const ref = registry[scene.narrationAssetId];
        sceneIdsWithNarration.add(scene.id);
        a1Track.clips.push({
          id: deterministicId('ad-a1', `${scene.id}:${scene.narrationAssetId}`),
          trackId: TRACK_A1_ID,
          kind: 'audio',
          name: `${ref.name} (Escena)`,
          sceneId: scene.id,
          mediaRefId: scene.narrationAssetId,
          binding: 'scene-narration',
          startFrame: win.startFrame,
          durationFrames: win.durationFrames,
          sourceInFrame: 0,
          sourceOutFrame: computeClipSourceOut(0, win.durationFrames, 1, ref, false),
          playbackRate: 1,
          loopSource: false,
          audio: {
            gain: 1.0,
            isMuted: false,
            fadeInFrames: 0,
            fadeOutFrames: 0,
            jCutFrames: 0,
            lCutFrames: 0,
          },
          provenance: makeDirectorProvenance(createdAtIso, [scene.id, scene.narrationAssetId], 0.98),
          rationale: {
            summary: `Narración de escena "${scene.title || scene.id}" preservada en A1.`,
            ruleOrCriterion: 'p0-scene-narration-preservation',
          },
        });
      }

      if (
        scene.sfxAssetId &&
        a3Track &&
        registry[scene.sfxAssetId] &&
        !a3Track.clips.some((c) => c.sceneId === scene.id && c.mediaRefId === scene.sfxAssetId) &&
        proposedDurationFrames > win.startFrame
      ) {
        const ref = registry[scene.sfxAssetId];
        const sfxDur = proposedDurationFrames - win.startFrame;
        a3Track.clips.push({
          id: deterministicId('ad-a3', `${scene.id}:${scene.sfxAssetId}`),
          trackId: TRACK_A3_ID,
          kind: 'audio',
          name: ref.name,
          sceneId: scene.id,
          mediaRefId: scene.sfxAssetId,
          binding: 'scene-sfx',
          startFrame: win.startFrame,
          durationFrames: sfxDur,
          sourceInFrame: 0,
          sourceOutFrame: computeClipSourceOut(0, sfxDur, 1, ref, false),
          playbackRate: 1,
          loopSource: false,
          audio: {
            gain: DEFAULT_SFX_VOLUME,
            isMuted: false,
            fadeInFrames: 0,
            fadeOutFrames: 0,
            jCutFrames: 0,
            lCutFrames: 0,
          },
          provenance: makeDirectorProvenance(createdAtIso, [scene.id, scene.sfxAssetId], 0.96),
          rationale: {
            summary: `Efecto sonoro de escena "${scene.title || scene.id}" preservado en A3.`,
            ruleOrCriterion: 'p0-scene-sfx-preservation',
          },
        });
      }
    }

    decisions.push({
      id: deterministicId('ad-audio-pres', `${initialEdl.edlId}:${proposedDurationFrames}`),
      category: 'audio-preservation',
      startFrame: 0,
      durationFrames: proposedDurationFrames,
      provenance: makeDirectorProvenance(createdAtIso, [initialEdl.edlId], 1.0),
      rationale: {
        summary: `Pistas de audio P0 (${audioTracks.map((t) => t.id).join(', ')}) y configuración de mezcla preservadas y realineadas.`,
        ruleOrCriterion: 'p0-audio-preservation',
        metricsSnapshot: {
          audioTrackCount: audioTracks.length,
          duckingEnabled: initialEdl.sequence.audioMix.duckingEnabled,
          masterVolume: initialEdl.sequence.audioMix.masterVolume,
        },
      },
    });
  } else {
    audioTracks.push(
      {
        id: TRACK_A1_ID,
        name: 'Audio 1 (Locución)',
        role: 'narration',
        order: 0,
        volume: 1,
        isMuted: false,
        isSolo: false,
        isLocked: false,
        clips: [],
      },
      {
        id: TRACK_A2_ID,
        name: 'Audio 2 (Música)',
        role: 'music',
        order: 1,
        volume: 0.6,
        isMuted: false,
        isSolo: false,
        isLocked: false,
        clips: [],
      },
      {
        id: TRACK_A3_ID,
        name: 'Audio 3 (Efectos)',
        role: 'sfx',
        order: 2,
        volume: 1,
        isMuted: false,
        isSolo: false,
        isLocked: false,
        clips: [],
      }
    );
  }

  const videoTracks: VideoTrack[] = [
    {
      id: 'track-v1',
      name: 'Video 1 (Base)',
      role: 'primary',
      order: 0,
      isVisible: true,
      isLocked: false,
      clips: v1Clips,
      transitions: v1Transitions,
    },
    {
      id: 'track-v2',
      name: 'Video 2 (Capas / Overlays)',
      role: 'overlay',
      order: 1,
      isVisible: true,
      isLocked: false,
      clips: v2Clips,
      transitions: [],
    },
  ];

  const sequence = {
    id: deterministicId('seq-ad', `${initialEdl.projectId}:${profile}:${initialEdl.revision + 1}`),
    name: `${initialEdl.sequence.name} (${preset.label})`,
    fps,
    fpsRational,
    timebase: proposedTimebase,
    canvas: { ...initialEdl.sequence.canvas },
    durationFrames: proposedDurationFrames,
    videoTracks,
    audioTracks,
    subtitles: proposedSubtitles,
    audioMix: {
      ...initialEdl.sequence.audioMix,
      embeddedVideoTrack: { ...initialEdl.sequence.audioMix.embeddedVideoTrack },
    },
  };

  const metadata = { ...initialEdl.metadata };
  const defaultRenderProfile = {
    ...initialEdl.defaultRenderProfile,
    ...(initialEdl.defaultRenderProfile.fpsRational
      ? { fpsRational: { ...initialEdl.defaultRenderProfile.fpsRational } }
      : {}),
    videoCodecPriority: [...initialEdl.defaultRenderProfile.videoCodecPriority],
    audioCodecPriority: [...initialEdl.defaultRenderProfile.audioCodecPriority],
  };

  const revision = initialEdl.revision + 1;
  const edlId = deterministicId('edl-ad', `${initialEdl.projectId}:${profile}:rev${revision}`);
  const deterministicHash = computeDeterministicHash({
    schemaVersion: '1.0',
    projectId: initialEdl.projectId,
    revision,
    rulesVersion: AUTO_DIRECTOR_RULES_VERSION,
    profile,
    metadata,
    mediaRegistry: registry,
    sequence,
    defaultRenderProfile,
  });

  const proposedEdl: EDLDocument = {
    schemaVersion: '1.0',
    edlId,
    projectId: initialEdl.projectId,
    revision,
    deterministicHash,
    metadata,
    mediaRegistry: registry,
    sequence,
    defaultRenderProfile,
  };

  const assetsForValidation = Array.from(allAssetsById.values());
  const validation = validateEdlDocument(
    proposedEdl,
    assetsForValidation.length > 0 ? assetsForValidation : undefined
  );

  for (const valErr of validation.errors) {
    errors.push({
      code: valErr.code,
      message: valErr.message,
      path: valErr.path,
      entityId: valErr.entityId,
    });
  }

  for (const valWarn of validation.warnings) {
    warnings.push({
      code: valWarn.code,
      message: valWarn.message,
      path: valWarn.path,
      assetId: valWarn.entityId,
    });
  }

  const beatsWithNarrationAudio = hasGlobalNarration
    ? scenes.length
    : sceneIdsWithNarration.size;

  const coverage: NarrativeCoverageMetrics = {
    totalBeats: scenes.length,
    beatsWithSufficientIntent,
    beatsCoveredByRealMedia,
    beatsUsingFallbackPlaceholder,
    beatsWithNarrationAudio,
    brollOverlaysPlaced,
    targetDurationFrames: targetFrames,
    proposedDurationFrames,
    durationDeltaFrames: proposedDurationFrames - targetFrames,
    visualCoverageRatio:
      scenes.length > 0 ? Number((beatsCoveredByRealMedia / scenes.length).toFixed(4)) : 1,
    intentCoverageRatio:
      scenes.length > 0 ? Number((beatsWithSufficientIntent / scenes.length).toFixed(4)) : 1,
  };

  return {
    rulesVersion: AUTO_DIRECTOR_RULES_VERSION,
    profile,
    appliedRules,
    proposedEdl,
    validation,
    valid: validation.valid && errors.length === 0,
    decisions,
    justifications,
    warnings,
    errors,
    missingResources,
    coverage,
  };
}
