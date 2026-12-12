// Evaluador y adaptador puro de Preview para `EDLDocument` (Fase C).
//
// Lee directamente de `EDLDocument` (frames enteros + `fpsRational` + `timebase`)
// sin mutar ni sobrescribir el `Project` editable, resuelve blobs reales desde
// IndexedDB tras recargar, detecta recursos faltantes sin inventar sustitutos
// ficticios y proyecta el audio mediante `edlToAudioProjectBridge` hacia el motor P0.

import type { EasingCurve, MediaAsset, Project, SubtitleAnimation, TransitionType } from '../../types';
import type {
  EDLClip,
  EDLColorGrade,
  EDLDocument,
  MediaReference,
  Timebase,
  Transition,
  VideoTrack,
} from '../../types/edl';
import { KeyframeEngine } from '../../services/animation/keyframeEngine';
import { getMediaAssetBlob } from '../../services/storage/db';
import { edlToAudioProjectBridge } from './projectAdapter';
import { framesToSeconds, resolveSequenceTimebase } from './timebase';

export type ResolvedEdlMediaStatus = 'ready' | 'missing';

export interface ResolvedEdlMediaEntry {
  mediaRefId: string;
  name: string;
  kind: MediaReference['kind'];
  status: ResolvedEdlMediaStatus;
  url?: string;
  hasBlob: boolean;
  reason?: string;
}

export interface EdlMediaResolutionResult {
  resolvedMedia: Record<string, ResolvedEdlMediaEntry>;
  hydratedAssets: MediaAsset[];
  missingRefs: ResolvedEdlMediaEntry[];
}

export interface EvaluatedEdlTransform {
  x: number;
  y: number;
  scale: number;
  rotation: number;
  opacity: number;
  framing?: 'cover' | 'contain';
}

export interface EvaluatedEdlLayer {
  trackId: string;
  trackRole: VideoTrack['role'];
  clip: EDLClip;
  localFrame: number;
  sourceFrame: number;
  sourceTimeSeconds: number;
  mediaStatus: 'ready' | 'missing' | 'generated-bg' | 'text';
  mediaEntry?: ResolvedEdlMediaEntry;
  transform: EvaluatedEdlTransform;
  colorGrade?: EDLColorGrade;
  activeTransition?: {
    id: string;
    type: TransitionType;
    easing: EasingCurve;
    progress: number;
    durationFrames: number;
    fromClip: EDLClip;
    fromSourceTimeSeconds: number;
    fromMediaStatus: 'ready' | 'missing' | 'generated-bg' | 'text';
    fromMediaEntry?: ResolvedEdlMediaEntry;
    fromTransform: EvaluatedEdlTransform;
    fromColorGrade?: EDLColorGrade;
  };
}

export interface EvaluatedEdlSubtitle {
  id: string;
  text: string;
  animation: SubtitleAnimation;
  localTimeSeconds: number;
  durationSeconds: number;
  style?: {
    fontFamily?: string;
    color?: string;
  };
}

export interface EvaluatedEdlFrame {
  currentFrame: number;
  durationFrames: number;
  timeSeconds: number;
  durationSeconds: number;
  timebase: Timebase;
  baseLayer: EvaluatedEdlLayer | null;
  overlayLayers: EvaluatedEdlLayer[];
  activeSubtitles: EvaluatedEdlSubtitle[];
}

// Caché de Object URLs vivos por assetId (y firma de tamaño/timestamp para invalidar si cambia)
const edlBlobUrlCache = new Map<string, { signature: string; url: string }>();

function blobSignature(assetId: string, blob: Blob): string {
  return `${assetId}:${blob.size}:${blob.type}`;
}

function getOrCreateBlobUrl(assetId: string, blob: Blob): string {
  const sig = blobSignature(assetId, blob);
  const existing = edlBlobUrlCache.get(assetId);
  if (existing && existing.signature === sig) {
    return existing.url;
  }
  const url = URL.createObjectURL(blob);
  edlBlobUrlCache.set(assetId, { signature: sig, url });
  return url;
}

export function clearEdlBlobUrlCache(): void {
  edlBlobUrlCache.clear();
}

function isReusableNonVolatileUrl(url: string | undefined): url is string {
  if (!url) return false;
  return url.startsWith('data:') || url.startsWith('http://') || url.startsWith('https://');
}

function clampPlaybackRate(rate: number | undefined): number {
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0) return 1;
  return Math.max(0.25, Math.min(4, rate));
}

/**
 * Convierte un tiempo de reproducción (en segundos) al índice de frame entero dentro
 * de la secuencia EDL usando el `timebase` racional exacto.
 */
export function secondsToEdlFrame(edl: EDLDocument, timeSeconds: number): number {
  const timebase = resolveSequenceTimebase(edl.sequence);
  const totalFrames = Math.max(0, edl.sequence.durationFrames);
  if (totalFrames === 0 || !Number.isFinite(timeSeconds) || timeSeconds <= 0) {
    return 0;
  }
  const rawFrame = Math.floor((timeSeconds * timebase.den) / timebase.num + 1e-9);
  return Math.max(0, Math.min(totalFrames - 1, rawFrame));
}

export function edlDurationSeconds(edl: EDLDocument): number {
  const timebase = resolveSequenceTimebase(edl.sequence);
  return framesToSeconds(Math.max(0, edl.sequence.durationFrames), timebase);
}

/**
 * Calcula el frame de origen exacto dentro del clip respetando `sourceInFrame`,
 * `sourceOutFrame`, `playbackRate` y `loopSource`.
 */
export function computeEdlClipSourceFrame(clip: EDLClip, localFrame: number): number {
  const sourceIn = Math.max(0, Math.round(clip.sourceInFrame));
  const sourceOut = Math.max(sourceIn + 1, Math.round(clip.sourceOutFrame));
  const sourceSpan = Math.max(1, sourceOut - sourceIn);
  const clampedLocal = Math.max(0, Math.floor(localFrame));
  const rate = clampPlaybackRate(clip.playbackRate);
  const advance = Math.floor(clampedLocal * rate + 1e-9);

  if (clip.loopSource) {
    return sourceIn + (advance % sourceSpan);
  }
  return Math.min(sourceOut - 1, sourceIn + advance);
}

/**
 * Calcula posición, escala, rotación y opacidad reales del clip EDL:
 * prioriza keyframes (`animations`), después transformaciones estáticas (`transform`)
 * y finalmente `cameraMotion` declarada por AutoDirector/escena.
 */
export function evaluateEdlClipTransform(
  clip: EDLClip,
  localFrame: number,
  timebase: Timebase
): EvaluatedEdlTransform {
  const progress =
    clip.durationFrames > 1
      ? Math.max(0, Math.min(1, localFrame / Math.max(1, clip.durationFrames - 1)))
      : 0;

  if (clip.animations && clip.animations.length > 0) {
    const clipTimeMs = framesToSeconds(Math.max(0, localFrame), timebase) * 1000;
    const kf = KeyframeEngine.interpolateClipTransform(
      clip.animations,
      clipTimeMs,
      clip.transform,
      clip.transform?.opacity ?? 1
    );
    return {
      x: kf.positionX,
      y: kf.positionY,
      scale: kf.scale,
      rotation: kf.rotation,
      opacity: kf.opacity,
      ...(clip.transform?.framing ? { framing: clip.transform.framing } : {}),
    };
  }

  let x = clip.transform?.x ?? 0;
  const y = clip.transform?.y ?? 0;
  let scale = clip.transform?.scale ?? 1;
  const rotation = clip.transform?.rotation ?? 0;
  const opacity =
    clip.transform?.opacity !== undefined
      ? Math.max(0, Math.min(1, clip.transform.opacity))
      : 1;

  if (clip.cameraMotion === 'Zoom In') {
    scale *= 1.0 + progress * 0.15;
  } else if (clip.cameraMotion === 'Zoom Out') {
    scale *= 1.15 - progress * 0.15;
  } else if (clip.cameraMotion === 'Pan Left') {
    x -= progress * 40;
  } else if (clip.cameraMotion === 'Pan Right') {
    x += progress * 40;
  }

  return {
    x,
    y,
    scale,
    rotation,
    opacity,
    ...(clip.transform?.framing ? { framing: clip.transform.framing } : {}),
  };
}

/**
 * Resuelve todos los recursos declarados en `edl.mediaRegistry` (y clips referenciados)
 * usando los blobs en memoria del proyecto o recuperándolos desde IndexedDB tras recargar.
 * Nunca sustituye un recurso faltante por un archivo ficticio.
 */
export async function resolveEdlMediaAssets(
  edl: EDLDocument,
  projectMediaAssets: MediaAsset[] = []
): Promise<EdlMediaResolutionResult> {
  const byId = new Map(projectMediaAssets.map((a) => [a.id, a]));
  const resolvedMedia: Record<string, ResolvedEdlMediaEntry> = {};
  const hydratedAssets: MediaAsset[] = [...projectMediaAssets];
  const hydratedById = new Map(hydratedAssets.map((a) => [a.id, a]));
  const missingRefs: ResolvedEdlMediaEntry[] = [];

  const refs = Object.values(edl.mediaRegistry);
  // Incluir también cualquier mediaRefId referenciado en clips que no estuviese en mediaRegistry
  const refIdsSeen = new Set(refs.map((r) => r.id));
  const extraIds: string[] = [];
  for (const track of [...edl.sequence.videoTracks, ...edl.sequence.audioTracks]) {
    for (const clip of track.clips) {
      if (clip.mediaRefId && !refIdsSeen.has(clip.mediaRefId)) {
        refIdsSeen.add(clip.mediaRefId);
        extraIds.push(clip.mediaRefId);
      }
    }
  }

  const allTargets: Array<{ id: string; ref?: MediaReference }> = [
    ...refs.map((ref) => ({ id: ref.id, ref })),
    ...extraIds.map((id) => ({ id, ref: undefined })),
  ];

  await Promise.all(
    allTargets.map(async ({ id, ref }) => {
      const assetId = ref?.assetId ?? id;
      const inMemory = byId.get(assetId);
      const name = inMemory?.name ?? ref?.name ?? assetId;
      const kind: MediaReference['kind'] = inMemory?.type ?? ref?.kind ?? 'video';

      if (inMemory?.isMissing) {
        const entry: ResolvedEdlMediaEntry = {
          mediaRefId: id,
          name,
          kind,
          status: 'missing',
          hasBlob: false,
          reason: `El recurso «${name}» está marcado como faltante.`,
        };
        resolvedMedia[id] = entry;
        missingRefs.push(entry);
        return;
      }

      let blob: Blob | undefined = inMemory?.fileBlob;
      let storedAsset: MediaAsset | null = null;
      if (!blob) {
        storedAsset = await getMediaAssetBlob(assetId).catch(() => null);
        if (storedAsset?.fileBlob) {
          blob = storedAsset.fileBlob;
        }
      }

      if (blob) {
        const liveUrl = getOrCreateBlobUrl(assetId, blob);
        const existingHydrated = hydratedById.get(assetId);
        if (existingHydrated) {
          const updated: MediaAsset = {
            ...existingHydrated,
            fileBlob: blob,
            url: liveUrl,
            isMissing: false,
          };
          hydratedById.set(assetId, updated);
          const idx = hydratedAssets.findIndex((a) => a.id === assetId);
          if (idx >= 0) hydratedAssets[idx] = updated;
        } else if (storedAsset) {
          const added: MediaAsset = { ...storedAsset, url: liveUrl, isMissing: false };
          hydratedById.set(assetId, added);
          hydratedAssets.push(added);
        }

        resolvedMedia[id] = {
          mediaRefId: id,
          name,
          kind,
          status: 'ready',
          url: liveUrl,
          hasBlob: true,
        };
        return;
      }

      if (isReusableNonVolatileUrl(inMemory?.url)) {
        resolvedMedia[id] = {
          mediaRefId: id,
          name,
          kind,
          status: 'ready',
          url: inMemory.url,
          hasBlob: false,
        };
        return;
      }

      const entry: ResolvedEdlMediaEntry = {
        mediaRefId: id,
        name,
        kind,
        status: 'missing',
        hasBlob: false,
        reason: ref
          ? `No se encontró el binario de «${name}» en IndexedDB ni en memoria.`
          : `El recurso referenciado «${id}» no existe en mediaRegistry ni en la biblioteca.`,
      };
      resolvedMedia[id] = entry;
      missingRefs.push(entry);
    })
  );

  return { resolvedMedia, hydratedAssets, missingRefs };
}

function resolveClipMediaStatus(
  clip: EDLClip,
  resolvedMedia: Record<string, ResolvedEdlMediaEntry>
): {
  mediaStatus: EvaluatedEdlLayer['mediaStatus'];
  mediaEntry?: ResolvedEdlMediaEntry;
} {
  if (clip.kind === 'generated-bg' && !clip.mediaRefId) {
    return { mediaStatus: 'generated-bg' };
  }
  if (clip.kind === 'text' && !clip.mediaRefId) {
    return { mediaStatus: 'text' };
  }
  if (!clip.mediaRefId) {
    return {
      mediaStatus: 'missing',
      mediaEntry: {
        mediaRefId: clip.id,
        name: clip.name,
        kind: clip.kind === 'audio' ? 'audio' : clip.kind === 'image' ? 'image' : 'video',
        status: 'missing',
        hasBlob: false,
        reason: 'Clip visual sin mediaRefId asignado.',
      },
    };
  }

  const entry = resolvedMedia[clip.mediaRefId];
  if (!entry || entry.status === 'missing') {
    return {
      mediaStatus: 'missing',
      mediaEntry: entry ?? {
        mediaRefId: clip.mediaRefId,
        name: clip.name,
        kind: clip.kind === 'image' ? 'image' : 'video',
        status: 'missing',
        hasBlob: false,
        reason: `Recurso «${clip.mediaRefId}» no disponible en la biblioteca.`,
      },
    };
  }
  return { mediaStatus: 'ready', mediaEntry: entry };
}

function buildTrackLayerAtFrame(
  track: VideoTrack,
  currentFrame: number,
  timebase: Timebase,
  resolvedMedia: Record<string, ResolvedEdlMediaEntry>
): EvaluatedEdlLayer | null {
  const activeClip = track.clips.find(
    (c) => currentFrame >= c.startFrame && currentFrame < c.startFrame + c.durationFrames
  );
  if (!activeClip) return null;

  const localFrame = Math.max(0, currentFrame - activeClip.startFrame);
  const sourceFrame = computeEdlClipSourceFrame(activeClip, localFrame);
  const sourceTimeSeconds = framesToSeconds(sourceFrame, timebase);
  const { mediaStatus, mediaEntry } = resolveClipMediaStatus(activeClip, resolvedMedia);
  const transform = evaluateEdlClipTransform(activeClip, localFrame, timebase);

  let activeTransition: EvaluatedEdlLayer['activeTransition'];
  const incomingTransition: Transition | undefined = track.transitions.find(
    (tr) => tr.toClipId === activeClip.id && tr.type !== 'cut' && tr.durationFrames > 0
  );

  if (incomingTransition && localFrame < incomingTransition.durationFrames) {
    const fromClip = track.clips.find((c) => c.id === incomingTransition.fromClipId);
    if (fromClip) {
      const fromTailLocal = Math.max(0, fromClip.durationFrames - 1);
      const fromSourceFrame = computeEdlClipSourceFrame(fromClip, fromTailLocal);
      const fromResolved = resolveClipMediaStatus(fromClip, resolvedMedia);
      activeTransition = {
        id: incomingTransition.id,
        type: incomingTransition.type,
        easing: incomingTransition.easing,
        durationFrames: incomingTransition.durationFrames,
        progress: Math.max(
          0,
          Math.min(1, localFrame / Math.max(1, incomingTransition.durationFrames))
        ),
        fromClip,
        fromSourceTimeSeconds: framesToSeconds(fromSourceFrame, timebase),
        fromMediaStatus: fromResolved.mediaStatus,
        fromMediaEntry: fromResolved.mediaEntry,
        fromTransform: evaluateEdlClipTransform(fromClip, fromTailLocal, timebase),
        fromColorGrade: fromClip.colorGrade,
      };
    }
  }

  return {
    trackId: track.id,
    trackRole: track.role,
    clip: activeClip,
    localFrame,
    sourceFrame,
    sourceTimeSeconds,
    mediaStatus,
    mediaEntry,
    transform,
    colorGrade: activeClip.colorGrade,
    activeTransition,
  };
}

/**
 * Evalúa exactamente qué capas visuales, transiciones y subtítulos deben mostrarse
 * en un instante `timeSeconds` de un `EDLDocument`.
 */
export function evaluateEdlFrameAt(
  edl: EDLDocument,
  timeSeconds: number,
  resolvedMedia: Record<string, ResolvedEdlMediaEntry> = {}
): EvaluatedEdlFrame {
  const timebase = resolveSequenceTimebase(edl.sequence);
  const durationFrames = Math.max(0, edl.sequence.durationFrames);
  const durationSeconds = framesToSeconds(durationFrames, timebase);
  const currentFrame = secondsToEdlFrame(edl, timeSeconds);

  const visibleTracks = [...edl.sequence.videoTracks]
    .filter((t) => t.isVisible !== false)
    .sort((a, b) => a.order - b.order);

  let baseLayer: EvaluatedEdlLayer | null = null;
  const overlayLayers: EvaluatedEdlLayer[] = [];

  visibleTracks.forEach((track, idx) => {
    const evaluated = buildTrackLayerAtFrame(track, currentFrame, timebase, resolvedMedia);
    if (!evaluated) return;
    const isPrimary =
      !baseLayer && (track.role === 'primary' || track.id === 'track-v1' || idx === 0);
    if (isPrimary) {
      baseLayer = evaluated;
    } else {
      overlayLayers.push(evaluated);
    }
  });

  const activeSubtitles: EvaluatedEdlSubtitle[] = [];
  for (const sub of edl.sequence.subtitles ?? []) {
    if (currentFrame >= sub.startFrame && currentFrame < sub.startFrame + sub.durationFrames) {
      const localFrames = currentFrame - sub.startFrame;
      activeSubtitles.push({
        id: sub.id,
        text: sub.text,
        animation: sub.animation,
        localTimeSeconds: framesToSeconds(localFrames, timebase),
        durationSeconds: framesToSeconds(sub.durationFrames, timebase),
        style: sub.style,
      });
    }
  }

  return {
    currentFrame,
    durationFrames,
    timeSeconds,
    durationSeconds,
    timebase,
    baseLayer,
    overlayLayers,
    activeSubtitles,
  };
}

/**
 * Proyecta un `EDLDocument` al puente temporal de audio consumido por el motor P0
 * sin modificar el `Project` editable original ni duplicar lógica de mezcla.
 */
export function buildEdlAudioPreviewProject(
  edl: EDLDocument,
  hydratedAssets: MediaAsset[] = []
): Project {
  return edlToAudioProjectBridge(edl, hydratedAssets);
}

/**
 * Inspecciona el `EDLDocument` y documenta de forma explícita las limitaciones
 * reales frente a Canvas 2D o al flujo de exportación actual.
 */
export function inspectEdlPreviewLimitations(edl: EDLDocument): string[] {
  const limitations: string[] = [];
  let hasTemperature = false;
  let hasVignette = false;
  let hasTextClip = false;

  for (const track of edl.sequence.videoTracks) {
    for (const clip of track.clips) {
      if (clip.colorGrade?.temperature && clip.colorGrade.temperature !== 0) {
        hasTemperature = true;
      }
      if (clip.colorGrade?.vignette && clip.colorGrade.vignette > 0) {
        hasVignette = true;
      }
      if (clip.kind === 'text') {
        hasTextClip = true;
      }
    }
  }

  if (hasTemperature) {
    limitations.push(
      'El ajuste de temperatura de color en EDL no tiene filtro nativo equivalente en Canvas 2D (se aplican brillo, contraste y saturación).'
    );
  }
  if (hasVignette) {
    limitations.push(
      'El efecto de viñeteado (vignette) de EDL no se renderiza en la canalización Canvas 2D actual.'
    );
  }
  if (hasTextClip) {
    limitations.push(
      'Los clips de tipo texto en pistas de vídeo se muestran como capa informativa; la tipografía avanzada por clip depende de Fase D/E.'
    );
  }
  if (edl.sequence.audioTracks.length > 3) {
    limitations.push(
      'El motor de audio P0 mezcla los 4 buses principales (A1, A2, A3 y audio de vídeo); pistas adicionales declaradas en EDL se previsualizan dentro de su bus correspondiente.'
    );
  }

  limitations.push(
    'La exportación final (VideoExporter) sigue leyendo el Project editable hasta completar la conversión segura EDL → Project en Fase D.'
  );

  return limitations;
}
