// Servicios puros para el flujo de Producción Guiada (Fase B).
// Reutiliza `createEmptyProject`, `projectToEdl`, `buildAutoDirectorProposal` y la
// aritmética racional EDL v1.1 sin duplicar motores ni mutar el proyecto origen.

import { createEmptyProject } from '../../data/newProject';
import { findStyleTemplate } from '../../data/styleTemplates';
import {
  AutoDirectorProfile,
  AutoDirectorProposal,
  buildAutoDirectorProposal,
} from '../../engine/edl/autoDirector';
import {
  EdlCompatibilityIssue,
  EdlCompatibilityReport,
  edlToProject,
} from '../../engine/edl/edlToProject';
import { projectToEdl } from '../../engine/edl/projectAdapter';
import {
  normalizeRationalFps,
  rationalFpsToDisplayNumber,
} from '../../engine/edl/timebase';
import { validateEdlDocument } from '../../engine/edl/validator';
import {
  HistoryState,
  createHistory,
  pushHistory,
  undo as undoHistoryState,
} from '../history/history';
import {
  addVersionSnapshot,
  projectDurationOf,
} from '../versions/versions';
import type { ProjectVersion } from '../versions/versions';
import {
  UndoRedoManager,
  cloneProjectSnapshot,
} from '../timeline/timelineEngine';
import {
  deleteHistoryFromStorage,
  getHistoryFromStorage,
  getProjectVersions,
  saveHistoryToStorage,
  saveProjectToStorage,
  saveProjectVersions,
  type StoredHistory,
} from '../storage/db';
import {
  AppliedEdlRecord,
  ApprovedEdlProposalRecord,
  GuidedAutoDirectorProfile,
  GuidedProductionState,
  GuidedProposalSummary,
  GuidedWorkflowStep,
  Project,
  Scene,
} from '../../types';
import type { EDLDocument, RationalRate } from '../../types/edl';

export interface CreateGuidedProjectInput {
  title: string;
  ideaPrompt: string;
  targetDurationSeconds?: number;
  directorProfile?: GuidedAutoDirectorProfile;
  styleTemplateId?: string;
  fps?: number;
  aspectRatio?: Project['settings']['aspectRatio'];
  populateInitialScenes?: boolean;
}

export interface GuidedProposalRunResult {
  proposal: AutoDirectorProposal;
  summary: GuidedProposalSummary;
  evaluationScenes: Scene[];
  derivedScenesFromIdea: boolean;
}

export interface ApproveEdlProposalResult {
  valid: boolean;
  errors: string[];
  project: Project;
  record?: ApprovedEdlProposalRecord;
}

export interface EdlOverviewClipSummary {
  clipId: string;
  trackId: string;
  trackRole: 'primary' | 'overlay' | 'broll';
  name: string;
  sceneId?: string;
  kind: string;
  startFrame: number;
  durationFrames: number;
  mediaRefId?: string;
  mediaName?: string;
  mediaAvailable: boolean;
  rationaleSummary: string;
  ruleOrCriterion: string;
}

const DEFAULT_GUIDED_DURATION_SECONDS = 30;

function resolutionForAspectRatio(
  aspectRatio: Project['settings']['aspectRatio']
): { width: number; height: number } {
  switch (aspectRatio) {
    case '9:16':
      return { width: 720, height: 1280 };
    case '1:1':
      return { width: 720, height: 720 };
    case '4:5':
      return { width: 720, height: 900 };
    case '16:9':
    default:
      return { width: 1280, height: 720 };
  }
}

/**
 * Divide una idea o descripción en bloques narrativos deterministas para que
 * AutoDirector tenga beats iniciales evaluables sin depender de IA externa.
 */
export function buildInitialScenesFromIdea(
  ideaPrompt: string,
  targetDurationSeconds: number = DEFAULT_GUIDED_DURATION_SECONDS,
  defaultTransition: Scene['transition'] = 'Fade',
  seedTimestamp: number = 0
): Scene[] {
  const cleanIdea = ideaPrompt.trim();
  if (!cleanIdea) return [];

  const totalSeconds = Math.max(
    6,
    Math.round(Number.isFinite(targetDurationSeconds) ? targetDurationSeconds : DEFAULT_GUIDED_DURATION_SECONDS)
  );

  const rawSegments = cleanIdea
    .split(/\n+|(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  let segments: Array<{ title: string; narration: string; intent: string; motion: Scene['cameraMotion'] }>;

  if (rawSegments.length >= 2) {
    const capped = rawSegments.slice(0, 6);
    segments = capped.map((segment, index) => {
      const roleLabel =
        index === 0
          ? 'Apertura'
          : index === capped.length - 1
          ? 'Cierre'
          : `Bloque ${index + 1}`;
      return {
        title: `${roleLabel}: ${segment.slice(0, 42)}${segment.length > 42 ? '…' : ''}`,
        narration: segment,
        intent: segment,
        motion: index === 0 ? 'Zoom In' : index === capped.length - 1 ? 'Zoom Out' : 'Pan Right',
      };
    });
  } else {
    const baseText = rawSegments[0] ?? cleanIdea;
    segments = [
      {
        title: 'Apertura e idea principal',
        narration: baseText,
        intent: `${baseText} apertura introduccion`,
        motion: 'Zoom In',
      },
      {
        title: 'Desarrollo visual',
        narration: `Desarrollo: ${baseText}`,
        intent: `${baseText} detalle contexto proceso`,
        motion: 'Pan Right',
      },
      {
        title: 'Conclusión y cierre',
        narration: `Conclusión sobre ${baseText}`,
        intent: `${baseText} resultado cierre`,
        motion: 'Zoom Out',
      },
    ];
  }

  const count = segments.length;
  const baseDuration = Math.max(2, Math.floor(totalSeconds / count));
  let remainder = Math.max(0, totalSeconds - baseDuration * count);

  return segments.map((seg, idx) => {
    const extra = remainder > 0 ? 1 : 0;
    if (remainder > 0) remainder -= 1;
    const durationSeconds = baseDuration + extra;
    const idPrefix = seedTimestamp > 0 ? `${seedTimestamp}-` : '';

    return {
      id: `scene-guided-${idPrefix}${idx + 1}`,
      title: seg.title,
      narrationText: seg.narration,
      visualIntent: seg.intent,
      cameraMotion: seg.motion,
      transition: idx === 0 ? 'Cut' : defaultTransition,
      durationSeconds,
      subtitles: [seg.narration],
    };
  });
}

/**
 * Crea un proyecto limpio adaptado al flujo de Producción Guiada (sin datos demo).
 */
export function createGuidedProject(input: CreateGuidedProjectInput): Project {
  const styleTemplateId = input.styleTemplateId ?? 'youtube-educativo';
  const base = createEmptyProject(input.title, styleTemplateId);
  const template = findStyleTemplate(styleTemplateId);
  const cleanIdea = input.ideaPrompt.trim();
  const targetDurationSeconds =
    typeof input.targetDurationSeconds === 'number' && Number.isFinite(input.targetDurationSeconds)
      ? Math.max(5, Math.round(input.targetDurationSeconds))
      : DEFAULT_GUIDED_DURATION_SECONDS;
  const directorProfile: GuidedAutoDirectorProfile = input.directorProfile ?? 'narrative';
  const aspectRatio = input.aspectRatio ?? base.settings.aspectRatio;
  const fpsRational = normalizeRationalFps(input.fps ?? base.settings.fps);
  const fps = rationalFpsToDisplayNumber(fpsRational);
  const resolution = resolutionForAspectRatio(aspectRatio);

  const shouldPopulateScenes = input.populateInitialScenes !== false && cleanIdea.length > 0;
  const scenes = shouldPopulateScenes
    ? buildInitialScenesFromIdea(
        cleanIdea,
        targetDurationSeconds,
        template.settings.defaultTransition,
        base.createdAt
      )
    : [];

  return {
    ...base,
    description: cleanIdea,
    script: {
      ...base.script,
      summary: cleanIdea,
      scenes,
    },
    settings: {
      ...base.settings,
      fps,
      fpsRational,
      aspectRatio,
      resolution,
    },
    guidedProduction: {
      lastMode: 'guided',
      currentStep: 'media',
      ideaPrompt: cleanIdea,
      targetDurationSeconds,
      directorProfile,
      styleTemplateId,
    },
  };
}

/**
 * Actualiza de forma inmutable los metadatos persistentes del flujo guiado en `Project`.
 */
export function updateGuidedProductionState(
  project: Project,
  patch: Partial<GuidedProductionState>
): Project {
  return {
    ...project,
    guidedProduction: {
      ...project.guidedProduction,
      ...patch,
    },
  };
}

/**
 * Cambia el paso activo del asistente guiado preservándolo en el proyecto.
 */
export function setGuidedWorkflowStep(project: Project, step: GuidedWorkflowStep): Project {
  return updateGuidedProductionState(project, { currentStep: step, lastMode: 'guided' });
}

/**
 * Ejecuta AutoDirector de forma pura y determinista sobre el proyecto actual.
 * No muta el `Project` ni sobrescribe escenas/timeline; devuelve la propuesta EDL
 * validada y el resumen para inspección y fases posteriores (preview + aprobación C/D).
 */
export function generateGuidedAutoDirectorProposal(
  project: Project,
  options: {
    profile?: GuidedAutoDirectorProfile;
    targetDurationSeconds?: number;
    revisionTimestampIso?: string;
    nowMs?: number;
  } = {}
): GuidedProposalRunResult {
  const ideaText = (
    project.guidedProduction?.ideaPrompt ??
    project.description ??
    project.script.summary ??
    ''
  ).trim();

  const targetDurationSeconds =
    options.targetDurationSeconds ?? project.guidedProduction?.targetDurationSeconds;

  const profile: AutoDirectorProfile =
    options.profile ?? project.guidedProduction?.directorProfile ?? 'narrative';

  const hasExistingScenes = (project.script?.scenes?.length ?? 0) > 0;
  const derivedScenesFromIdea = !hasExistingScenes && ideaText.length > 0;
  const evaluationScenes = hasExistingScenes
    ? project.script.scenes
    : buildInitialScenesFromIdea(
        ideaText,
        targetDurationSeconds ?? DEFAULT_GUIDED_DURATION_SECONDS,
        project.settings.defaultTransition ?? 'Fade'
      );

  const evaluationProject: Project = derivedScenesFromIdea
    ? {
        ...project,
        script: {
          ...project.script,
          scenes: evaluationScenes,
        },
      }
    : project;

  const initialEdl = projectToEdl(evaluationProject);
  const revisionTimestampIso =
    options.revisionTimestampIso ??
    (typeof project.updatedAt === 'number' && project.updatedAt > 0
      ? new Date(project.updatedAt).toISOString()
      : '1970-01-01T00:00:00.000Z');

  const proposal = buildAutoDirectorProposal({
    initialEdl,
    scenes: evaluationScenes,
    mediaAssets: project.mediaAssets,
    ...(targetDurationSeconds !== undefined ? { targetDurationSeconds } : {}),
    profile,
    revisionTimestampIso,
  });

  const generatedAt = options.nowMs ?? Date.now();
  const summary: GuidedProposalSummary = {
    generatedAt,
    edlId: proposal.proposedEdl.edlId,
    deterministicHash: proposal.proposedEdl.deterministicHash,
    profile,
    ...(targetDurationSeconds !== undefined ? { targetDurationSeconds } : {}),
    proposedDurationFrames: proposal.coverage.proposedDurationFrames,
    fps: proposal.proposedEdl.sequence.fps,
    fpsRational: proposal.proposedEdl.sequence.fpsRational,
    valid: proposal.valid,
    approved: false,
    beatsTotal: proposal.coverage.totalBeats,
    beatsCoveredByRealMedia: proposal.coverage.beatsCoveredByRealMedia,
    brollOverlaysPlaced: proposal.coverage.brollOverlaysPlaced,
    warningsCount: proposal.warnings.length,
    missingResourcesCount: proposal.missingResources.length,
  };

  return {
    proposal,
    summary,
    evaluationScenes,
    derivedScenesFromIdea,
  };
}

/**
 * Guarda la propuesta EDL pendiente de aprobación dentro de `project.guidedProduction`
 * (sin modificar escenas, timeline ni assets del Project editable).
 * Limpia cualquier `approvedProposal` previa para evitar inconsistencias con la nueva propuesta.
 */
export function savePendingEdlProposal(
  project: Project,
  runResult: GuidedProposalRunResult,
  extraPatch: Partial<GuidedProductionState> = {}
): Project {
  return {
    ...project,
    guidedProduction: {
      ...project.guidedProduction,
      ...extraPatch,
      lastMode: 'guided',
      currentStep: extraPatch.currentStep ?? 'proposal',
      lastProposalSummary: runResult.summary,
      pendingEdl: runResult.proposal.proposedEdl,
      approvedProposal: undefined,
    },
  };
}

/**
 * Registra la aprobación humana de una propuesta EDL válida (Fase C).
 * Mantiene intacto el `Project` editable original (escenas, timeline, mediaAssets y settings);
 * la conversión efectiva EDL → Project queda reservada para Fase D.
 */
export function approveEdlProposal(
  project: Project,
  edl: EDLDocument,
  options: {
    profile?: GuidedAutoDirectorProfile;
    targetDurationSeconds?: number;
    nowMs?: number;
  } = {}
): ApproveEdlProposalResult {
  const validation = validateEdlDocument(edl, project.mediaAssets);
  const errors = validation.errors.map((e) => e.message);

  if (edl.sequence.durationFrames <= 0) {
    errors.push('La propuesta EDL no tiene una duración válida mayor que 0 frames.');
  }

  if (!validation.valid || errors.length > 0) {
    return {
      valid: false,
      errors: errors.length > 0 ? errors : ['La propuesta EDL no superó la validación técnica.'],
      project,
    };
  }

  const profile =
    options.profile ?? project.guidedProduction?.directorProfile ?? 'narrative';
  const targetDurationSeconds =
    options.targetDurationSeconds ?? project.guidedProduction?.targetDurationSeconds;

  const record: ApprovedEdlProposalRecord = {
    edlId: edl.edlId,
    deterministicHash: edl.deterministicHash,
    approvedAt: options.nowMs ?? Date.now(),
    profile,
    ...(targetDurationSeconds !== undefined ? { targetDurationSeconds } : {}),
    fps: edl.sequence.fps,
    fpsRational: edl.sequence.fpsRational,
    durationFrames: edl.sequence.durationFrames,
    edl,
  };

  const prevSummary = project.guidedProduction?.lastProposalSummary;
  const updatedSummary: GuidedProposalSummary | undefined = prevSummary
    ? {
        ...prevSummary,
        edlId: edl.edlId,
        deterministicHash: edl.deterministicHash,
        approved: true,
      }
    : undefined;

  const updatedProject: Project = {
    ...project,
    guidedProduction: {
      ...project.guidedProduction,
      lastMode: 'guided',
      currentStep: 'proposal',
      pendingEdl: edl,
      approvedProposal: record,
      ...(updatedSummary ? { lastProposalSummary: updatedSummary } : {}),
    },
  };

  return {
    valid: true,
    errors: [],
    project: updatedProject,
    record,
  };
}

/**
 * Descarta la propuesta EDL pendiente o aprobada sin alterar el Project editable.
 */
export function discardEdlProposal(project: Project): Project {
  return {
    ...project,
    guidedProduction: {
      ...project.guidedProduction,
      pendingEdl: undefined,
      approvedProposal: undefined,
      lastProposalSummary: undefined,
    },
  };
}

/**
 * Extrae una vista resumida de clips, recursos y justificaciones directamente desde
 * el `EDLDocument` (útil tras recargar desde IndexedDB cuando solo persiste el EDL).
 */
export function extractEdlOverview(
  edl: EDLDocument,
  projectMediaAssets: Project['mediaAssets'] = []
): EdlOverviewClipSummary[] {
  const assetById = new Map(projectMediaAssets.map((a) => [a.id, a]));
  const items: EdlOverviewClipSummary[] = [];

  const sortedTracks = [...edl.sequence.videoTracks].sort((a, b) => a.order - b.order);
  for (const track of sortedTracks) {
    const sortedClips = [...track.clips].sort((a, b) => a.startFrame - b.startFrame);
    for (const clip of sortedClips) {
      const ref = clip.mediaRefId ? edl.mediaRegistry[clip.mediaRefId] : undefined;
      const asset = ref ? assetById.get(ref.assetId) : undefined;
      const mediaAvailable =
        clip.kind === 'generated-bg' || clip.kind === 'text'
          ? true
          : Boolean(asset && !asset.isMissing);

      items.push({
        clipId: clip.id,
        trackId: track.id,
        trackRole: track.role,
        name: clip.name,
        sceneId: clip.sceneId,
        kind: clip.kind,
        startFrame: clip.startFrame,
        durationFrames: clip.durationFrames,
        mediaRefId: clip.mediaRefId,
        mediaName: ref?.name ?? asset?.name,
        mediaAvailable,
        rationaleSummary: clip.rationale?.summary ?? '',
        ruleOrCriterion: clip.rationale?.ruleOrCriterion ?? '',
      });
    }
  }

  return items;
}

export function formatRationalFpsLabel(
  fps: number,
  fpsRational?: RationalRate
): string {
  if (fpsRational && fpsRational.den !== 1) {
    return `${fps} fps (${fpsRational.num}/${fpsRational.den})`;
  }
  return `${fps} fps`;
}

export interface EdlIntegrationStorage {
  getProjectVersions: (projectId: string) => Promise<ProjectVersion[]>;
  saveProjectVersions: (projectId: string, snapshots: ProjectVersion[]) => Promise<void>;
  getHistoryFromStorage: (projectId: string) => Promise<StoredHistory | null>;
  saveHistoryToStorage: (
    projectId: string,
    history: { past: Project[]; present: Project; future: Project[] }
  ) => Promise<void>;
  deleteHistoryFromStorage: (projectId: string) => Promise<void>;
  saveProjectToStorage: (project: Project) => Promise<void>;
}

const DEFAULT_EDL_INTEGRATION_STORAGE: EdlIntegrationStorage = {
  getProjectVersions,
  saveProjectVersions,
  getHistoryFromStorage,
  saveHistoryToStorage,
  deleteHistoryFromStorage,
  saveProjectToStorage,
};

export interface ApplyApprovedEdlOptions {
  edl?: EDLDocument;
  undoRedoManager?: UndoRedoManager;
  historyState?: HistoryState<Project>;
  nowMs?: number;
}

export interface ApplyApprovedEdlResult {
  success: boolean;
  project: Project;
  backupSnapshot: Project;
  backupVersion: ProjectVersion;
  historyState?: HistoryState<Project>;
  report?: EdlCompatibilityReport;
  errors: string[];
  issues: EdlCompatibilityIssue[];
}

export interface ApplyApprovedEdlPersistenceResult extends ApplyApprovedEdlResult {
  rolledBack: boolean;
}

export interface RollbackAppliedEdlResult {
  success: boolean;
  project: Project;
  restoredFrom?: 'version' | 'history';
  errors: string[];
}

function createBackupVersionWithBlobs(project: Project, now: number): {
  snapshot: Project;
  version: ProjectVersion;
} {
  const snapshot = cloneProjectSnapshot(project);
  const version: ProjectVersion = {
    id: `version-pre-edl-${now}-${Math.random().toString(36).slice(2, 8)}`,
    projectId: project.id,
    createdAt: now,
    title: `${project.title} (antes de aplicar EDL)`,
    durationSeconds: projectDurationOf(project),
    sceneCount: project.script.scenes.length,
    project: snapshot,
  };
  return { snapshot, version };
}

/**
 * Aplica de forma pura una propuesta EDL aprobada sobre `originalProject`,
 * generando una copia de seguridad exacta previa y registrando el paso en
 * `UndoRedoManager` / `HistoryState` solo si la conversión supera todas las validaciones.
 */
export function applyApprovedEdlToProject(
  originalProject: Project,
  options: ApplyApprovedEdlOptions = {}
): ApplyApprovedEdlResult {
  const now = options.nowMs ?? Date.now();
  const { snapshot: backupSnapshot, version: backupVersion } = createBackupVersionWithBlobs(
    originalProject,
    now
  );

  const targetEdl = options.edl ?? originalProject.guidedProduction?.approvedProposal?.edl;
  if (!targetEdl) {
    return {
      success: false,
      project: originalProject,
      backupSnapshot,
      backupVersion,
      errors: [
        'No hay ninguna propuesta EDL aprobada para aplicar al proyecto editable.',
      ],
      issues: [
        {
          code: 'UNAPPROVED_PROPOSAL',
          severity: 'error',
          message:
            'No hay ninguna propuesta EDL aprobada para aplicar al proyecto editable.',
          path: 'guidedProduction.approvedProposal',
        },
      ],
    };
  }

  const conversion = edlToProject(targetEdl, originalProject, {
    requireApproved: true,
    verifyHash: true,
    nowMs: now,
  });

  if (!conversion.success) {
    return {
      success: false,
      project: originalProject,
      backupSnapshot,
      backupVersion,
      report: conversion.report,
      errors: conversion.errors,
      issues: conversion.issues,
    };
  }

  const appliedRecord: AppliedEdlRecord = {
    ...(conversion.project.guidedProduction?.lastAppliedEdl ?? {
      edlId: targetEdl.edlId,
      deterministicHash: targetEdl.deterministicHash,
      appliedAt: now,
      profile: originalProject.guidedProduction?.approvedProposal?.profile ?? 'narrative',
      fps: conversion.project.settings.fps,
      fpsRational: conversion.project.settings.fpsRational,
      durationFrames: targetEdl.sequence.durationFrames,
    }),
    backupVersionId: backupVersion.id,
  };

  const convertedWithBackupRef: Project = {
    ...conversion.project,
    guidedProduction: {
      ...conversion.project.guidedProduction,
      lastAppliedEdl: appliedRecord,
    },
  };

  if (options.undoRedoManager) {
    options.undoRedoManager.pushState(backupSnapshot);
  }

  const baseHistory = options.historyState ?? createHistory(backupSnapshot);
  const nextHistory = pushHistory(baseHistory, convertedWithBackupRef);

  return {
    success: true,
    project: convertedWithBackupRef,
    backupSnapshot,
    backupVersion,
    historyState: nextHistory,
    report: conversion.report,
    errors: [],
    issues: conversion.issues,
  };
}

/**
 * Ejecuta la aplicación segura EDL → Project con respaldo previo, actualización de
 * versiones/historial y persistencia en IndexedDB. Si falla cualquier paso, revierte
 * las escrituras y devuelve el proyecto original intacto (`rolledBack: true`).
 */
export async function applyApprovedEdlWithPersistence(
  originalProject: Project,
  options: ApplyApprovedEdlOptions & { storage?: EdlIntegrationStorage } = {}
): Promise<ApplyApprovedEdlPersistenceResult> {
  const storage = options.storage ?? DEFAULT_EDL_INTEGRATION_STORAGE;
  const undoManagerBackup = options.undoRedoManager
    ? options.undoRedoManager.exportHistoryStacks(originalProject)
    : null;

  const result = applyApprovedEdlToProject(originalProject, options);
  if (!result.success) {
    return {
      ...result,
      rolledBack: false,
    };
  }

  let prevVersions: ProjectVersion[] = [];
  let prevHistory: StoredHistory | null = null;
  let versionsWritten = false;
  let historyWritten = false;

  try {
    prevVersions = await storage.getProjectVersions(originalProject.id);
    prevHistory = await storage.getHistoryFromStorage(originalProject.id);

    const nextVersions = addVersionSnapshot(prevVersions, result.backupVersion);
    await storage.saveProjectVersions(originalProject.id, nextVersions);
    versionsWritten = true;

    const nextHistoryState = prevHistory
      ? pushHistory(
          {
            past: prevHistory.past,
            present: cloneProjectSnapshot(result.backupSnapshot),
            future: prevHistory.future,
          },
          cloneProjectSnapshot(result.project)
        )
      : {
          past: [cloneProjectSnapshot(result.backupSnapshot)],
          present: cloneProjectSnapshot(result.project),
          future: [],
        };

    await storage.saveHistoryToStorage(originalProject.id, nextHistoryState);
    historyWritten = true;

    await storage.saveProjectToStorage(result.project);

    return {
      ...result,
      historyState: nextHistoryState,
      rolledBack: false,
    };
  } catch (err: unknown) {
    // Rollback atómico de memoria y almacenamiento persistente
    if (options.undoRedoManager && undoManagerBackup) {
      options.undoRedoManager.hydrateFromHistory(
        undoManagerBackup.past,
        undoManagerBackup.future
      );
    }

    if (historyWritten) {
      if (prevHistory) {
        await storage
          .saveHistoryToStorage(originalProject.id, {
            past: prevHistory.past,
            present: prevHistory.present,
            future: prevHistory.future,
          })
          .catch(() => undefined);
      } else {
        await storage.deleteHistoryFromStorage(originalProject.id).catch(() => undefined);
      }
    }

    if (versionsWritten) {
      await storage
        .saveProjectVersions(originalProject.id, prevVersions)
        .catch(() => undefined);
    }

    await storage.saveProjectToStorage(result.backupSnapshot).catch(() => undefined);

    const message =
      err instanceof Error
        ? err.message
        : 'Error al guardar el proyecto convertido en almacenamiento local.';

    return {
      success: false,
      rolledBack: true,
      project: originalProject,
      backupSnapshot: result.backupSnapshot,
      backupVersion: result.backupVersion,
      report: result.report,
      errors: [
        `No se pudo completar la persistencia (${message}). Se restauró el proyecto original sin cambios.`,
      ],
      issues: result.issues,
    };
  }
}

/**
 * Restaura un `Project` previo desde una instantánea de copia de seguridad conservando
 * la propuesta aprobada actual (para poder reintentar o editar en guiado) y los `File`/`Blob`.
 */
export function rollbackAppliedEdlFromBackup(
  currentProject: Project,
  backupProject: Project
): Project {
  const restored = cloneProjectSnapshot(backupProject);
  const currentAssetsById = new Map(
    (currentProject.mediaAssets ?? []).map((a) => [a.id, a])
  );

  // Asegurar que no se pierdan File/Blob reales presentes en la sesión actual
  const mergedMediaAssets = (restored.mediaAssets ?? []).map((asset) => {
    const live = currentAssetsById.get(asset.id);
    if (
      live?.fileBlob &&
      (!asset.fileBlob ||
        (typeof File !== 'undefined' &&
          !(asset.fileBlob instanceof File) &&
          live.fileBlob instanceof File))
    ) {
      const restoredBlob =
        typeof File !== 'undefined' && live.fileBlob instanceof File
          ? new File([live.fileBlob], live.fileBlob.name, {
              type: live.fileBlob.type,
              lastModified: live.fileBlob.lastModified,
            })
          : new Blob([live.fileBlob], { type: live.fileBlob.type });
      return { ...asset, fileBlob: restoredBlob };
    }
    return asset;
  });

  return {
    ...restored,
    updatedAt: Date.now(),
    mediaAssets: mergedMediaAssets,
    guidedProduction: {
      ...restored.guidedProduction,
      ...(currentProject.guidedProduction?.pendingEdl
        ? { pendingEdl: currentProject.guidedProduction.pendingEdl }
        : {}),
      ...(currentProject.guidedProduction?.approvedProposal
        ? { approvedProposal: currentProject.guidedProduction.approvedProposal }
        : {}),
      ...(currentProject.guidedProduction?.lastProposalSummary
        ? { lastProposalSummary: currentProject.guidedProduction.lastProposalSummary }
        : {}),
      lastAppliedEdl: undefined,
    },
  };
}

/**
 * Revierte la última integración EDL → Project desde IndexedDB (`versions` o `history`),
 * actualizando proyecto e historial persistente de forma segura.
 */
export async function rollbackAppliedEdlWithPersistence(
  currentProject: Project,
  options: { storage?: EdlIntegrationStorage } = {}
): Promise<RollbackAppliedEdlResult> {
  const storage = options.storage ?? DEFAULT_EDL_INTEGRATION_STORAGE;
  const backupVersionId = currentProject.guidedProduction?.lastAppliedEdl?.backupVersionId;

  const versions = await storage.getProjectVersions(currentProject.id);
  const matchedVersion = backupVersionId
    ? versions.find((v) => v.id === backupVersionId)
    : versions[0];

  const storedHistory = await storage.getHistoryFromStorage(currentProject.id);

  let backupCandidate: Project | null = matchedVersion?.project ?? null;
  let restoredFrom: 'version' | 'history' = 'version';

  if (!backupCandidate && storedHistory && storedHistory.past.length > 0) {
    const undone = undoHistoryState<Project>({
      past: storedHistory.past,
      present: currentProject,
      future: storedHistory.future,
    });
    backupCandidate = undone.present;
    restoredFrom = 'history';
  }

  if (!backupCandidate) {
    return {
      success: false,
      project: currentProject,
      errors: [
        'No se encontró una copia de seguridad ni un paso previo en el historial para deshacer la integración EDL.',
      ],
    };
  }

  const restoredProject = rollbackAppliedEdlFromBackup(currentProject, backupCandidate);

  if (storedHistory) {
    const nextHistory =
      restoredFrom === 'history'
        ? {
            ...undoHistoryState<Project>({
              past: storedHistory.past,
              present: currentProject,
              future: storedHistory.future,
            }),
            present: restoredProject,
          }
        : pushHistory(
            {
              past: storedHistory.past,
              present: currentProject,
              future: storedHistory.future,
            },
            restoredProject
          );
    await storage.saveHistoryToStorage(currentProject.id, nextHistory);
  }

  await storage.saveProjectToStorage(restoredProject);

  return {
    success: true,
    project: restoredProject,
    restoredFrom,
    errors: [],
  };
}
