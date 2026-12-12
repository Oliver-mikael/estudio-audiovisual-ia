// Experiencia principal de Producción Guiada (Fase B).
// Flujo sencillo en 3 pasos conectado a IndexedDB, MediaImporter, AutoDirector,
// VideoPlayer (audio P0 + Canvas 2D) y ExportProfilesModal sin duplicar motores.

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  GuidedAutoDirectorProfile,
  GuidedWorkflowStep,
  MediaAsset,
  Project,
} from '../types';
import {
  AUTO_DIRECTOR_PROFILE_PRESETS,
  AutoDirectorProposal,
} from '../engine/edl/autoDirector';
import {
  SUPPORTED_FPS,
  framesToMs,
  framesToSeconds,
  normalizeRationalFps,
  rationalFpsToDisplayNumber,
  resolveSequenceTimebase,
} from '../engine/edl/timebase';
import { inspectEdlPreviewLimitations } from '../engine/edl/edlPreview';
import type { EDLDocument } from '../types/edl';
import { STYLE_TEMPLATES, applyStyleTemplate } from '../data/styleTemplates';
import { getAllProjectsFromStorage } from '../services/storage/db';
import { resolveSceneMediaUrls } from '../engine/mediaResolver';
import { MediaImporter } from '../services/media/mediaImporter';
import { VideoPlayer } from '../components/VideoPlayer';
import {
  applyApprovedEdlWithPersistence,
  approveEdlProposal,
  buildInitialScenesFromIdea,
  createGuidedProject,
  discardEdlProposal,
  extractEdlOverview,
  formatRationalFpsLabel,
  generateGuidedAutoDirectorProposal,
  rollbackAppliedEdlWithPersistence,
  savePendingEdlProposal,
  setGuidedWorkflowStep,
  updateGuidedProductionState,
} from '../services/guided/guidedProduction';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  Film,
  FolderPlus,
  Image as ImageIcon,
  Music,
  RotateCcw,
  Sliders,
  Trash2,
  UploadCloud,
  Video,
  XCircle,
} from 'lucide-react';

interface GuidedProductionStudioProps {
  project: Project;
  onUpdateProject: (updated: Project) => void;
  onSelectProject: (selected: Project) => void;
  onEnterEditor: (targetTab?: 'production' | 'script' | 'media') => void;
  onRequestExportModal: () => void;
}

const STEPS: Array<{ id: GuidedWorkflowStep; label: string; shortLabel: string }> = [
  { id: 'brief', label: '01. Idea y proyecto', shortLabel: '01. Idea' },
  { id: 'media', label: '02. Vídeos, imágenes y audio', shortLabel: '02. Recursos' },
  { id: 'proposal', label: '03. Propuesta y vista previa', shortLabel: '03. Propuesta' },
];

const QUICK_DURATIONS = [15, 30, 45, 60];

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const GuidedProductionStudio: React.FC<GuidedProductionStudioProps> = ({
  project,
  onUpdateProject,
  onSelectProject,
  onEnterEditor,
  onRequestExportModal,
}) => {
  const activeStep: GuidedWorkflowStep = project.guidedProduction?.currentStep ?? 'brief';
  const directorProfile: GuidedAutoDirectorProfile =
    project.guidedProduction?.directorProfile ?? 'narrative';
  const targetDurationSeconds = project.guidedProduction?.targetDurationSeconds ?? 30;
  const ideaPrompt = project.guidedProduction?.ideaPrompt ?? project.description ?? '';

  const [savedProjects, setSavedProjects] = useState<Project[]>([]);
  const [showNewProjectForm, setShowNewProjectForm] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newIdea, setNewIdea] = useState('');
  const [newTemplateId, setNewTemplateId] = useState<string>('youtube-educativo');
  const [newDuration, setNewDuration] = useState<number>(30);
  const [newProfile, setNewProfile] = useState<GuidedAutoDirectorProfile>('narrative');
  const [newAspectRatio, setNewAspectRatio] = useState<Project['settings']['aspectRatio']>('16:9');
  const [newFps, setNewFps] = useState<number>(30);

  const [isImportingMedia, setIsImportingMedia] = useState(false);
  const [importFeedback, setImportFeedback] = useState<string | null>(null);
  const [importErrors, setImportErrors] = useState<string[]>([]);
  const [proposal, setProposal] = useState<AutoDirectorProposal | null>(null);
  const [derivedFromIdeaNotice, setDerivedFromIdeaNotice] = useState(false);
  const [showDirectorDecisions, setShowDirectorDecisions] = useState(false);
  const [approvalError, setApprovalError] = useState<string | null>(null);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [applySuccessNotice, setApplySuccessNotice] = useState<string | null>(null);
  const [isApplyingEdl, setIsApplyingEdl] = useState(false);
  const [edlSeekMs, setEdlSeekMs] = useState<number | undefined>(undefined);
  const [edlSeekSeq, setEdlSeekSeq] = useState(0);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    getAllProjectsFromStorage()
      .then((list) => {
        if (!cancelled) {
          setSavedProjects([...list].sort((a, b) => b.updatedAt - a.updatedAt));
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [project.id, project.updatedAt]);

  // Si cambia el proyecto activo, limpiar propuesta en memoria que pertenecía a otro proyecto
  useEffect(() => {
    setProposal((prev) => (prev && prev.proposedEdl.projectId === project.id ? prev : null));
    setShowDirectorDecisions(false);
    setApprovalError(null);
    setApplyError(null);
    setApplySuccessNotice(null);
    setEdlSeekMs(undefined);
  }, [project.id]);

  const approvedRecord = project.guidedProduction?.approvedProposal;
  const lastAppliedEdl = project.guidedProduction?.lastAppliedEdl;
  const isApprovedApplied = Boolean(
    approvedRecord &&
      lastAppliedEdl &&
      lastAppliedEdl.edlId === approvedRecord.edlId &&
      lastAppliedEdl.deterministicHash === approvedRecord.deterministicHash
  );
  const activeEdl: EDLDocument | null =
    approvedRecord?.edl ?? proposal?.proposedEdl ?? project.guidedProduction?.pendingEdl ?? null;

  const currentProjectDurationSec = useMemo(
    () => project.script.scenes.reduce((sum, s) => sum + (s.durationSeconds || 0), 0),
    [project.script.scenes]
  );

  const mediaCounts = useMemo(() => {
    const assets = project.mediaAssets ?? [];
    return {
      video: assets.filter((a) => a.type === 'video').length,
      image: assets.filter((a) => a.type === 'image').length,
      audio: assets.filter((a) => a.type === 'audio').length,
    };
  }, [project.mediaAssets]);

  const edlOverview = useMemo(() => {
    if (!activeEdl) return [];
    return extractEdlOverview(activeEdl, project.mediaAssets ?? []);
  }, [activeEdl, project.mediaAssets]);

  const edlPrimaryClips = useMemo(
    () => edlOverview.filter((item) => item.trackRole === 'primary' || item.trackId === 'track-v1'),
    [edlOverview]
  );

  const edlOverlayClips = useMemo(
    () => edlOverview.filter((item) => item.trackRole !== 'primary' && item.trackId !== 'track-v1'),
    [edlOverview]
  );

  const edlMissingResources = useMemo(() => {
    if (!activeEdl) return [];
    const assetsById = new Map((project.mediaAssets ?? []).map((a) => [a.id, a]));
    const missing: Array<{ id: string; name: string }> = [];
    for (const ref of Object.values(activeEdl.mediaRegistry)) {
      const asset = assetsById.get(ref.assetId);
      if (!asset || asset.isMissing) {
        missing.push({ id: ref.id, name: ref.name || ref.assetId });
      }
    }
    return missing;
  }, [activeEdl, project.mediaAssets]);

  const edlLimitations = useMemo(() => {
    if (!activeEdl) return [];
    return inspectEdlPreviewLimitations(activeEdl);
  }, [activeEdl]);

  const goToStep = (step: GuidedWorkflowStep) => {
    onUpdateProject(setGuidedWorkflowStep(project, step));
  };

  const handleCreateNewProject = (e: React.FormEvent) => {
    e.preventDefault();
    const created = createGuidedProject({
      title: newTitle.trim() || 'Nuevo vídeo',
      ideaPrompt: newIdea,
      targetDurationSeconds: newDuration,
      directorProfile: newProfile,
      styleTemplateId: newTemplateId,
      fps: newFps,
      aspectRatio: newAspectRatio,
    });
    setProposal(null);
    setShowNewProjectForm(false);
    setNewTitle('');
    setNewIdea('');
    onUpdateProject(created);
  };

  const handleSwitchProject = async (selectedId: string) => {
    const found = savedProjects.find((p) => p.id === selectedId);
    if (!found || found.id === project.id) return;
    const resolved = await resolveSceneMediaUrls(found);
    onSelectProject(setGuidedWorkflowStep(resolved, resolved.guidedProduction?.currentStep ?? 'brief'));
  };

  const handleChangeFps = (fpsValue: number) => {
    const rational = normalizeRationalFps(fpsValue);
    onUpdateProject({
      ...project,
      settings: {
        ...project.settings,
        fps: rationalFpsToDisplayNumber(rational),
        fpsRational: rational,
      },
    });
  };

  const handleChangeStyleTemplate = (templateId: string) => {
    const withTemplate = applyStyleTemplate(project, templateId);
    onUpdateProject(
      updateGuidedProductionState(withTemplate, {
        styleTemplateId: templateId,
      })
    );
  };

  const handleCreateBaseScenesFromIdea = () => {
    const scenes = buildInitialScenesFromIdea(
      ideaPrompt,
      targetDurationSeconds,
      project.settings.defaultTransition ?? 'Fade',
      Date.now()
    );
    if (scenes.length === 0) return;
    onUpdateProject({
      ...project,
      script: {
        ...project.script,
        summary: ideaPrompt.trim(),
        scenes,
      },
    });
  };

  const handleImportFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setIsImportingMedia(true);
    setImportFeedback(null);
    setImportErrors([]);
    try {
      const result = await MediaImporter.importMultipleFiles(
        files,
        project.mediaAssets ?? []
      );
      if (result.imported.length > 0) {
        onUpdateProject({
          ...project,
          mediaAssets: [...(project.mediaAssets ?? []), ...result.imported],
        });
      }
      const parts: string[] = [];
      if (result.imported.length > 0) {
        parts.push(`${result.imported.length} recurso(s) añadidos`);
      }
      if (result.duplicatesCount > 0) {
        parts.push(`${result.duplicatesCount} duplicado(s) omitidos`);
      }
      setImportFeedback(parts.join(' · ') || 'No se añadieron recursos nuevos.');
      setImportErrors(result.errors);
    } finally {
      setIsImportingMedia(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleSetAudioRole = (asset: MediaAsset, role: 'music' | 'narration' | 'none') => {
    if (asset.type !== 'audio') return;
    if (role === 'music') {
      onUpdateProject({
        ...project,
        musicAssetId: project.musicAssetId === asset.id ? undefined : asset.id,
        narrationAssetId: project.narrationAssetId === asset.id ? undefined : project.narrationAssetId,
      });
    } else if (role === 'narration') {
      onUpdateProject({
        ...project,
        narrationAssetId: project.narrationAssetId === asset.id ? undefined : asset.id,
        musicAssetId: project.musicAssetId === asset.id ? undefined : project.musicAssetId,
      });
    } else {
      onUpdateProject({
        ...project,
        musicAssetId: project.musicAssetId === asset.id ? undefined : project.musicAssetId,
        narrationAssetId: project.narrationAssetId === asset.id ? undefined : project.narrationAssetId,
      });
    }
  };

  const handleRemoveAsset = (assetId: string) => {
    onUpdateProject({
      ...project,
      mediaAssets: project.mediaAssets.filter((a) => a.id !== assetId),
      musicAssetId: project.musicAssetId === assetId ? undefined : project.musicAssetId,
      narrationAssetId: project.narrationAssetId === assetId ? undefined : project.narrationAssetId,
    });
  };

  const handleGenerateProposal = () => {
    const result = generateGuidedAutoDirectorProposal(project, {
      profile: directorProfile,
      targetDurationSeconds,
    });
    setProposal(result.proposal);
    setDerivedFromIdeaNotice(result.derivedScenesFromIdea);
    setApprovalError(null);
    setApplyError(null);
    setApplySuccessNotice(null);
    setEdlSeekMs(0);
    setEdlSeekSeq((seq) => seq + 1);

    const updatedProject = savePendingEdlProposal(project, result, {
      ideaPrompt,
      targetDurationSeconds,
      directorProfile,
    });
    onUpdateProject(updatedProject);
  };

  const handleApproveProposal = () => {
    if (!activeEdl) return;
    const outcome = approveEdlProposal(project, activeEdl, {
      profile: directorProfile,
      targetDurationSeconds,
    });
    if (!outcome.valid) {
      setApprovalError(outcome.errors.join(' '));
      return;
    }
    setApprovalError(null);
    setApplyError(null);
    setApplySuccessNotice(null);
    onUpdateProject(outcome.project);
  };

  const handleApplyApprovedEdl = async () => {
    if (!approvedRecord) return;
    setIsApplyingEdl(true);
    setApplyError(null);
    setApplySuccessNotice(null);
    try {
      const result = await applyApprovedEdlWithPersistence(project);
      if (!result.success) {
        setApplyError(result.errors.join(' '));
        return;
      }
      setApplySuccessNotice(
        'Propuesta aplicada al proyecto editable con copia de seguridad previa.'
      );
      onUpdateProject(result.project);
    } finally {
      setIsApplyingEdl(false);
    }
  };

  const handleRollbackAppliedEdl = async () => {
    setIsApplyingEdl(true);
    setApplyError(null);
    setApplySuccessNotice(null);
    try {
      const result = await rollbackAppliedEdlWithPersistence(project);
      if (!result.success) {
        setApplyError(result.errors.join(' '));
        return;
      }
      setApplySuccessNotice('Se restauró el proyecto editable previo a la integración EDL.');
      onUpdateProject(result.project);
    } finally {
      setIsApplyingEdl(false);
    }
  };

  const handleDiscardProposal = () => {
    setProposal(null);
    setDerivedFromIdeaNotice(false);
    setShowDirectorDecisions(false);
    setApprovalError(null);
    setApplyError(null);
    setApplySuccessNotice(null);
    setEdlSeekMs(undefined);
    onUpdateProject(discardEdlProposal(project));
  };

  const handleSeekEdlClip = (startFrame: number) => {
    if (!activeEdl) return;
    const tb = resolveSequenceTimebase(activeEdl.sequence);
    setEdlSeekMs(framesToMs(startFrame, tb));
    setEdlSeekSeq((seq) => seq + 1);
  };

  const savedSummary = project.guidedProduction?.lastProposalSummary;

  return (
    <div className="max-w-6xl mx-auto space-y-6 pb-8" data-testid="guided-production-studio">
      {/* Cabecera de flujo simple y selector rápido de proyecto */}
      <section className="bg-slate-900 border border-slate-800 rounded-xl p-4 sm:p-6 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="space-y-1">
            <h2 className="text-xl sm:text-2xl font-semibold text-slate-100 tracking-tight text-balance">
              Producción guiada
            </h2>
            <p className="text-sm text-slate-400">
              Define tu idea, reúne tus vídeos, imágenes y audio, y genera una propuesta de montaje antes de pasar al editor.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {savedProjects.length > 0 && (
              <select
                aria-label="Cambiar de proyecto"
                value={project.id}
                onChange={(e) => void handleSwitchProject(e.target.value)}
                className="min-h-[44px] bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-sm text-slate-200 focus:outline-none focus:border-indigo-500 max-w-[240px]"
              >
                {!savedProjects.some((p) => p.id === project.id) && (
                  <option value={project.id}>{project.title}</option>
                )}
                {savedProjects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.title}
                  </option>
                ))}
              </select>
            )}

            <button
              type="button"
              data-testid="guided-new-project-btn"
              onClick={() => setShowNewProjectForm((prev) => !prev)}
              className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 transition-colors whitespace-nowrap shrink-0"
            >
              <FolderPlus className="w-4 h-4 text-indigo-400" />
              <span>Nuevo proyecto</span>
            </button>

            <button
              type="button"
              data-testid="guided-enter-editor-btn"
              onClick={() => onEnterEditor('production')}
              className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium bg-indigo-600 hover:bg-indigo-500 text-white transition-colors whitespace-nowrap shrink-0"
            >
              <Sliders className="w-4 h-4" />
              <span>Editar vídeo</span>
            </button>
          </div>
        </div>

        {/* Estado resumido del proyecto sin píldoras */}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-400 pt-2 border-t border-slate-800/80 tabular-nums font-mono">
          <span className="text-slate-200 font-sans font-medium">{project.title}</span>
          <span aria-hidden="true">·</span>
          <span>{project.script.scenes.length} escenas ({currentProjectDurationSec}s)</span>
          <span aria-hidden="true">·</span>
          <span>{project.mediaAssets.length} recursos</span>
          <span aria-hidden="true">·</span>
          <span>
            {project.settings.resolution.width}×{project.settings.resolution.height} ·{' '}
            {formatRationalFpsLabel(project.settings.fps, project.settings.fpsRational)}
          </span>
        </div>

        {/* Paso a paso interactivo */}
        <nav aria-label="Pasos de producción guiada" className="grid grid-cols-3 gap-2 pt-1">
          {STEPS.map((step) => {
            const isActive = activeStep === step.id;
            return (
              <button
                key={step.id}
                type="button"
                data-testid={`guided-step-${step.id}`}
                onClick={() => goToStep(step.id)}
                className={`min-h-[44px] px-3 py-2.5 rounded-lg text-left text-xs sm:text-sm font-medium transition-colors border ${
                  isActive
                    ? 'bg-indigo-600 text-white border-indigo-500'
                    : 'bg-slate-950 text-slate-300 border-slate-800 hover:border-slate-700 hover:text-slate-100'
                }`}
              >
                <span className="hidden sm:inline whitespace-nowrap">{step.label}</span>
                <span className="sm:hidden whitespace-nowrap">{step.shortLabel}</span>
              </button>
            );
          })}
        </nav>
      </section>

      {/* Formulario para crear un proyecto limpio desde cero */}
      {showNewProjectForm && (
        <form
          onSubmit={handleCreateNewProject}
          data-testid="guided-new-project-form"
          className="bg-slate-900 border border-indigo-500/50 rounded-xl p-5 space-y-4"
        >
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-base font-semibold text-slate-100">Crear nuevo proyecto limpio</h3>
            <button
              type="button"
              onClick={() => setShowNewProjectForm(false)}
              className="min-h-[44px] px-3 text-sm text-slate-400 hover:text-slate-200"
            >
              Cancelar
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <label htmlFor="new-guided-title" className="etiqueta">
                Título del proyecto
              </label>
              <input
                id="new-guided-title"
                type="text"
                required
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                placeholder="Ej. Cómo funciona la energía solar"
                className="campo"
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <label htmlFor="new-guided-duration" className="etiqueta">
                  Duración objetivo (s)
                </label>
                <input
                  id="new-guided-duration"
                  type="number"
                  min={6}
                  max={600}
                  value={newDuration}
                  onChange={(e) => setNewDuration(Math.max(6, Number(e.target.value) || 30))}
                  className="campo tabular-nums"
                />
              </div>

              <div className="space-y-1.5">
                <label htmlFor="new-guided-fps" className="etiqueta">
                  FPS
                </label>
                <select
                  id="new-guided-fps"
                  value={newFps}
                  onChange={(e) => setNewFps(Number(e.target.value))}
                  className="campo tabular-nums"
                >
                  {SUPPORTED_FPS.map((rate) => (
                    <option key={rate} value={rate}>
                      {rate} fps
                    </option>
                  ))}
                </select>
              </div>
            </div>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="new-guided-idea" className="etiqueta">
              Idea o descripción del vídeo
            </label>
            <textarea
              id="new-guided-idea"
              rows={3}
              value={newIdea}
              onChange={(e) => setNewIdea(e.target.value)}
              placeholder="Describe de qué trata el vídeo, qué quieres mostrar y qué mensaje debe recordar el espectador..."
              className="campo"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="space-y-1.5">
              <label htmlFor="new-guided-profile" className="etiqueta">
                Estilo de montaje
              </label>
              <select
                id="new-guided-profile"
                value={newProfile}
                onChange={(e) => setNewProfile(e.target.value as GuidedAutoDirectorProfile)}
                className="campo"
              >
                {Object.values(AUTO_DIRECTOR_PROFILE_PRESETS).map((preset) => (
                  <option key={preset.profile} value={preset.profile}>
                    {preset.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="new-guided-template" className="etiqueta">
                Plantilla visual
              </label>
              <select
                id="new-guided-template"
                value={newTemplateId}
                onChange={(e) => setNewTemplateId(e.target.value)}
                className="campo"
              >
                {STYLE_TEMPLATES.map((tpl) => (
                  <option key={tpl.id} value={tpl.id}>
                    {tpl.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="new-guided-aspect" className="etiqueta">
                Formato
              </label>
              <select
                id="new-guided-aspect"
                value={newAspectRatio}
                onChange={(e) =>
                  setNewAspectRatio(e.target.value as Project['settings']['aspectRatio'])
                }
                className="campo"
              >
                <option value="16:9">16:9 Horizontal</option>
                <option value="9:16">9:16 Vertical (Móvil / Reels)</option>
                <option value="1:1">1:1 Cuadrado</option>
                <option value="4:5">4:5 Retrato</option>
              </select>
            </div>
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <button type="submit" className="btn-primary min-h-[44px] px-5">
              Crear proyecto e ir a recursos
            </button>
          </div>
        </form>
      )}

      {/* PASO 1: IDEA Y PROYECTO */}
      {activeStep === 'brief' && (
        <section className="grid grid-cols-1 lg:grid-cols-12 gap-6" data-testid="guided-panel-brief">
          <div className="lg:col-span-7 bg-slate-900 border border-slate-800 rounded-xl p-5 space-y-5">
            <div className="space-y-1.5">
              <label htmlFor="guided-project-title" className="etiqueta">
                Título del vídeo
              </label>
              <input
                id="guided-project-title"
                type="text"
                value={project.title}
                onChange={(e) =>
                  onUpdateProject({
                    ...project,
                    title: e.target.value,
                  })
                }
                className="campo"
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="guided-idea-prompt" className="etiqueta">
                Idea o descripción del vídeo
              </label>
              <textarea
                id="guided-idea-prompt"
                data-testid="guided-idea-input"
                rows={5}
                value={ideaPrompt}
                onChange={(e) => {
                  const value = e.target.value;
                  onUpdateProject(
                    updateGuidedProductionState(
                      {
                        ...project,
                        description: value,
                        script: { ...project.script, summary: value },
                      },
                      { ideaPrompt: value }
                    )
                  );
                }}
                placeholder="Escribe tu idea en frases claras. Cada frase ayuda a estructurar las escenas y asignar tus vídeos o imágenes..."
                className="campo"
              />
              <p className="text-xs text-slate-400">
                Se guarda automáticamente en este proyecto. Si el proyecto aún no tiene escenas, puedes crear una base desde aquí o afinar el guion en el editor.
              </p>
            </div>

            {project.script.scenes.length === 0 && ideaPrompt.trim().length > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-800">
                <p className="text-xs text-slate-300">
                  Este proyecto aún no tiene escenas escritas en el guion.
                </p>
                <button
                  type="button"
                  data-testid="guided-derive-scenes-btn"
                  onClick={handleCreateBaseScenesFromIdea}
                  className="btn-secondary min-h-[44px] text-xs"
                >
                  Crear escenas base desde la idea
                </button>
              </div>
            )}
          </div>

          <div className="lg:col-span-5 bg-slate-900 border border-slate-800 rounded-xl p-5 space-y-5">
            <div className="space-y-2">
              <label className="etiqueta">Duración objetivo</label>
              <div className="grid grid-cols-4 gap-2">
                {QUICK_DURATIONS.map((sec) => (
                  <button
                    key={sec}
                    type="button"
                    onClick={() =>
                      onUpdateProject(
                        updateGuidedProductionState(project, { targetDurationSeconds: sec })
                      )
                    }
                    className={`min-h-[44px] rounded-lg text-sm font-mono tabular-nums border transition-colors ${
                      targetDurationSeconds === sec
                        ? 'bg-indigo-600 text-white border-indigo-500'
                        : 'bg-slate-950 text-slate-300 border-slate-800 hover:border-slate-700'
                    }`}
                  >
                    {sec}s
                  </button>
                ))}
              </div>
              <div className="flex items-center gap-3 pt-1">
                <label htmlFor="guided-custom-duration" className="text-xs text-slate-400 shrink-0">
                  Personalizada (s):
                </label>
                <input
                  id="guided-custom-duration"
                  type="number"
                  min={5}
                  max={600}
                  value={targetDurationSeconds}
                  onChange={(e) =>
                    onUpdateProject(
                      updateGuidedProductionState(project, {
                        targetDurationSeconds: Math.max(5, Number(e.target.value) || 30),
                      })
                    )
                  }
                  className="campo tabular-nums max-w-[120px]"
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="guided-director-profile" className="etiqueta">
                Criterio de dirección (AutoDirector)
              </label>
              <select
                id="guided-director-profile"
                value={directorProfile}
                onChange={(e) =>
                  onUpdateProject(
                    updateGuidedProductionState(project, {
                      directorProfile: e.target.value as GuidedAutoDirectorProfile,
                    })
                  )
                }
                className="campo"
              >
                {Object.values(AUTO_DIRECTOR_PROFILE_PRESETS).map((preset) => (
                  <option key={preset.profile} value={preset.profile}>
                    {preset.label} — {preset.description}
                  </option>
                ))}
              </select>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <label htmlFor="guided-style-template" className="etiqueta">
                  Estilo visual
                </label>
                <select
                  id="guided-style-template"
                  value={project.guidedProduction?.styleTemplateId ?? ''}
                  onChange={(e) => handleChangeStyleTemplate(e.target.value)}
                  className="campo"
                >
                  <option value="">Personalizado</option>
                  {STYLE_TEMPLATES.map((tpl) => (
                    <option key={tpl.id} value={tpl.id}>
                      {tpl.name}
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-1.5">
                <label htmlFor="guided-fps-select" className="etiqueta">
                  Frecuencia (FPS)
                </label>
                <select
                  id="guided-fps-select"
                  value={project.settings.fps}
                  onChange={(e) => handleChangeFps(Number(e.target.value))}
                  className="campo tabular-nums"
                >
                  {SUPPORTED_FPS.map((rate) => (
                    <option key={rate} value={rate}>
                      {rate} fps
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="flex items-center justify-between gap-3 pt-3 border-t border-slate-800">
              <button
                type="button"
                onClick={() => onEnterEditor('script')}
                className="btn-secondary min-h-[44px] text-xs"
              >
                Ajustar guion en Editor
              </button>
              <button
                type="button"
                onClick={() => goToStep('media')}
                className="btn-primary min-h-[44px]"
              >
                <span>Siguiente: Recursos</span>
                <ArrowRight className="w-4 h-4" />
              </button>
            </div>
          </div>
        </section>
      )}

      {/* PASO 2: RECURSOS (VÍDEOS, IMÁGENES Y AUDIO) */}
      {activeStep === 'media' && (
        <section className="space-y-5" data-testid="guided-panel-media">
          <div className="bg-slate-900 border border-slate-800 rounded-xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="space-y-1">
              <h3 className="text-base font-semibold text-slate-100">
                Añade tus vídeos, imágenes y pistas de audio
              </h3>
              <p className="text-sm text-slate-400 tabular-nums">
                {mediaCounts.video} vídeos · {mediaCounts.image} imágenes · {mediaCounts.audio} audios en este proyecto.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept="image/*,video/*,audio/*"
                onChange={(e) => void handleImportFiles(e.target.files)}
                className="hidden"
                data-testid="guided-media-file-input"
              />
              <button
                type="button"
                disabled={isImportingMedia}
                onClick={() => fileInputRef.current?.click()}
                className="btn-primary min-h-[44px] px-4"
              >
                <UploadCloud className="w-4 h-4" />
                <span>{isImportingMedia ? 'Importando...' : 'Añadir archivos'}</span>
              </button>

              <button
                type="button"
                onClick={() => onEnterEditor('media')}
                className="btn-secondary min-h-[44px] text-xs"
              >
                Abrir Biblioteca avanzada
              </button>
            </div>
          </div>

          {importFeedback && (
            <div className="bg-slate-900 border border-slate-800 rounded-lg px-4 py-3 text-sm text-emerald-300 flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span>{importFeedback}</span>
            </div>
          )}

          {importErrors.length > 0 && (
            <div className="bg-rose-950/50 border border-rose-800 rounded-lg px-4 py-3 text-sm text-rose-200 space-y-1">
              {importErrors.map((err, idx) => (
                <p key={idx}>{err}</p>
              ))}
            </div>
          )}

          {project.mediaAssets.length === 0 ? (
            <div className="bg-slate-900/60 border border-dashed border-slate-700 rounded-xl p-8 text-center space-y-3">
              <p className="text-sm text-slate-300">
                Todavía no hay vídeos, imágenes ni audios en este proyecto.
              </p>
              <p className="text-xs text-slate-400">
                Sube archivos MP4/WebM, PNG/JPG o MP3/WAV desde tu dispositivo; se guardan localmente en IndexedDB.
              </p>
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="btn-secondary min-h-[44px]"
              >
                Seleccionar archivos del dispositivo
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
              {project.mediaAssets.map((asset) => {
                const isMusic = project.musicAssetId === asset.id;
                const isNarration = project.narrationAssetId === asset.id;
                return (
                  <div
                    key={asset.id}
                    className="bg-slate-900 border border-slate-800 rounded-xl p-4 flex flex-col justify-between gap-3"
                  >
                    <div className="flex items-start gap-3">
                      <div className="w-14 h-14 rounded-lg bg-slate-950 border border-slate-800 flex items-center justify-center overflow-hidden shrink-0">
                        {asset.type === 'image' && asset.url ? (
                          <img
                            src={asset.url}
                            alt={asset.name}
                            referrerPolicy="no-referrer"
                            className="w-full h-full object-cover"
                          />
                        ) : asset.type === 'video' ? (
                          asset.thumbnailUrl ? (
                            <img
                              src={asset.thumbnailUrl}
                              alt={asset.name}
                              referrerPolicy="no-referrer"
                              className="w-full h-full object-cover"
                            />
                          ) : (
                            <Video className="w-5 h-5 text-indigo-400" />
                          )
                        ) : asset.type === 'audio' ? (
                          <Music className="w-5 h-5 text-emerald-400" />
                        ) : (
                          <ImageIcon className="w-5 h-5 text-slate-400" />
                        )}
                      </div>

                      <div className="min-w-0 flex-1 space-y-1">
                        <p className="text-sm font-medium text-slate-100 truncate" title={asset.name}>
                          {asset.name}
                        </p>
                        <p className="text-xs text-slate-400 font-mono tabular-nums">
                          {asset.type.toUpperCase()} · {formatBytes(asset.sizeBytes)}
                          {asset.width && asset.height ? ` · ${asset.width}×${asset.height}` : ''}
                          {asset.durationSeconds !== undefined
                            ? ` · ${asset.durationSeconds.toFixed(1)}s`
                            : ''}
                        </p>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-800/80">
                      {asset.type === 'audio' ? (
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() =>
                              handleSetAudioRole(asset, isMusic ? 'none' : 'music')
                            }
                            className={`min-h-[40px] px-2.5 py-1.5 rounded-lg text-xs font-medium border transition-colors ${
                              isMusic
                                ? 'bg-indigo-600 text-white border-indigo-500'
                                : 'bg-slate-950 text-slate-300 border-slate-800 hover:border-slate-700'
                            }`}
                          >
                            {isMusic ? 'Música activa' : 'Usar música'}
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              handleSetAudioRole(asset, isNarration ? 'none' : 'narration')
                            }
                            className={`min-h-[40px] px-2.5 py-1.5 rounded-lg text-xs font-medium border transition-colors ${
                              isNarration
                                ? 'bg-emerald-600 text-white border-emerald-500'
                                : 'bg-slate-950 text-slate-300 border-slate-800 hover:border-slate-700'
                            }`}
                          >
                            {isNarration ? 'Locución activa' : 'Usar locución'}
                          </button>
                        </div>
                      ) : (
                        <span className="text-xs text-slate-400">
                          Disponible para AutoDirector
                        </span>
                      )}

                      <button
                        type="button"
                        aria-label={`Quitar ${asset.name}`}
                        onClick={() => handleRemoveAsset(asset.id)}
                        className="min-h-[40px] min-w-[40px] inline-flex items-center justify-center rounded-lg text-slate-400 hover:text-rose-400 hover:bg-slate-800 transition-colors"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          <div className="flex items-center justify-between gap-3 pt-2">
            <button
              type="button"
              onClick={() => goToStep('brief')}
              className="btn-secondary min-h-[44px]"
            >
              <ArrowLeft className="w-4 h-4" />
              <span>Anterior</span>
            </button>
            <button
              type="button"
              onClick={() => goToStep('proposal')}
              className="btn-primary min-h-[44px]"
            >
              <span>Siguiente: Propuesta</span>
              <ArrowRight className="w-4 h-4" />
            </button>
          </div>
        </section>
      )}

      {/* PASO 3: PREVIEW REAL DE PROPUESTA EDL & APROBACIÓN HUMANA */}
      {activeStep === 'proposal' && (
        <section className="space-y-5" data-testid="guided-panel-proposal">
          {/* Confirmación humana registrada + Integración segura EDL → Project (Fase D) */}
          {approvedRecord && (
            <div
              data-testid="guided-approved-confirmation"
              className="bg-emerald-950/35 border border-emerald-700/60 rounded-xl p-4 sm:p-5 space-y-3"
            >
              <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                <div className="space-y-1.5">
                  <div className="flex items-center gap-2 text-emerald-300 font-semibold text-sm sm:text-base">
                    <CheckCircle2 className="w-5 h-5 shrink-0" />
                    <span>
                      {isApprovedApplied
                        ? 'Propuesta aplicada al proyecto editable'
                        : 'Propuesta aprobada y registrada'}
                    </span>
                  </div>
                  <p className="text-xs sm:text-sm text-slate-200">
                    EDL <span className="font-mono">{approvedRecord.edlId}</span> · Huella{' '}
                    <span className="font-mono">{approvedRecord.deterministicHash.slice(0, 12)}</span> ·{' '}
                    <span className="font-mono tabular-nums">
                      {framesToSeconds(
                        approvedRecord.durationFrames,
                        resolveSequenceTimebase(approvedRecord.edl.sequence)
                      ).toFixed(2)}
                      s ({approvedRecord.durationFrames}f) ·{' '}
                      {formatRationalFpsLabel(approvedRecord.fps, approvedRecord.fpsRational)}
                    </span>
                  </p>
                  <p className="text-xs text-emerald-200/80">
                    {isApprovedApplied
                      ? 'El montaje aprobado ya forma parte de tu Project editable (con copia de seguridad e historial Undo/Redo).'
                      : 'Tu proyecto editable original sigue intacto hasta que apliques esta propuesta aprobada.'}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  {!isApprovedApplied ? (
                    <button
                      type="button"
                      data-testid="guided-apply-edl-btn"
                      disabled={isApplyingEdl}
                      onClick={() => void handleApplyApprovedEdl()}
                      className="btn-primary min-h-[44px] text-xs disabled:opacity-50"
                    >
                      <CheckCircle2 className="w-4 h-4" />
                      <span>
                        {isApplyingEdl ? 'Aplicando...' : 'Aplicar al proyecto editable'}
                      </span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      data-testid="guided-rollback-edl-btn"
                      disabled={isApplyingEdl}
                      onClick={() => void handleRollbackAppliedEdl()}
                      className="btn-secondary min-h-[44px] text-xs disabled:opacity-50"
                    >
                      <RotateCcw className="w-4 h-4" />
                      <span>{isApplyingEdl ? 'Revirtiendo...' : 'Deshacer integración'}</span>
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => goToStep('media')}
                    className="btn-secondary min-h-[44px] text-xs"
                  >
                    <ArrowLeft className="w-4 h-4" />
                    <span>Volver a la producción</span>
                  </button>
                  <button
                    type="button"
                    data-testid="guided-edit-later-btn"
                    onClick={() => onEnterEditor('production')}
                    className="btn-secondary min-h-[44px] text-xs"
                  >
                    <Sliders className="w-4 h-4 text-indigo-400" />
                    <span>Editar después</span>
                  </button>
                </div>
              </div>

              {applyError && (
                <div
                  data-testid="guided-apply-error"
                  className="bg-rose-950/60 border border-rose-800 rounded-lg px-3 py-2 text-xs text-rose-200"
                >
                  {applyError}
                </div>
              )}

              {applySuccessNotice && !applyError && (
                <div
                  data-testid="guided-apply-success"
                  className="bg-slate-900/80 border border-emerald-700/50 rounded-lg px-3 py-2 text-xs text-emerald-200"
                >
                  {applySuccessNotice}
                </div>
              )}
            </div>
          )}

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            {/* Columna principal (izquierda/arriba): Preview real de la propuesta EDL y secuencia visual */}
            <div className="lg:col-span-7 space-y-5">
              <div className="bg-slate-900 border border-slate-800 rounded-xl p-5 space-y-4">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div>
                    <h3 className="text-base font-semibold text-slate-100">
                      {activeEdl ? 'Vista previa del montaje propuesto (EDL)' : 'Vista previa'}
                    </h3>
                    {activeEdl ? (
                      <p className="text-xs text-slate-400 font-mono tabular-nums">
                        {framesToSeconds(
                          activeEdl.sequence.durationFrames,
                          resolveSequenceTimebase(activeEdl.sequence)
                        ).toFixed(2)}
                        s ({activeEdl.sequence.durationFrames} frames) ·{' '}
                        {formatRationalFpsLabel(
                          activeEdl.sequence.fps,
                          activeEdl.sequence.fpsRational
                        )}
                      </p>
                    ) : (
                      <p className="text-xs text-slate-400 font-mono tabular-nums">
                        {project.script.scenes.length} escenas · {currentProjectDurationSec}s
                      </p>
                    )}
                  </div>

                  <button
                    type="button"
                    data-testid="guided-generate-proposal-btn"
                    onClick={handleGenerateProposal}
                    className="btn-primary min-h-[44px] px-4 shrink-0"
                  >
                    <Film className="w-4 h-4" />
                    <span>{activeEdl ? 'Generar nueva propuesta' : 'Generar propuesta'}</span>
                  </button>
                </div>

                {activeEdl ? (
                  <div className="space-y-4" data-testid="guided-edl-preview">
                    <VideoPlayer
                      project={project}
                      edlProposal={activeEdl}
                      externalSeekMs={edlSeekMs}
                      externalSeekSeq={edlSeekSeq}
                    />

                    {/* Línea temporal / secuencia visual sencilla */}
                    <div
                      className="bg-slate-950 border border-slate-800 rounded-lg p-3 space-y-2.5"
                      data-testid="guided-edl-timeline"
                    >
                      <div className="flex items-center justify-between text-xs text-slate-400">
                        <span className="font-medium text-slate-300">
                          Secuencia propuesta (pulsa un plano para saltar)
                        </span>
                        <span className="font-mono tabular-nums">
                          {edlPrimaryClips.length} planos V1
                          {edlOverlayClips.length > 0 ? ` · ${edlOverlayClips.length} B-roll V2` : ''}
                        </span>
                      </div>

                      <div className="flex w-full gap-1 overflow-x-auto pb-1">
                        {edlPrimaryClips.map((clip, index) => {
                          const totalFrames = Math.max(1, activeEdl.sequence.durationFrames);
                          const widthPct = Math.max(8, (clip.durationFrames / totalFrames) * 100);
                          const tb = resolveSequenceTimebase(activeEdl.sequence);
                          const clipSec = framesToSeconds(clip.durationFrames, tb).toFixed(1);
                          return (
                            <button
                              key={clip.clipId}
                              type="button"
                              onClick={() => handleSeekEdlClip(clip.startFrame)}
                              style={{ width: `${widthPct}%` }}
                              className={`min-h-[44px] min-w-[78px] px-2.5 py-1.5 rounded-md border text-left transition-colors shrink-0 ${
                                !clip.mediaAvailable
                                  ? 'bg-rose-950/50 border-rose-700/70 text-rose-200 hover:border-rose-500'
                                  : clip.kind === 'generated-bg'
                                    ? 'bg-slate-900 border-slate-700 text-slate-200 hover:border-indigo-500'
                                    : 'bg-indigo-950/40 border-indigo-700/60 text-slate-100 hover:border-indigo-400'
                              }`}
                              title={`${clip.name} (${clipSec}s)`}
                            >
                              <p className="text-[11px] font-medium truncate">
                                {index + 1}. {clip.name}
                              </p>
                              <p className="text-[10px] font-mono tabular-nums text-slate-400 truncate">
                                {clipSec}s ·{' '}
                                {!clip.mediaAvailable
                                  ? 'No disponible'
                                  : clip.mediaName ?? 'Fondo base'}
                              </p>
                            </button>
                          );
                        })}
                      </div>

                      {edlOverlayClips.length > 0 && (
                        <div className="pt-1 border-t border-slate-800/80 space-y-1">
                          <p className="text-[11px] text-slate-400">Capa B-roll (V2)</p>
                          <div className="flex flex-wrap gap-1.5">
                            {edlOverlayClips.map((clip) => {
                              const tb = resolveSequenceTimebase(activeEdl.sequence);
                              const startSec = framesToSeconds(clip.startFrame, tb).toFixed(1);
                              return (
                                <button
                                  key={clip.clipId}
                                  type="button"
                                  onClick={() => handleSeekEdlClip(clip.startFrame)}
                                  className={`min-h-[36px] px-2.5 py-1 rounded border text-xs transition-colors ${
                                    clip.mediaAvailable
                                      ? 'bg-slate-900 border-slate-700 text-slate-200 hover:border-indigo-500'
                                      : 'bg-rose-950/50 border-rose-700/70 text-rose-200'
                                  }`}
                                >
                                  <span className="font-mono tabular-nums text-slate-400 mr-1.5">
                                    @{startSec}s
                                  </span>
                                  <span>{clip.mediaName ?? clip.name}</span>
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                ) : project.script.scenes.length > 0 ? (
                  <div className="space-y-3">
                    <VideoPlayer project={project} />
                    <p className="text-xs text-slate-400">
                      Estás viendo tu proyecto actual. Pulsa «Generar propuesta» para que AutoDirector cree un montaje EDL previsualizable sin sobrescribir tus cambios.
                    </p>
                  </div>
                ) : (
                  <div className="bg-slate-950 border border-dashed border-slate-800 rounded-xl p-8 text-center space-y-3">
                    <p className="text-sm text-slate-300">
                      Pulsa «Generar propuesta» para crear y previsualizar el montaje de tu vídeo sin alterar el proyecto original.
                    </p>
                  </div>
                )}
              </div>
            </div>

            {/* Columna derecha: resumen sencillo, recursos, advertencias, decisiones bajo demanda y acciones */}
            <div className="lg:col-span-5 space-y-5">
              <div className="bg-slate-900 border border-slate-800 rounded-xl p-5 space-y-4">
                <div>
                  <h3 className="text-base font-semibold text-slate-100">
                    Resumen de la propuesta
                  </h3>
                  <p className="text-xs text-slate-400">
                    Perfil {AUTO_DIRECTOR_PROFILE_PRESETS[directorProfile].label} · Objetivo{' '}
                    <span className="font-mono tabular-nums">{targetDurationSeconds}s</span>
                  </p>
                </div>

                {activeEdl ? (
                  <div className="space-y-4" data-testid="guided-proposal-results">
                    <div className="grid grid-cols-3 gap-3 pt-2 border-t border-slate-800">
                      <div>
                        <p className="text-xs text-slate-400">Duración total</p>
                        <p className="text-sm font-semibold text-slate-100 font-mono tabular-nums">
                          {framesToSeconds(
                            activeEdl.sequence.durationFrames,
                            resolveSequenceTimebase(activeEdl.sequence)
                          ).toFixed(2)}
                          s
                        </p>
                      </div>
                      <div>
                        <p className="text-xs text-slate-400">Escenas / planos</p>
                        <p className="text-sm font-semibold text-slate-100 font-mono tabular-nums">
                          {edlPrimaryClips.length} V1
                          {edlOverlayClips.length > 0 ? ` + ${edlOverlayClips.length} V2` : ''}
                        </p>
                      </div>
                      <div>
                        <p className="text-xs text-slate-400">Estado</p>
                        <p
                          className={`text-sm font-semibold ${
                            approvedRecord
                              ? 'text-emerald-400'
                              : edlMissingResources.length > 0
                                ? 'text-amber-300'
                                : 'text-indigo-300'
                          }`}
                        >
                          {approvedRecord
                            ? 'Aprobada'
                            : edlMissingResources.length > 0
                              ? 'Con faltantes'
                              : 'Lista para revisar'}
                        </p>
                      </div>
                    </div>

                    {derivedFromIdeaNotice && (
                      <p className="text-xs text-amber-300 bg-amber-950/40 border border-amber-800/60 rounded-lg px-3 py-2">
                        Tu proyecto no tenía escenas en el guion; la propuesta evaluó bloques derivados de tu idea sin modificar el Project original.
                      </p>
                    )}

                    {/* Escenas y recursos seleccionados */}
                    <div className="space-y-2">
                      <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                        Escenas y recursos seleccionados
                      </h4>
                      <div className="divide-y divide-slate-800 border border-slate-800 rounded-lg bg-slate-950 max-h-60 overflow-y-auto">
                        {edlPrimaryClips.map((item, idx) => {
                          const tb = resolveSequenceTimebase(activeEdl.sequence);
                          const durSec = framesToSeconds(item.durationFrames, tb).toFixed(1);
                          return (
                            <div
                              key={item.clipId}
                              className="p-2.5 flex items-center justify-between gap-2 text-xs"
                            >
                              <div className="min-w-0">
                                <p className="font-medium text-slate-200 truncate">
                                  {idx + 1}. {item.name}
                                </p>
                                <p className="text-slate-400 truncate">
                                  {!item.mediaAvailable
                                    ? `Recurso no disponible (${item.mediaName ?? item.mediaRefId ?? 'sin asignar'})`
                                    : item.kind === 'generated-bg'
                                      ? 'Fondo base generado'
                                      : item.mediaName ?? 'Recurso asignado'}
                                </p>
                              </div>
                              <span className="font-mono tabular-nums text-slate-400 shrink-0">
                                {durSec}s
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    </div>

                    {/* Advertencias y recursos faltantes */}
                    {(edlMissingResources.length > 0 || (proposal?.warnings.length ?? 0) > 0) && (
                      <div className="bg-amber-950/30 border border-amber-800/60 rounded-lg p-3 space-y-1.5 text-xs text-amber-200">
                        <div className="flex items-center gap-1.5 font-semibold text-amber-300">
                          <AlertTriangle className="w-4 h-4 shrink-0" />
                          <span>
                            {edlMissingResources.length} recurso(s) no disponible(s)
                            {proposal?.warnings.length
                              ? ` · ${proposal.warnings.length} advertencia(s)`
                              : ''}
                          </span>
                        </div>
                        {edlMissingResources.map((m) => (
                          <p key={m.id} className="text-rose-200">
                            Recurso no disponible: {m.name}
                          </p>
                        ))}
                        {proposal?.warnings.slice(0, 3).map((w, idx) => (
                          <p key={idx} className="text-amber-200/90">
                            {w.message}
                          </p>
                        ))}
                      </div>
                    )}

                    {/* Decisiones de AutoDirector consultables cuando el usuario quiera verlas */}
                    <div className="border border-slate-800 rounded-lg bg-slate-950">
                      <button
                        type="button"
                        data-testid="guided-toggle-decisions-btn"
                        onClick={() => setShowDirectorDecisions((prev) => !prev)}
                        className="w-full min-h-[44px] px-3.5 py-2 flex items-center justify-between gap-2 text-xs font-medium text-slate-200 hover:bg-slate-900/60 rounded-lg transition-colors"
                      >
                        <span>
                          {showDirectorDecisions
                            ? 'Ocultar decisiones de AutoDirector'
                            : 'Ver decisiones de AutoDirector'}
                        </span>
                        {showDirectorDecisions ? (
                          <ChevronUp className="w-4 h-4 text-slate-400" />
                        ) : (
                          <ChevronDown className="w-4 h-4 text-slate-400" />
                        )}
                      </button>

                      {showDirectorDecisions && (
                        <div
                          data-testid="guided-director-decisions-panel"
                          className="border-t border-slate-800 divide-y divide-slate-800 max-h-64 overflow-y-auto"
                        >
                          {proposal && proposal.justifications.length > 0
                            ? proposal.justifications.map((item) => (
                                <div key={item.decisionId} className="p-3 space-y-1 text-xs">
                                  <div className="flex items-center justify-between gap-2">
                                    <span className="font-semibold text-slate-200 truncate">
                                      {item.beatIndex + 1}. {item.sceneTitle}
                                    </span>
                                    <span className="font-mono text-slate-400 shrink-0">
                                      {item.selectedAssetName ?? 'Fondo generado'}
                                    </span>
                                  </div>
                                  <p className="text-slate-300">{item.reason}</p>
                                  {item.limitations.length > 0 && (
                                    <p className="text-amber-300/90">
                                      Limitación: {item.limitations.join(' ')}
                                    </p>
                                  )}
                                </div>
                              ))
                            : edlOverview.map((clip) => (
                                <div key={clip.clipId} className="p-3 space-y-1 text-xs">
                                  <div className="flex items-center justify-between gap-2">
                                    <span className="font-semibold text-slate-200 truncate">
                                      {clip.name}
                                    </span>
                                    <span className="font-mono text-slate-400 shrink-0">
                                      {clip.ruleOrCriterion || clip.trackId}
                                    </span>
                                  </div>
                                  <p className="text-slate-300">
                                    {clip.rationaleSummary || 'Decisión registrada en el EDL.'}
                                  </p>
                                </div>
                              ))}
                        </div>
                      )}
                    </div>

                    {edlLimitations.length > 0 && (
                      <p className="text-[11px] text-slate-400 leading-relaxed">
                        {edlLimitations[edlLimitations.length - 1]}
                      </p>
                    )}

                    {approvalError && (
                      <div className="bg-rose-950/50 border border-rose-800 rounded-lg p-3 text-xs text-rose-200">
                        {approvalError}
                      </div>
                    )}

                    {/* Acciones principales de Fase C */}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-2 border-t border-slate-800">
                      <button
                        type="button"
                        data-testid="guided-back-to-production-btn"
                        onClick={() => goToStep('media')}
                        className="btn-secondary min-h-[44px] w-full text-xs"
                      >
                        <ArrowLeft className="w-4 h-4" />
                        <span>Volver a la producción</span>
                      </button>

                      <button
                        type="button"
                        data-testid="guided-edit-after-btn"
                        onClick={() => onEnterEditor('production')}
                        className="btn-secondary min-h-[44px] w-full text-xs"
                      >
                        <Sliders className="w-4 h-4 text-indigo-400" />
                        <span>Editar después</span>
                      </button>

                      <button
                        type="button"
                        data-testid="guided-discard-proposal-btn"
                        onClick={handleDiscardProposal}
                        className="btn-secondary min-h-[44px] w-full text-xs text-rose-300 hover:text-rose-200"
                      >
                        <XCircle className="w-4 h-4" />
                        <span>Descartar propuesta</span>
                      </button>

                      <button
                        type="button"
                        data-testid="guided-approve-proposal-btn"
                        disabled={Boolean(approvedRecord) || (proposal ? !proposal.valid : false)}
                        onClick={handleApproveProposal}
                        className="btn-primary min-h-[44px] w-full text-xs disabled:opacity-50"
                      >
                        <CheckCircle2 className="w-4 h-4" />
                        <span>{approvedRecord ? 'Propuesta aprobada' : 'Aprobar propuesta'}</span>
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="space-y-4">
                    {savedSummary && (
                      <div className="bg-slate-950 border border-slate-800 rounded-lg p-3 text-xs text-slate-300 space-y-1">
                        <p className="font-medium text-slate-200">
                          Último resumen registrado ({new Date(savedSummary.generatedAt).toLocaleString()})
                        </p>
                        <p className="font-mono tabular-nums text-slate-400">
                          {savedSummary.beatsCoveredByRealMedia}/{savedSummary.beatsTotal} beats ·{' '}
                          {savedSummary.proposedDurationFrames} frames ·{' '}
                          {formatRationalFpsLabel(savedSummary.fps, savedSummary.fpsRational)}
                        </p>
                      </div>
                    )}

                    <div className="bg-slate-950 border border-slate-800 rounded-lg p-4 text-sm text-slate-400">
                      Genera una propuesta para revisar el montaje propuesto en el reproductor, consultar las decisiones de AutoDirector y aprobar o descartar el resultado.
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-2 border-t border-slate-800">
                      <button
                        type="button"
                        onClick={() => goToStep('media')}
                        className="btn-secondary min-h-[44px] w-full text-xs"
                      >
                        <ArrowLeft className="w-4 h-4" />
                        <span>Volver a la producción</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => onEnterEditor('production')}
                        className="btn-secondary min-h-[44px] w-full text-xs"
                      >
                        <Sliders className="w-4 h-4 text-indigo-400" />
                        <span>Editar después</span>
                      </button>
                    </div>
                  </div>
                )}

                <div className="pt-2 border-t border-slate-800/80 flex items-center justify-between gap-2">
                  <span className="text-xs text-slate-400">
                    Exportación actual del proyecto
                  </span>
                  <button
                    type="button"
                    onClick={onRequestExportModal}
                    className="btn-secondary min-h-[44px] text-xs px-3"
                  >
                    <Download className="w-4 h-4" />
                    <span>Exportar vídeo</span>
                  </button>
                </div>
              </div>
            </div>
          </div>
        </section>
      )}
    </div>
  );
};
