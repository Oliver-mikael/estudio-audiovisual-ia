// Shell principal de la aplicación: cabecera, barra de estado, pestañas de trabajo y exportación.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ExportProfile, Project, StudioExperienceMode } from './types';
import { DEMO_PROJECT } from './data/demoProject';
import { createEmptyProject } from './data/newProject';
import { getAllProjectsFromStorage, saveProjectToStorage } from './services/storage/db';
import { ExportCancelledError, ExportContainer, VideoExporter, buildExportFileName } from './engine/exporter';
import { normalizeRationalFps } from './engine/edl/timebase';
import { resolveSceneMediaUrls } from './engine/mediaResolver';
import { recordAppUse, recordVideoExport } from './services/metrics/usage';
import { applyTheme, getStoredTheme } from './services/ui/theme';
import { updateGuidedProductionState } from './services/guided/guidedProduction';
import { GuidedProductionStudio } from './modules/GuidedProductionStudio';
import { IdeaLab } from './modules/IdeaLab';
import { ResearchModule } from './modules/ResearchModule';
import { ScriptWorkshop } from './modules/ScriptWorkshop';
import { StoryboardModule } from './modules/StoryboardModule';
import { MediaLibraryModule } from './modules/MediaLibraryModule';
import { HomeDashboard } from './modules/HomeDashboard';
import { ProductionStudio } from './modules/ProductionStudio';
import { SettingsModule } from './modules/SettingsModule';
import { GlobalStatusBar } from './components/GlobalStatusBar';
import { ExportProfilesModal } from './components/ExportProfilesModal';
import { downloadProjectEAI } from './services/storage/projectBackup';
import {
  isNativeCapacitorPlatform,
  saveExportedVideoNatively,
  shareExportedFileNatively,
  triggerBrowserDownload,
} from './services/native/capacitorStorage';
import { AIAssistantDrawer } from './components/AIAssistantDrawer';
import {
  Home,
  Lightbulb,
  Search,
  FileText,
  Film,
  FolderOpen,
  Download,
  Cpu,
  RefreshCw,
  Smartphone,
  DownloadCloud,
  Sparkles,
  Clapperboard,
  Settings,
  AlertCircle,
  Share2,
  X,
} from 'lucide-react';

type WorkspaceTab =
  | 'home'
  | 'production'
  | 'ideas'
  | 'research'
  | 'script'
  | 'storyboard'
  | 'media'
  | 'settings';

interface ExportedVideoState {
  url: string;
  blob: Blob;
  mimeType: string;
  fileName: string;
  extension: 'webm' | 'mp4';
  width: number;
  height: number;
  fps: number;
  audioCodec: string;
  thumbnailUrl?: string;
  thumbnailBlob?: Blob;
  thumbnailFileName?: string;
  nativeSavedPath?: string;
  nativeSavedUri?: string;
  warnings?: string[];
}

export const App: React.FC = () => {
  const isNativeApp = isNativeCapacitorPlatform();
  const [project, setProject] = useState<Project>(DEMO_PROJECT);
  const [experienceMode, setExperienceMode] = useState<StudioExperienceMode>('guided');
  const [activeTab, setActiveTab] = useState<WorkspaceTab>('production');
  const [isAIDrawerOpen, setIsAIDrawerOpen] = useState(false);
  const [activeAssistantSceneId, setActiveAssistantSceneId] = useState<string | undefined>(undefined);
  const [isExportModalOpen, setIsExportModalOpen] = useState(false);

  const [isExporting, setIsExporting] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isSavingExport, setIsSavingExport] = useState(false);
  const [storageError, setStorageError] = useState<string | null>(null);
  const [exportProgress, setExportProgress] = useState(0);
  const [exportMessage, setExportMessage] = useState('');
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportedVideo, setExportedVideo] = useState<ExportedVideoState | null>(null);
  const exportAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    applyTheme(getStoredTheme());
    void recordAppUse().catch(() => undefined);

    let cancelled = false;
    getAllProjectsFromStorage()
      .then(async (stored) => {
        if (cancelled || stored.length === 0) return;
        const latest = [...stored].sort((a, b) => b.updatedAt - a.updatedAt)[0];
        const resolved = await resolveSceneMediaUrls(latest);
        if (!cancelled) {
          setProject(resolved);
          setExperienceMode(resolved.guidedProduction?.lastMode ?? 'guided');
        }
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
    };
  }, []);

  const handleUpdateProject = useCallback((updated: Project) => {
    setProject(updated);
    setIsSaving(true);
    setStorageError(null);
    saveProjectToStorage(updated)
      .catch((error) => {
        console.error('No se pudo guardar el proyecto en IndexedDB:', error);
        const msg =
          error instanceof Error && error.name === 'QuotaExceededError'
            ? 'Almacenamiento local lleno: libera espacio en el dispositivo o borra proyectos antiguos.'
            : 'No se pudo guardar el último cambio en almacenamiento local.';
        setStorageError(msg);
      })
      .finally(() => {
        window.setTimeout(() => setIsSaving(false), 600);
      });
  }, []);

  const handleSwitchExperienceMode = useCallback(
    (nextMode: StudioExperienceMode, targetTab?: WorkspaceTab) => {
      setExperienceMode(nextMode);
      if (targetTab) {
        setActiveTab(targetTab);
      } else if (nextMode === 'editor') {
        setActiveTab('production');
      }
      handleUpdateProject(updateGuidedProductionState(project, { lastMode: nextMode }));
    },
    [handleUpdateProject, project]
  );

  const handleCancelExport = useCallback(() => {
    exportAbortRef.current?.abort();
  }, []);

  const handleSaveExportedVideo = useCallback(async () => {
    if (!exportedVideo) return;
    if (!isNativeApp) {
      triggerBrowserDownload(exportedVideo.blob, exportedVideo.fileName);
      return;
    }

    try {
      setIsSavingExport(true);
      setExportError(null);
      const saved = await saveExportedVideoNatively(exportedVideo.blob, exportedVideo.fileName);
      setExportedVideo((prev) =>
        prev
          ? {
              ...prev,
              nativeSavedPath: saved.locationLabel,
              nativeSavedUri: saved.uri,
            }
          : prev
      );
    } catch (err) {
      const msg =
        err instanceof Error
          ? err.message
          : 'No se pudo guardar el video en el almacenamiento del dispositivo.';
      setExportError(msg);
    } finally {
      setIsSavingExport(false);
    }
  }, [exportedVideo, isNativeApp]);

  const handleSaveExportedThumbnail = useCallback(async () => {
    if (!exportedVideo?.thumbnailBlob || !exportedVideo.thumbnailFileName) return;
    if (!isNativeApp) {
      triggerBrowserDownload(exportedVideo.thumbnailBlob, exportedVideo.thumbnailFileName);
      return;
    }
    try {
      setIsSavingExport(true);
      setExportError(null);
      const saved = await saveExportedVideoNatively(
        exportedVideo.thumbnailBlob,
        exportedVideo.thumbnailFileName
      );
      setExportedVideo((prev) =>
        prev
          ? {
              ...prev,
              nativeSavedPath: prev.nativeSavedPath
                ? `${prev.nativeSavedPath} · Portada en ${saved.locationLabel}`
                : saved.locationLabel,
            }
          : prev
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'No se pudo guardar la portada.';
      setExportError(msg);
    } finally {
      setIsSavingExport(false);
    }
  }, [exportedVideo, isNativeApp]);

  const handleShareExportedVideo = useCallback(async () => {
    if (!exportedVideo) return;
    if (isNativeApp) {
      try {
        setExportError(null);
        await shareExportedFileNatively({
          blob: exportedVideo.blob,
          fileName: exportedVideo.fileName,
          mimeType: exportedVideo.mimeType,
          existingUri: exportedVideo.nativeSavedUri,
          dialogTitle: 'Compartir video exportado',
        });
      } catch (err) {
        const msg =
          err instanceof Error
            ? err.message
            : 'No se pudo abrir la hoja de compartir en este dispositivo.';
        setExportError(msg);
      }
      return;
    }

    if (typeof navigator === 'undefined' || typeof navigator.share !== 'function') {
      return;
    }
    try {
      const file = new File([exportedVideo.blob], exportedVideo.fileName, {
        type: exportedVideo.mimeType,
      });
      if (typeof navigator.canShare === 'function' && navigator.canShare({ files: [file] })) {
        await navigator.share({
          files: [file],
          title: exportedVideo.fileName,
        });
      }
    } catch (err) {
      if ((err as Error)?.name !== 'AbortError') {
        setExportError('No se pudo abrir la hoja de compartir en este dispositivo.');
      }
    }
  }, [exportedVideo, isNativeApp]);

  const handleExportVideo = useCallback(
    async (profile?: ExportProfile) => {
      const container: ExportContainer = profile?.format ?? 'webm';
      const keepProjectRationalFps = Boolean(
        project.settings.fpsRational || project.guidedProduction?.lastAppliedEdl?.fpsRational
      );
      const nextFps =
        profile && !keepProjectRationalFps ? profile.fps : project.settings.fps;
      const nextRational =
        profile && !keepProjectRationalFps
          ? normalizeRationalFps(profile.fps)
          : project.settings.fpsRational;
      const targetProject: Project = profile
        ? {
            ...project,
            settings: {
              ...project.settings,
              fps: nextFps,
              ...(nextRational ? { fpsRational: nextRational } : {}),
              aspectRatio: profile.aspectRatio,
              resolution: profile.resolution,
            },
          }
        : project;

      const controller = new AbortController();
      exportAbortRef.current = controller;

      try {
        setIsExporting(true);
        setExportError(null);
        setExportedVideo((prev) => {
          if (prev?.url) URL.revokeObjectURL(prev.url);
          if (prev?.thumbnailUrl) URL.revokeObjectURL(prev.thumbnailUrl);
          return null;
        });
        setExportProgress(0);
        setExportMessage('Preparando exportación...');

        const result = await VideoExporter.exportProjectVideo(
          targetProject,
          (progress, message) => {
            setExportProgress(progress);
            setExportMessage(message);
          },
          { container, signal: controller.signal }
        );

        const url = URL.createObjectURL(result.blob);
        const thumbnailUrl = result.thumbnailBlob
          ? URL.createObjectURL(result.thumbnailBlob)
          : undefined;

        setExportedVideo({
          url,
          blob: result.blob,
          mimeType: result.mimeType,
          fileName: buildExportFileName(targetProject, result.extension),
          extension: result.extension,
          width: result.width,
          height: result.height,
          fps: result.fps,
          audioCodec: result.audioCodec,
          thumbnailUrl,
          thumbnailBlob: result.thumbnailBlob,
          thumbnailFileName: result.thumbnailFileName,
          warnings: result.warnings,
        });
        void recordVideoExport(result.durationSeconds).catch(() => undefined);
      } catch (error) {
        if (error instanceof ExportCancelledError) {
          setExportError('Exportación cancelada. El proyecto y sus recursos permanecen intactos.');
        } else {
          console.error('Error durante la exportación:', error);
          const message = error instanceof Error ? error.message : 'Error desconocido.';
          setExportError(`No se pudo exportar el video: ${message}`);
        }
      } finally {
        exportAbortRef.current = null;
        setIsExporting(false);
      }
    },
    [project]
  );

  return (
    <div className="min-h-screen flex flex-col bg-slate-950 text-slate-100">
      {/* Global Studio Header */}
      <header className="bg-slate-900 border-b border-slate-800 px-4 md:px-6 py-3 sticky top-0 z-50 flex items-center justify-between gap-4">
        <div className="flex items-center gap-3 min-w-0">
          <div className="p-2 bg-indigo-600 rounded-xl shadow-lg shadow-indigo-600/20 shrink-0">
            <Cpu className="w-5 h-5 text-white" />
          </div>
          <div className="min-w-0">
            <h1 className="text-sm md:text-base font-bold text-slate-100 truncate">
              Estudio Audiovisual Inteligente
            </h1>
            <p className="text-[11px] text-slate-400 truncate">
              Producción documental modular en el navegador
            </p>
          </div>
        </div>

        {/* Global Action Banner */}
        <div className="flex items-center gap-2 shrink-0">
          <div className="hidden md:flex items-center bg-slate-950 border border-slate-800 rounded-lg p-1 text-xs">
            <button
              type="button"
              data-testid="mode-switch-guided"
              onClick={() => handleSwitchExperienceMode('guided')}
              className={`px-3 py-1 rounded-md font-medium transition-colors whitespace-nowrap shrink-0 ${
                experienceMode === 'guided'
                  ? 'bg-indigo-600 text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Producción guiada
            </button>
            <button
              type="button"
              data-testid="mode-switch-editor"
              onClick={() => handleSwitchExperienceMode('editor', activeTab)}
              className={`px-3 py-1 rounded-md font-medium transition-colors whitespace-nowrap shrink-0 ${
                experienceMode === 'editor'
                  ? 'bg-indigo-600 text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Modo Editor
            </button>
          </div>

          {experienceMode === 'editor' && (
            <>
              <button
                onClick={() => {
                  void downloadProjectEAI(project).catch((err) => {
                    const msg =
                      err instanceof Error
                        ? err.message
                        : 'No se pudo exportar la copia de seguridad (.eai).';
                    setStorageError(msg);
                  });
                }}
                className="flex items-center gap-1.5 px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 font-medium text-xs rounded-lg shadow-sm transition-all whitespace-nowrap shrink-0"
                title="Descargar copia de seguridad física del proyecto completo (.eai)"
              >
                <DownloadCloud className="w-3.5 h-3.5 text-indigo-400" />
                <span className="hidden lg:inline">Copia .eai</span>
              </button>

              <button
                onClick={() => setIsAIDrawerOpen(true)}
                className="flex items-center gap-1.5 px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 font-medium text-xs rounded-lg transition-all whitespace-nowrap shrink-0"
                title="Abrir Asistente Central de Inteligencia Artificial"
              >
                <Sparkles className="w-3.5 h-3.5 text-indigo-400" />
                <span className="hidden lg:inline">Asistente IA</span>
              </button>
            </>
          )}

          {!isNativeApp && (
            <a
              href="/app-debug.apk"
              download="app-debug.apk"
              className="hidden sm:flex items-center gap-1.5 px-3 py-1.5 bg-emerald-700/80 hover:bg-emerald-600 text-white font-medium text-xs rounded-lg border border-emerald-500/40 shadow-md transition-all whitespace-nowrap shrink-0"
              title="Descargar paquete instalador Android APK"
            >
              <Smartphone className="w-3.5 h-3.5 text-emerald-300" />
              <span className="hidden lg:inline">APK</span>
            </a>
          )}

          <button
            onClick={() => setIsExportModalOpen(true)}
            disabled={isExporting}
            data-testid="export-video"
            className={`flex items-center gap-1.5 px-3.5 py-1.5 bg-indigo-600 hover:bg-indigo-500 text-white font-semibold text-xs rounded-lg transition-all whitespace-nowrap shrink-0 ${
              isExporting ? 'opacity-50 cursor-not-allowed' : ''
            }`}
          >
            {isExporting ? (
              <RefreshCw className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Download className="w-3.5 h-3.5" />
            )}
            <span>{isExporting ? 'Renderizando...' : 'Exportar Video'}</span>
          </button>
        </div>
      </header>

      {/* Selector móvil entre Producción guiada y Modo Editor */}
      <div className="md:hidden bg-slate-900 border-b border-slate-800 px-4 py-2 flex items-center gap-2">
        <button
          type="button"
          onClick={() => handleSwitchExperienceMode('guided')}
          className={`flex-1 min-h-[44px] rounded-lg text-xs font-medium border transition-colors ${
            experienceMode === 'guided'
              ? 'bg-indigo-600 text-white border-indigo-500'
              : 'bg-slate-950 text-slate-300 border-slate-800'
          }`}
        >
          Producción guiada
        </button>
        <button
          type="button"
          onClick={() => handleSwitchExperienceMode('editor', activeTab)}
          className={`flex-1 min-h-[44px] rounded-lg text-xs font-medium border transition-colors ${
            experienceMode === 'editor'
              ? 'bg-indigo-600 text-white border-indigo-500'
              : 'bg-slate-950 text-slate-300 border-slate-800'
          }`}
        >
          Modo Editor
        </button>
      </div>

      {/* Barra de estado y navegación avanzada solo en Modo Editor */}
      {experienceMode === 'editor' && (
        <>
          <GlobalStatusBar project={project} isSaving={isSaving} />
          <div className="bg-slate-900/90 border-b border-slate-800 px-4 md:px-6 py-2">
            <nav className="flex items-center gap-1.5 overflow-x-auto max-w-[1700px] mx-auto w-full">
              <button
                onClick={() => setActiveTab('home')}
                className={`flex items-center gap-2 px-3.5 py-1.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                  activeTab === 'home'
                    ? 'bg-indigo-600 text-white shadow'
                    : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800'
                }`}
              >
                <Home className="w-4 h-4" />
                <span>Inicio</span>
              </button>

          <button
            onClick={() => setActiveTab('production')}
            className={`flex items-center gap-2 px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap ${
              activeTab === 'production'
                ? 'bg-indigo-600 text-white shadow ring-1 ring-indigo-400/30'
                : 'text-indigo-400 hover:text-indigo-300 hover:bg-indigo-950/40'
            }`}
          >
            <Clapperboard className="w-4 h-4" />
            <span>Producción &amp; Montaje</span>
          </button>

          <button
            onClick={() => setActiveTab('ideas')}
            className={`flex items-center gap-2 px-3.5 py-1.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap ${
              activeTab === 'ideas'
                ? 'bg-indigo-600 text-white shadow'
                : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800'
            }`}
          >
            <Lightbulb className="w-4 h-4" />
            <span>Laboratorio de Ideas</span>
          </button>

          <button
            onClick={() => setActiveTab('research')}
            className={`flex items-center gap-2 px-3.5 py-1.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap ${
              activeTab === 'research'
                ? 'bg-indigo-600 text-white shadow'
                : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800'
            }`}
          >
            <Search className="w-4 h-4" />
            <span>Investigación</span>
          </button>

          <button
            onClick={() => setActiveTab('script')}
            data-testid="section-guion"
            className={`flex items-center gap-2 px-3.5 py-1.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap ${
              activeTab === 'script'
                ? 'bg-indigo-600 text-white shadow'
                : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800'
            }`}
          >
            <FileText className="w-4 h-4" />
            <span>Taller de Guion</span>
          </button>

          <button
            onClick={() => setActiveTab('storyboard')}
            className={`flex items-center gap-2 px-3.5 py-1.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap ${
              activeTab === 'storyboard'
                ? 'bg-indigo-600 text-white shadow'
                : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800'
            }`}
          >
            <Film className="w-4 h-4" />
            <span>Storyboard</span>
          </button>

          <button
            onClick={() => setActiveTab('media')}
            data-testid="section-biblioteca"
            className={`flex items-center gap-2 px-3.5 py-1.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap ${
              activeTab === 'media'
                ? 'bg-indigo-600 text-white shadow'
                : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800'
            }`}
          >
            <FolderOpen className="w-4 h-4" />
            <span>Biblioteca</span>
          </button>

              <button
                onClick={() => setActiveTab('settings')}
                className={`flex items-center gap-2 px-3.5 py-1.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                  activeTab === 'settings'
                    ? 'bg-indigo-600 text-white shadow'
                    : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800'
                }`}
              >
                <Settings className="w-4 h-4" />
                <span>Ajustes</span>
              </button>
            </nav>
          </div>
        </>
      )}

      {/* Main Workspace Layout */}
      <main className="flex-1 p-5 md:p-6 max-w-[1700px] mx-auto w-full">
        {storageError && (
          <div
            data-testid="storage-error-banner"
            className="flex items-center justify-between gap-3 bg-amber-950/60 border border-amber-700/80 p-3 rounded-xl mb-4 text-xs text-amber-200"
          >
            <div className="flex items-center gap-2">
              <AlertCircle className="w-4 h-4 text-amber-400 shrink-0" />
              <span>{storageError}</span>
            </div>
            <button
              type="button"
              onClick={() => setStorageError(null)}
              className="text-amber-300 hover:text-white underline shrink-0"
            >
              Cerrar
            </button>
          </div>
        )}

        {/* Render Progress / Error / Success Notice */}
        {(isExporting || exportedVideo || exportError) && (
          <div className="bg-slate-900 border border-slate-800 rounded-xl p-4 mb-5 space-y-3 shadow-lg">
            {isExporting && (
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2 text-xs text-slate-300 font-mono">
                  <span className="truncate">{exportMessage}</span>
                  <div className="flex items-center gap-3 shrink-0">
                    <span>{exportProgress}%</span>
                    <button
                      type="button"
                      data-testid="cancel-export-btn"
                      onClick={handleCancelExport}
                      className="min-h-[36px] px-2.5 py-1 bg-slate-800 hover:bg-rose-900/70 text-slate-200 hover:text-rose-200 border border-slate-700 rounded-lg text-[11px] flex items-center gap-1 transition-colors"
                    >
                      <X className="w-3 h-3" />
                      <span>Cancelar</span>
                    </button>
                  </div>
                </div>
                <div className="w-full bg-slate-950 h-2 rounded-full overflow-hidden border border-slate-800">
                  <div
                    className="bg-indigo-500 h-full transition-all duration-200"
                    style={{ width: `${exportProgress}%` }}
                  />
                </div>
              </div>
            )}

            {exportError && !isExporting && (
              <div className="flex items-center justify-between gap-3 bg-rose-950/60 border border-rose-800/80 p-3 rounded-lg text-xs text-rose-200">
                <div className="flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
                  <span>{exportError}</span>
                </div>
                <button
                  onClick={() => setExportError(null)}
                  className="text-rose-300 hover:text-white underline shrink-0"
                >
                  Cerrar
                </button>
              </div>
            )}

            {exportedVideo && !isExporting && (
              <div className="space-y-3 bg-emerald-950/60 border border-emerald-800/80 p-3.5 rounded-lg">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="space-y-0.5">
                    <span className="text-xs font-semibold text-emerald-300 block">
                      ¡Video Renderizado con Éxito!
                    </span>
                    <span className="text-[11px] text-emerald-400/80 font-mono">
                      {exportedVideo.extension.toUpperCase()} · {exportedVideo.width}×{exportedVideo.height} ·{' '}
                      {exportedVideo.fps} FPS · Audio: {exportedVideo.audioCodec}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    {(isNativeApp ||
                      (typeof navigator !== 'undefined' && typeof navigator.share === 'function')) && (
                      <button
                        type="button"
                        data-testid="share-exported-video"
                        onClick={() => void handleShareExportedVideo()}
                        className="min-h-[44px] px-3.5 py-2 bg-indigo-600 hover:bg-indigo-500 text-white font-medium text-xs rounded-lg transition-colors shadow flex items-center gap-1.5"
                      >
                        <Share2 className="w-3.5 h-3.5" />
                        <span>{isNativeApp ? 'Compartir' : 'Compartir / Guardar'}</span>
                      </button>
                    )}
                    {exportedVideo.thumbnailUrl && exportedVideo.thumbnailFileName && (
                      isNativeApp ? (
                        <button
                          type="button"
                          disabled={isSavingExport}
                          data-testid="download-thumbnail"
                          onClick={() => void handleSaveExportedThumbnail()}
                          className="min-h-[44px] px-3.5 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 font-medium text-xs rounded-lg transition-colors shadow flex items-center gap-1.5 disabled:opacity-50"
                        >
                          <Download className="w-3.5 h-3.5 text-indigo-400" />
                          <span>{exportedVideo.thumbnailFileName}</span>
                        </button>
                      ) : (
                        <a
                          href={exportedVideo.thumbnailUrl}
                          download={exportedVideo.thumbnailFileName}
                          data-testid="download-thumbnail"
                          className="min-h-[44px] px-3.5 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 font-medium text-xs rounded-lg transition-colors shadow flex items-center gap-1.5"
                        >
                          <Download className="w-3.5 h-3.5 text-indigo-400" />
                          <span>{exportedVideo.thumbnailFileName}</span>
                        </a>
                      )
                    )}
                    {isNativeApp ? (
                      <button
                        type="button"
                        disabled={isSavingExport}
                        data-testid="download-exported-video"
                        onClick={() => void handleSaveExportedVideo()}
                        className="min-h-[44px] px-3.5 py-2 bg-emerald-600 hover:bg-emerald-500 text-white font-medium text-xs rounded-lg transition-colors shadow flex items-center gap-1.5 disabled:opacity-50"
                      >
                        <Download className="w-3.5 h-3.5" />
                        <span>
                          {isSavingExport
                            ? 'Guardando...'
                            : `Guardar en dispositivo (${exportedVideo.extension.toUpperCase()})`}
                        </span>
                      </button>
                    ) : (
                      <a
                        href={exportedVideo.url}
                        download={exportedVideo.fileName}
                        data-testid="download-exported-video"
                        className="min-h-[44px] px-3.5 py-2 bg-emerald-600 hover:bg-emerald-500 text-white font-medium text-xs rounded-lg transition-colors shadow flex items-center gap-1.5"
                      >
                        <Download className="w-3.5 h-3.5" />
                        <span>Descargar {exportedVideo.fileName}</span>
                      </a>
                    )}
                  </div>
                </div>

                {exportedVideo.nativeSavedPath && (
                  <p
                    data-testid="native-saved-path"
                    className="text-[11px] text-emerald-300 font-mono"
                  >
                    Guardado en: {exportedVideo.nativeSavedPath}
                  </p>
                )}

                {/* Reproducción integrada del archivo final (garantiza verificación directa incluso en WebView Android) */}
                <video
                  controls
                  playsInline
                  preload="metadata"
                  src={exportedVideo.url}
                  poster={exportedVideo.thumbnailUrl}
                  data-testid="exported-video-player"
                  className="w-full max-h-72 rounded-lg bg-slate-950 border border-emerald-900/60"
                />

                {exportedVideo.warnings && exportedVideo.warnings.length > 0 && (
                  <div className="text-[11px] text-amber-300 space-y-0.5">
                    {exportedVideo.warnings.map((w, idx) => (
                      <p key={idx}>• {w}</p>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* Workspace Views: Guided Production vs Full Editor */}
        {experienceMode === 'guided' ? (
          <GuidedProductionStudio
            project={project}
            onUpdateProject={handleUpdateProject}
            onSelectProject={(selected) => {
              setProject(selected);
              setExperienceMode(selected.guidedProduction?.lastMode ?? 'guided');
            }}
            onEnterEditor={(targetTab) =>
              handleSwitchExperienceMode('editor', targetTab ?? 'production')
            }
            onRequestExportModal={() => setIsExportModalOpen(true)}
          />
        ) : (
          <div>
            {activeTab === 'home' && (
              <HomeDashboard
                currentProject={project}
                onSelectProject={(selected) => {
                  void resolveSceneMediaUrls(selected).then((resolved) => {
                    setProject(resolved);
                  });
                }}
                onNewProject={() => {
                  const newProj = updateGuidedProductionState(
                    createEmptyProject('Nuevo Proyecto Audiovisual'),
                    { lastMode: 'guided', currentStep: 'brief' }
                  );
                  handleUpdateProject(newProj);
                  setExperienceMode('guided');
                }}
                onOpenProjectEditor={() => setActiveTab('production')}
              />
            )}

            {activeTab === 'production' && (
              <ProductionStudio
                project={project}
                onUpdateProject={handleUpdateProject}
                onRequestExportModal={() => setIsExportModalOpen(true)}
              />
            )}

            {activeTab === 'ideas' && (
              <IdeaLab
                project={project}
                onUpdateProject={handleUpdateProject}
                onNavigateToScript={() => setActiveTab('script')}
              />
            )}

            {activeTab === 'research' && (
              <ResearchModule project={project} onUpdateProject={handleUpdateProject} />
            )}

            {activeTab === 'script' && (
              <ScriptWorkshop
                project={project}
                onUpdateProject={handleUpdateProject}
                onRequestAIAssist={(sceneId) => {
                  setActiveAssistantSceneId(sceneId);
                  setIsAIDrawerOpen(true);
                }}
              />
            )}

            {activeTab === 'storyboard' && <StoryboardModule project={project} />}

            {activeTab === 'media' && (
              <MediaLibraryModule project={project} onUpdateProject={handleUpdateProject} />
            )}

            {activeTab === 'settings' && (
              <SettingsModule project={project} onUpdateProject={handleUpdateProject} />
            )}
          </div>
        )}
      </main>

      {/* Export Profiles Modal */}
      <ExportProfilesModal
        isOpen={isExportModalOpen}
        onClose={() => setIsExportModalOpen(false)}
        project={project}
        isExporting={isExporting}
        onStartExport={async (profile) => {
          setIsExportModalOpen(false);
          await handleExportVideo(profile);
        }}
      />

      {/* Global AI Assistant Drawer */}
      <AIAssistantDrawer
        isOpen={isAIDrawerOpen}
        onClose={() => setIsAIDrawerOpen(false)}
        project={project}
        currentSceneId={activeAssistantSceneId}
        onApplyResult={(task, data) => {
          const expandedText = data?.expandedNarration;
          if (task === 'EXPAND_SCENE_NARRATION' && expandedText && activeAssistantSceneId) {
            const updatedScenes = project.script.scenes.map((s) =>
              s.id === activeAssistantSceneId ? { ...s, narrationText: expandedText } : s
            );
            handleUpdateProject({
              ...project,
              script: { ...project.script, scenes: updatedScenes },
            });
            setIsAIDrawerOpen(false);
          }
        }}
      />
    </div>
  );
};
