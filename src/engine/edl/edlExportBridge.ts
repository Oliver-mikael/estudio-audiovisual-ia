// Puente compartido EDL → Render/Exportación (Fase D.1).
//
// Decide de forma determinista cuándo un `Project` debe reproducirse y exportarse
// mediante la canalización unificada (`projectToEdl` + `EdlCanvasRenderer` +
// `resolveEdlMediaAssets` + `edlToAudioProjectBridge`), e inspecciona de forma
// anticipada las capacidades reales del entorno antes de iniciar la exportación.

import type { Project, TimelineClip, TransitionType } from '../../types';
import type { EDLDocument, RationalRate } from '../../types/edl';
import { MOBILE_LIMIT, isLimitedForMobile } from '../capabilities';
import type { ExportContainer } from '../exporter';
import { ResolvedEdlMediaEntry, resolveEdlMediaAssets } from './edlPreview';
import { edlToAudioProjectBridge, projectToEdl } from './projectAdapter';
import { matchFpsSpecByNumber, normalizeRationalFps } from './timebase';

const LEGACY_SCENE_COMPATIBLE_TRANSITIONS = new Set<TransitionType>([
  'cut',
  'fade',
  'slide-left',
  'zoom-in',
]);

function clipRequiresEdlPipeline(clip: TimelineClip): boolean {
  if ((clip.offsetMs ?? 0) > 0) return true;
  if (clip.sourceOutMs !== undefined) return true;
  if (clip.loopSource) return true;
  if (clip.speed !== undefined && Math.abs(clip.speed - 1) > 1e-4) return true;
  if (clip.filterPreset && clip.filterPreset !== 'none') return true;
  if (clip.framing && clip.framing !== 'cover') return true;
  if (
    clip.colorAdjustments &&
    (Math.abs(clip.colorAdjustments.brightness) > 1e-4 ||
      Math.abs(clip.colorAdjustments.contrast - 1) > 1e-4 ||
      Math.abs(clip.colorAdjustments.saturation - 1) > 1e-4)
  ) {
    return true;
  }
  if (
    clip.transform &&
    (clip.transform.x !== 0 ||
      clip.transform.y !== 0 ||
      clip.transform.scale !== 1 ||
      clip.transform.rotation !== 0)
  ) {
    return true;
  }
  if (clip.opacity !== undefined && Math.abs(clip.opacity - 1) > 1e-4) return true;
  if (clip.animations && clip.animations.length > 0) return true;
  if (clip.type === 'text' || Boolean(clip.textStyle)) return true;
  if (clip.transition && !LEGACY_SCENE_COMPATIBLE_TRANSITIONS.has(clip.transition.type)) {
    return true;
  }
  return false;
}

/**
 * Determina si un `Project` debe evaluarse, previsualizarse y exportarse mediante
 * la canalización unificada `EdlCanvasRenderer` + `projectToEdl` para mantener
 * paridad exacta con el Preview EDL.
 *
 * Los proyectos clásicos simples (solo escenas con FPS enteros estándar y sin pistas V2
 * ni recortes/velocidad/filtros EDL) conservan `CanvasRenderEngine` heredado.
 */
export function shouldUseEdlRenderPipeline(project: Project): boolean {
  if (project.guidedProduction?.lastAppliedEdl) {
    return true;
  }

  const rational = project.settings?.fpsRational;
  if (rational && rational.den > 1) {
    return true;
  }
  const matchedSpec = matchFpsSpecByNumber(project.settings?.fps ?? 30);
  if (matchedSpec && matchedSpec.rational.den > 1) {
    return true;
  }

  const tracks = project.timeline?.tracks ?? [];
  const v1 = tracks.find((t) => t.id === 'track-v1');
  const v2 = tracks.find((t) => t.id === 'track-v2');
  const t1 = tracks.find((t) => t.id === 'track-t1');

  if (v1 && v1.isVisible === false) return true;
  if (v2 && (v2.clips.length > 0 || v2.isVisible === false)) return true;
  if (t1 && t1.isVisible === false) return true;

  for (const track of tracks) {
    if (track.type !== 'video') continue;
    if (track.id !== 'track-v1' && track.id !== 'track-v2' && track.clips.length > 0) {
      return true;
    }
    if (track.clips.some(clipRequiresEdlPipeline)) {
      return true;
    }
    if (
      (track.transitions ?? []).some(
        (tr) => !LEGACY_SCENE_COMPATIBLE_TRANSITIONS.has(tr.type)
      )
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Proyecta un `Project` a su `EDLDocument` efectivo de renderizado/exportación.
 */
export function buildEffectiveExportEdl(project: Project): EDLDocument {
  return projectToEdl(project);
}

/**
 * Inspecciona el proyecto, su EDL y las capacidades reales del entorno antes de iniciar
 * la exportación para avisar honestamente de límites móviles, respaldo MediaRecorder,
 * recursos faltantes o funciones Canvas 2D parcialmente aproximadas.
 */
export function collectExportLimitations(
  project: Project,
  edl: EDLDocument,
  options: {
    container: ExportContainer;
    usedWebCodecs: boolean;
    missingRefs?: ResolvedEdlMediaEntry[];
  }
): string[] {
  const limitations: string[] = [];

  if (isLimitedForMobile(project.settings)) {
    const reqW = project.settings.resolution.width;
    const reqH = project.settings.resolution.height;
    const reqFps = project.settings.fps || 30;
    const parts: string[] = [];
    if (reqW > MOBILE_LIMIT.width || reqH > MOBILE_LIMIT.height) {
      parts.push(`resolución ${reqW}×${reqH} → ${MOBILE_LIMIT.width}×${MOBILE_LIMIT.height}`);
    }
    if (reqFps > MOBILE_LIMIT.fps) {
      parts.push(`frecuencia ${reqFps} fps → ${MOBILE_LIMIT.fps} fps`);
    }
    limitations.push(
      `Límite móvil Android/WebView activo (${parts.join(', ')}) para evitar falta de memoria durante la codificación.`
    );
  }

  if (!options.usedWebCodecs && options.container === 'webm') {
    limitations.push(
      'WebCodecs no está disponible en este entorno: la exportación WebM usará captura MediaRecorder en tiempo real (la cadencia exacta de FPS racionales puede variar ligeramente frente al Preview).'
    );
  }

  let hasTemperature = false;
  let hasVignette = false;
  for (const track of edl.sequence.videoTracks) {
    for (const clip of track.clips) {
      if (clip.colorGrade?.temperature && clip.colorGrade.temperature !== 0) {
        hasTemperature = true;
      }
      if (clip.colorGrade?.vignette && clip.colorGrade.vignette > 0) {
        hasVignette = true;
      }
    }
  }

  if (hasTemperature) {
    limitations.push(
      'La temperatura de color no tiene filtro nativo equivalente en Canvas 2D (se conservan filterPreset, brillo, contraste y saturación).'
    );
  }
  if (hasVignette) {
    limitations.push(
      'El efecto de viñeteado (vignette) de la EDL no se aplica en el renderizador Canvas 2D actual.'
    );
  }
  if (edl.sequence.audioTracks.length > 3) {
    limitations.push(
      'El motor de audio P0 mezcla 4 buses principales (A1, A2, A3 y audio embebido); pistas extra se agrupan en su bus correspondiente.'
    );
  }

  if (options.missingRefs && options.missingRefs.length > 0) {
    limitations.push(
      `Recursos no disponibles (${options.missingRefs.length}): ${options.missingRefs
        .map((r) => r.name)
        .join(', ')}. Se renderiza aviso explícito sin sustituir por archivos ficticios.`
    );
  } else {
    const assetById = new Map((project.mediaAssets ?? []).map((a) => [a.id, a]));
    const flaggedMissing = Object.values(edl.mediaRegistry).filter((ref) => {
      const a = assetById.get(ref.assetId);
      return a?.isMissing === true;
    });
    if (flaggedMissing.length > 0) {
      limitations.push(
        `Recursos marcados como faltantes (${flaggedMissing.length}): ${flaggedMissing
          .map((r) => r.name)
          .join(', ')}.`
      );
    }
  }

  return limitations;
}

export async function prepareEdlExportBundle(project: Project): Promise<{
  edl: EDLDocument;
  fpsRational: RationalRate;
  resolvedMedia: Record<string, ResolvedEdlMediaEntry>;
  missingRefs: ResolvedEdlMediaEntry[];
  audioProject: Project;
}> {
  const edl = buildEffectiveExportEdl(project);
  const resolved = await resolveEdlMediaAssets(edl, project.mediaAssets);
  const audioProject = edlToAudioProjectBridge(edl, resolved.hydratedAssets);
  return {
    edl,
    fpsRational: normalizeRationalFps(edl.sequence.fpsRational ?? edl.sequence.fps),
    resolvedMedia: resolved.resolvedMedia,
    missingRefs: resolved.missingRefs,
    audioProject,
  };
}
