// ExportProfilesModal Component (Phase 7B - Advanced Export Settings)
import React, { useEffect, useMemo, useState } from 'react';
import { Project, ExportProfile } from '../types';
import { ExportFormatInfo, describeExportFormat } from '../engine/exporter';
import { formatRationalFpsLabel } from '../services/guided/guidedProduction';
import { Download, X, Check } from 'lucide-react';

interface ExportProfilesModalProps {
  isOpen: boolean;
  onClose: () => void;
  project: Project;
  onStartExport: (profile: ExportProfile) => void;
  isExporting: boolean;
}

export const EXPORT_PROFILES: ExportProfile[] = [
  {
    id: 'hd-1080p-16-9',
    name: 'Full HD Horizontal (1080p)',
    format: 'webm',
    aspectRatio: '16:9',
    resolution: { width: 1920, height: 1080 },
    fps: 30,
    bitrateBps: 2500000,
    includeAudio: true,
    description: 'Máxima nitidez para YouTube, televisión y presentaciones profesionales.',
  },
  {
    id: 'standard-720p-16-9',
    name: 'HD Estándar (720p)',
    format: 'webm',
    aspectRatio: '16:9',
    resolution: { width: 1280, height: 720 },
    fps: 30,
    bitrateBps: 1500000,
    includeAudio: true,
    description: 'Equilibrio perfecto entre velocidad de renderizado, peso ligero y calidad fluida.',
  },
  {
    id: 'vertical-1080p-9-16',
    name: 'Vertical Móvil (TikTok / Reels / Shorts)',
    format: 'webm',
    aspectRatio: '9:16',
    resolution: { width: 1080, height: 1920 },
    fps: 30,
    bitrateBps: 2500000,
    includeAudio: true,
    description: 'Encuadre vertical optimizado para teléfonos y plataformas de video corto.',
  },
  {
    id: 'square-720p-1-1',
    name: 'Cuadrado 1:1 (Redes Sociales)',
    format: 'webm',
    aspectRatio: '1:1',
    resolution: { width: 720, height: 720 },
    fps: 30,
    bitrateBps: 1500000,
    includeAudio: true,
    description: 'Formato compacto para feeds de redes sociales y previsualizaciones rápidas.',
  },
];

export const ExportProfilesModal: React.FC<ExportProfilesModalProps> = ({
  isOpen,
  onClose,
  project,
  onStartExport,
  isExporting,
}) => {
  const [selectedProfileId, setSelectedProfileId] = useState<string>('standard-720p-16-9');
  const [selectedFormat, setSelectedFormat] = useState<'mp4' | 'webm'>('mp4');
  const [formatInfo, setFormatInfo] = useState<ExportFormatInfo | null>(null);

  const activeProfile = useMemo<ExportProfile>(() => {
    const base = EXPORT_PROFILES.find((p) => p.id === selectedProfileId) || EXPORT_PROFILES[1];
    return { ...base, format: selectedFormat };
  }, [selectedFormat, selectedProfileId]);

  const previewTargetProject = useMemo<Project>(() => {
    const keepRational = Boolean(
      project.settings.fpsRational || project.guidedProduction?.lastAppliedEdl?.fpsRational
    );
    return {
      ...project,
      settings: {
        ...project.settings,
        fps: keepRational ? project.settings.fps : activeProfile.fps,
        aspectRatio: activeProfile.aspectRatio,
        resolution: activeProfile.resolution,
      },
    };
  }, [activeProfile, project]);

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    const hasAudio = Boolean(
      project.narrationAssetId ||
        project.musicAssetId ||
        project.script.scenes.some((s) => s.narrationAssetId || s.sfxAssetId || s.videoAssetId) ||
        (project.timeline?.tracks ?? []).some((t) => t.type === 'audio' && t.clips.length > 0)
    );
    void describeExportFormat(previewTargetProject, hasAudio, selectedFormat)
      .then((info) => {
        if (!cancelled) setFormatInfo(info);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [isOpen, previewTargetProject, project, selectedFormat]);

  if (!isOpen) return null;

  const totalSeconds = project.script.scenes.reduce((acc, s) => acc + s.durationSeconds, 0);
  const estimatedMb = (
    (totalSeconds * (activeProfile.bitrateBps / 8)) /
    (1024 * 1024)
  ).toFixed(1);
  const formatUnsupported = Boolean(formatInfo && !formatInfo.supported);

  return (
    <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4 overflow-y-auto">
      <div className="bg-slate-900 border border-slate-800 rounded-2xl max-w-lg w-full p-5 space-y-4 shadow-2xl animate-in fade-in duration-200 my-auto">
        <div className="flex items-center justify-between border-b border-slate-800 pb-3">
          <div className="flex items-center gap-2">
            <div className="p-1.5 bg-indigo-600 rounded-lg text-white">
              <Download className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-slate-100">Perfiles de Exportación Audiovisual</h3>
              <p className="text-[11px] text-slate-400">Selecciona formato, contenedor y resolución de salida.</p>
            </div>
          </div>
          <button
            onClick={onClose}
            aria-label="Cerrar"
            className="text-slate-400 hover:text-slate-200 min-h-[40px] min-w-[40px] flex items-center justify-center rounded-lg text-xs font-mono"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Container Selector */}
        <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Contenedor de salida">
          <button
            type="button"
            data-testid="export-format-mp4"
            onClick={() => setSelectedFormat('mp4')}
            className={`min-h-[44px] px-3 py-2 rounded-xl border text-left transition-all ${
              selectedFormat === 'mp4'
                ? 'bg-indigo-950/70 border-indigo-500 text-slate-100 ring-1 ring-indigo-500/30'
                : 'bg-slate-950 border-slate-800 text-slate-400 hover:border-slate-700'
            }`}
          >
            <div className="text-xs font-semibold text-slate-100">MP4 (H.264)</div>
            <div className="text-[10px] text-slate-400">Recomendado para Android y galería</div>
          </button>
          <button
            type="button"
            data-testid="export-format-webm"
            onClick={() => setSelectedFormat('webm')}
            className={`min-h-[44px] px-3 py-2 rounded-xl border text-left transition-all ${
              selectedFormat === 'webm'
                ? 'bg-indigo-950/70 border-indigo-500 text-slate-100 ring-1 ring-indigo-500/30'
                : 'bg-slate-950 border-slate-800 text-slate-400 hover:border-slate-700'
            }`}
          >
            <div className="text-xs font-semibold text-slate-100">WebM (VP9/VP8)</div>
            <div className="text-[10px] text-slate-400">Compatible con respaldo MediaRecorder</div>
          </button>
        </div>

        {/* Profiles List */}
        <div className="space-y-2 text-xs">
          {EXPORT_PROFILES.map((prof) => {
            const isSelected = prof.id === selectedProfileId;
            return (
              <div
                key={prof.id}
                onClick={() => setSelectedProfileId(prof.id)}
                className={`p-3 rounded-xl border cursor-pointer transition-all flex items-start justify-between gap-3 ${
                  isSelected
                    ? 'bg-indigo-950/70 border-indigo-500 text-slate-100 shadow-md ring-1 ring-indigo-500/30'
                    : 'bg-slate-950 border-slate-800/80 text-slate-400 hover:border-slate-700 hover:text-slate-300'
                }`}
              >
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <span className="font-semibold text-slate-200 text-xs">{prof.name}</span>
                    <span className="px-1.5 py-0.2 bg-slate-900 text-slate-400 text-[10px] font-mono rounded border border-slate-800">
                      {prof.resolution.width}x{prof.resolution.height}
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-400 leading-relaxed">{prof.description}</p>
                </div>
                <div className="pt-0.5">
                  <div
                    className={`w-4 h-4 rounded-full border flex items-center justify-center ${
                      isSelected
                        ? 'border-indigo-500 bg-indigo-600 text-white'
                        : 'border-slate-700 bg-slate-900'
                    }`}
                  >
                    {isSelected && <Check className="w-2.5 h-2.5" />}
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        {/* Summary Details */}
        <div className="bg-slate-950 p-3 rounded-xl border border-slate-800/80 text-[11px] font-mono text-slate-300 space-y-1.5">
          <div className="flex justify-between">
            <span className="text-slate-400">Duración a renderizar:</span>
            <span>{totalSeconds.toFixed(1)} segundos ({project.script.scenes.length} escenas)</span>
          </div>
          <div className="flex justify-between">
            <span className="text-slate-400">Tamaño estimado de archivo:</span>
            <span className="text-emerald-400 font-bold">~{estimatedMb} MB</span>
          </div>
          <div className="flex justify-between">
            <span className="text-slate-400">Salida efectiva:</span>
            <span>
              {formatInfo
                ? `${formatInfo.width}×${formatInfo.height} · ${formatRationalFpsLabel(formatInfo.fps, formatInfo.fpsRational)}`
                : formatRationalFpsLabel(previewTargetProject.settings.fps, previewTargetProject.settings.fpsRational)}
            </span>
          </div>
          <div className="flex justify-between">
            <span className="text-slate-400">Motor de codificación:</span>
            <span>
              {formatInfo ? `${formatInfo.container} · ${formatInfo.mode}` : 'Canvas 2D (Local Offline)'}
            </span>
          </div>
          {formatInfo?.message && (
            <div className="pt-1 border-t border-rose-800/70 text-rose-300">
              <p className="leading-snug">{formatInfo.message}</p>
            </div>
          )}
          {formatInfo?.audioNote && (
            <div className="pt-1 border-t border-slate-800/80 text-sky-300">
              <p className="leading-snug">{formatInfo.audioNote}</p>
            </div>
          )}
          {formatInfo?.limitations && formatInfo.limitations.length > 0 && (
            <div className="pt-1 border-t border-slate-800/80 text-amber-300 space-y-0.5">
              {formatInfo.limitations.map((notice, idx) => (
                <p key={idx} className="leading-snug">
                  • {notice}
                </p>
              ))}
            </div>
          )}
        </div>

        {/* Action Buttons */}
        <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-800">
          <button
            onClick={onClose}
            className="min-h-[44px] px-3.5 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs rounded-lg transition-colors"
          >
            Cancelar
          </button>
          <button
            data-testid="start-export-confirm"
            onClick={() => onStartExport(activeProfile)}
            disabled={isExporting || formatUnsupported}
            className="min-h-[44px] px-4 py-2 bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold rounded-lg shadow-md transition-colors flex items-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <Download className="w-3.5 h-3.5" />
            <span>{isExporting ? 'Renderizando...' : 'Iniciar Renderizado'}</span>
          </button>
        </div>
      </div>
    </div>
  );
};
