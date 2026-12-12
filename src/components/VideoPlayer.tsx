// Reproductor de la vista previa sobre la línea de tiempo del canvas
//
// Conectado directamente al motor unificado (`audioEngine` + `audioTrack`):
// reproduce los 4 buses sincronizados (A1 narración, A2 música con ducking,
// A3 efectos y audio original de vídeos), obedece los faders/Mute/Solo/Master
// en tiempo real y mantiene el cabezal sincronizado con ProductionStudio.

import React, { useEffect, useRef, useState, useCallback, useMemo } from 'react';
import { Project } from '../types';
import { EDLDocument } from '../types/edl';
import { CanvasRenderEngine } from '../engine/renderEngine';
import { EdlCanvasRenderer } from '../engine/edl/edlCanvasRenderer';
import {
  ResolvedEdlMediaEntry,
  buildEdlAudioPreviewProject,
  edlDurationSeconds,
  resolveEdlMediaAssets,
} from '../engine/edl/edlPreview';
import { shouldUseEdlRenderPipeline } from '../engine/edl/edlExportBridge';
import { projectToEdl } from '../engine/edl/projectAdapter';
import { formatRationalFpsLabel } from '../services/guided/guidedProduction';
import { PreparedAudioStems, resolveAudioMixerState } from '../engine/audioTrack';
import { AudioEngine, audioEngine } from '../services/audio/AudioEngine';
import { audioMixer } from '../services/audio/AudioMixer';
import { resolveSceneMediaUrls } from '../engine/mediaResolver';
import { PLAY_PAUSE_EVENT } from '../engine/shortcuts';
import { Play, Pause, RotateCcw, Volume2, VolumeX } from 'lucide-react';

export interface VideoPlayerProps {
  project: Project;
  /** Propuesta EDL opcional: cuando se indica, el reproductor lee directamente el EDL sin modificar `project`. */
  edlProposal?: EDLDocument;
  /** Petición de salto temporal desde ProductionStudio o visor EDL (en ms). */
  externalSeekMs?: number;
  /** Contador incremental que indica un seek explícito desde el editor. */
  externalSeekSeq?: number;
  /** Contador incremental para alternar play/pausa desde el editor. */
  externalTogglePlaySeq?: number;
  /** Notifica el avance real del cabezal en ms hacia ProductionStudio. */
  onPlayheadChange?: (timeMs: number) => void;
  /** Notifica cambios de reproducción/pausa hacia ProductionStudio. */
  onPlayingChange?: (playing: boolean) => void;
}

type PreviewAudioState = 'empty' | 'loading' | 'ready' | 'error';

function describePreparedStems(stems: PreparedAudioStems | null): string {
  if (!stems || !stems.hasAnyAudio) return 'Sin audio asignado';
  const parts: string[] = [];
  if (stems.narrationAsset) parts.push('narración');
  if (stems.sceneNarrationAssets.length > 0) {
    parts.push(`${stems.sceneNarrationAssets.length} voz(es) por escena`);
  }
  const a1Clips = (stems.buses['track-a1'] ?? []).some((ch) => ch.some((v) => v !== 0));
  if (!stems.narrationAsset && stems.sceneNarrationAssets.length === 0 && a1Clips) {
    parts.push('pista A1');
  }
  if (stems.musicAsset || (stems.buses['track-a2'] ?? []).some((ch) => ch.some((v) => v !== 0))) {
    parts.push(stems.mixerState.duckingEnabled ? 'música con ducking' : 'música');
  }
  if (stems.sfxAssets.length > 0) parts.push(`${stems.sfxAssets.length} efecto(s)`);
  if (stems.videoAudioAssets.length > 0) {
    parts.push(`audio original (${stems.videoAudioAssets.length} vídeo/s)`);
  }
  return parts.length > 0 ? parts.join(' + ') : 'Sin audio asignado';
}

export const VideoPlayer: React.FC<VideoPlayerProps> = ({
  project,
  edlProposal,
  externalSeekMs,
  externalSeekSeq,
  externalTogglePlaySeq,
  onPlayheadChange,
  onPlayingChange,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const engineRef = useRef<CanvasRenderEngine | null>(null);
  const edlEngineRef = useRef<EdlCanvasRenderer | null>(null);
  const animFrameRef = useRef<number | null>(null);
  const lastTimeRef = useRef<number | null>(null);

  const [currentTime, setCurrentTime] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isMuted, setIsMuted] = useState(false);

  const [resolvedEdlMedia, setResolvedEdlMedia] = useState<Record<string, ResolvedEdlMediaEntry>>({});
  const [missingEdlMedia, setMissingEdlMedia] = useState<ResolvedEdlMediaEntry[]>([]);
  const [edlAudioProject, setEdlAudioProject] = useState<Project | null>(null);
  const [resolvedProjectMedia, setResolvedProjectMedia] = useState<Project | null>(null);

  const preparedStemsRef = useRef<PreparedAudioStems | null>(null);
  const currentTimeRef = useRef(0);
  const isPlayingRef = useRef(false);
  const totalDurationRef = useRef(0);
  const lastHandledSeekSeqRef = useRef<number | undefined>(externalSeekSeq);
  const lastHandledToggleSeqRef = useRef<number | undefined>(externalTogglePlaySeq);
  const syncedProjectIdRef = useRef<string | null>(null);

  const [audioState, setAudioState] = useState<PreviewAudioState>('loading');
  const [audioLabel, setAudioLabel] = useState('Preparando mezcla...');
  const [audioError, setAudioError] = useState<string | null>(null);
  const [audioPlaying, setAudioPlaying] = useState(false);
  const [audioOffset, setAudioOffset] = useState(0);

  const usesProjectEdl = useMemo(
    () => !edlProposal && shouldUseEdlRenderPipeline(project),
    [edlProposal, project]
  );
  const derivedProjectEdl = useMemo(
    () => (usesProjectEdl ? projectToEdl(project) : undefined),
    [project, usesProjectEdl]
  );
  const activeEdl = edlProposal ?? derivedProjectEdl;
  const edlRenderMode = edlProposal ? 'preview' : 'export';

  // Resolver blobs reales desde IndexedDB / proyecto cuando hay EDL activo (Preview EDL o Project EDL)
  useEffect(() => {
    if (!activeEdl) {
      setResolvedEdlMedia({});
      setMissingEdlMedia([]);
      setEdlAudioProject(null);
      return;
    }

    let cancelled = false;
    void resolveEdlMediaAssets(activeEdl, project.mediaAssets).then((res) => {
      if (cancelled) return;
      setResolvedEdlMedia(res.resolvedMedia);
      setMissingEdlMedia(res.missingRefs);
      setEdlAudioProject(buildEdlAudioPreviewProject(activeEdl, res.hydratedAssets));
    });

    return () => {
      cancelled = true;
    };
  }, [activeEdl, project.mediaAssets]);

  // Resolver URLs temporales en memoria para proyectos clásicos sin EDL
  useEffect(() => {
    if (activeEdl) {
      setResolvedProjectMedia(null);
      return;
    }
    const needsResolve = project.script.scenes.some(
      (s) =>
        (s.imageAssetId && !s.imageUrl) ||
        (s.secondaryImageAssetId && !s.secondaryImageUrl) ||
        (s.videoAssetId && !s.videoUrl)
    );
    if (!needsResolve) {
      setResolvedProjectMedia(null);
      return;
    }
    let cancelled = false;
    void resolveSceneMediaUrls(project)
      .then((resolved) => {
        if (!cancelled) setResolvedProjectMedia(resolved);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [activeEdl, project]);

  const effectiveRenderProject = useMemo(() => {
    if (resolvedProjectMedia && resolvedProjectMedia.id === project.id) {
      return resolvedProjectMedia;
    }
    return project;
  }, [project, resolvedProjectMedia]);

  const activeAudioProject = useMemo(() => {
    if (activeEdl) {
      return edlAudioProject ?? buildEdlAudioPreviewProject(activeEdl, project.mediaAssets);
    }
    return effectiveRenderProject;
  }, [activeEdl, edlAudioProject, effectiveRenderProject, project.mediaAssets]);

  const totalDuration = activeEdl
    ? Math.max(0.1, edlDurationSeconds(activeEdl))
    : project.script.scenes.reduce((sum, sc) => sum + sc.durationSeconds, 0) || 1;
  totalDurationRef.current = totalDuration;

  const projectRef = useRef(activeAudioProject);
  projectRef.current = activeAudioProject;

  const onPlayheadChangeRef = useRef(onPlayheadChange);
  onPlayheadChangeRef.current = onPlayheadChange;

  const onPlayingChangeRef = useRef(onPlayingChange);
  onPlayingChangeRef.current = onPlayingChange;

  // Firma estructural: los faders/Mute/Solo no reconstruyen los buffers en caliente.
  const audioSignature = AudioEngine.computeStemSignature(activeAudioProject, totalDuration);

  // Sincronizar ganancias de pistas y Master con AudioEngine cuando cambian ajustes del proyecto.
  const mixerSignature = JSON.stringify({
    id: activeAudioProject.id,
    edlHash: activeEdl?.deterministicHash ?? null,
    musicVolume: activeAudioProject.settings.musicVolume ?? null,
    audioMixer: activeAudioProject.settings.audioMixer ?? null,
    mutes: (activeAudioProject.timeline?.tracks ?? [])
      .filter((t) => t.type === 'audio')
      .map((t) => `${t.id}:${t.isMuted}`),
  });

  useEffect(() => {
    const syncKey = `${activeAudioProject.id}:${activeEdl?.deterministicHash ?? 'proj'}`;
    if (syncedProjectIdRef.current !== syncKey) {
      syncedProjectIdRef.current = syncKey;
      audioMixer.syncFromProject(activeAudioProject);
    } else {
      audioEngine.applyResolvedMixerState(resolveAudioMixerState(activeAudioProject));
    }
  }, [activeAudioProject, activeEdl?.deterministicHash, mixerSignature]);

  useEffect(() => {
    if (!canvasRef.current) return;
    if (activeEdl) {
      const edlEngine = edlEngineRef.current ?? new EdlCanvasRenderer(canvasRef.current);
      edlEngineRef.current = edlEngine;
      void edlEngine.preloadMedia(resolvedEdlMedia).then(() => {
        void edlEngine.renderFrameAt(activeEdl, currentTimeRef.current, resolvedEdlMedia, {
          mode: edlRenderMode,
        });
      });
    } else {
      const engine = engineRef.current ?? new CanvasRenderEngine(canvasRef.current);
      engineRef.current = engine;
      void engine.preloadImages(effectiveRenderProject.script.scenes);
      void engine.preloadVideos(effectiveRenderProject.script.scenes);
      void engine.renderFrameAt(effectiveRenderProject, currentTimeRef.current);
    }
  }, [activeEdl, edlRenderMode, effectiveRenderProject, resolvedEdlMedia]);

  // Preparación de stems unificados (misma función que usa VideoExporter).
  useEffect(() => {
    let cancelled = false;
    setAudioState('loading');
    setAudioError(null);

    audioEngine
      .prepareProject(projectRef.current, totalDurationRef.current)
      .then(({ stems }) => {
        if (cancelled) return;
        preparedStemsRef.current = stems.hasAnyAudio ? stems : null;
        setAudioState(stems.hasAnyAudio ? 'ready' : 'empty');
        setAudioLabel(describePreparedStems(stems));
        if (stems.hasAnyAudio && isPlayingRef.current) {
          void audioEngine.play(projectRef.current, currentTimeRef.current * 1000).then(() => {
            if (!cancelled) setAudioPlaying(audioEngine.isPlaying);
          });
        }
      })
      .catch((error) => {
        if (cancelled) return;
        preparedStemsRef.current = null;
        setAudioState('error');
        setAudioError(
          error instanceof Error ? error.message : 'No se pudo preparar el audio de la vista previa.'
        );
      });

    return () => {
      cancelled = true;
    };
  }, [audioSignature]);

  // Suscripción a estado real de reproducción de AudioEngine
  useEffect(() => {
    return audioEngine.subscribePlayback((state) => {
      setAudioPlaying(state.isPlaying);
    });
  }, []);

  // El botón de silencio del monitor actúa sobre el Master del grafo unificado.
  useEffect(() => {
    audioEngine.setPlayerMuted(isMuted);
  }, [isMuted]);

  // Limpieza limpia al desmontar el reproductor.
  useEffect(() => {
    return () => {
      audioEngine.stop();
      audioEngine.setPlayerMuted(false);
      edlEngineRef.current?.dispose();
      edlEngineRef.current = null;
    };
  }, []);

  const updateTime = useCallback((timeSeconds: number, notifyEditor: boolean = true) => {
    const clamped = Math.max(0, Math.min(totalDurationRef.current, timeSeconds));
    currentTimeRef.current = clamped;
    setCurrentTime(clamped);
    if (notifyEditor) {
      onPlayheadChangeRef.current?.(Math.round(clamped * 1000));
    }
    return clamped;
  }, []);

  const seekTo = useCallback(
    (timeSeconds: number, notifyEditor: boolean = true) => {
      const clamped = updateTime(timeSeconds, notifyEditor);
      setAudioOffset(clamped);
      if (isPlayingRef.current) {
        void audioEngine.seek(projectRef.current, clamped * 1000).then(() => {
          setAudioPlaying(audioEngine.isPlaying);
        });
      } else {
        audioEngine.currentPlayheadMs = clamped * 1000;
      }
    },
    [updateTime]
  );

  const togglePlay = useCallback(() => {
    void audioEngine.initContext().catch(() => undefined);

    if (isPlayingRef.current) {
      isPlayingRef.current = false;
      setIsPlaying(false);
      onPlayingChangeRef.current?.(false);
      audioEngine.pause();
      setAudioPlaying(false);
      return;
    }

    if (currentTimeRef.current >= totalDurationRef.current) {
      updateTime(0, true);
      setAudioOffset(0);
    }

    isPlayingRef.current = true;
    setIsPlaying(true);
    onPlayingChangeRef.current?.(true);
    const startMs = currentTimeRef.current * 1000;
    setAudioOffset(currentTimeRef.current);
    void audioEngine.play(projectRef.current, startMs).then(() => {
      setAudioPlaying(audioEngine.isPlaying);
    });
  }, [updateTime]);

  // Reacción a peticiones externas de seek desde el Timeline de ProductionStudio.
  useEffect(() => {
    if (
      externalSeekSeq !== undefined &&
      externalSeekSeq !== lastHandledSeekSeqRef.current &&
      externalSeekMs !== undefined
    ) {
      lastHandledSeekSeqRef.current = externalSeekSeq;
      seekTo(externalSeekMs / 1000, false);
    }
  }, [externalSeekMs, externalSeekSeq, seekTo]);

  // Reacción a peticiones externas de Play/Pause desde ProductionStudio.
  useEffect(() => {
    if (
      externalTogglePlaySeq !== undefined &&
      externalTogglePlaySeq !== lastHandledToggleSeqRef.current
    ) {
      lastHandledToggleSeqRef.current = externalTogglePlaySeq;
      togglePlay();
    }
  }, [externalTogglePlaySeq, togglePlay]);

  const tick = useCallback(
    (timestamp: number) => {
      if (lastTimeRef.current !== null) {
        const rawDelta = Math.max(0, (timestamp - lastTimeRef.current) / 1000);
        const delta = Math.min(rawDelta, 0.25);
        const next = Math.min(currentTimeRef.current + delta, totalDurationRef.current);
        updateTime(next, true);
        if (next >= totalDurationRef.current) {
          isPlayingRef.current = false;
          setIsPlaying(false);
          onPlayingChangeRef.current?.(false);
          audioEngine.stop();
          setAudioPlaying(false);
          return;
        }
      }
      lastTimeRef.current = timestamp;
      if (isPlayingRef.current) {
        animFrameRef.current = requestAnimationFrame(tick);
      }
    },
    [updateTime]
  );

  // En Android/WebView, pausar limpiamente al perder el foco evita saltos temporales o desincronización de audio.
  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.hidden && isPlayingRef.current) {
        isPlayingRef.current = false;
        setIsPlaying(false);
        onPlayingChangeRef.current?.(false);
        audioEngine.pause();
        setAudioPlaying(false);
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, []);

  useEffect(() => {
    isPlayingRef.current = isPlaying;
    if (isPlaying) {
      lastTimeRef.current = performance.now();
      animFrameRef.current = requestAnimationFrame(tick);
    } else {
      if (animFrameRef.current) {
        cancelAnimationFrame(animFrameRef.current);
      }
      lastTimeRef.current = null;
    }

    return () => {
      if (animFrameRef.current) {
        cancelAnimationFrame(animFrameRef.current);
      }
    };
  }, [isPlaying, tick]);

  useEffect(() => {
    let cancelled = false;

    if (activeEdl) {
      const edlEngine = edlEngineRef.current;
      if (!edlEngine) return;
      const drawEdl = async () => {
        await edlEngine.preloadMedia(resolvedEdlMedia);
        if (cancelled) return;
        await edlEngine.renderFrameAt(activeEdl, currentTime, resolvedEdlMedia, {
          mode: edlRenderMode,
        });
      };
      void drawEdl();
    } else {
      const engine = engineRef.current;
      if (!engine) return;
      const draw = async () => {
        await engine.preloadVideos(effectiveRenderProject.script.scenes);
        if (cancelled) return;
        await engine.renderFrameAt(effectiveRenderProject, currentTime);
      };
      void draw();
    }

    return () => {
      cancelled = true;
    };
  }, [activeEdl, currentTime, edlRenderMode, effectiveRenderProject, resolvedEdlMedia]);

  const togglePlayRef = useRef(togglePlay);
  togglePlayRef.current = togglePlay;

  useEffect(() => {
    const handler = () => togglePlayRef.current();
    window.addEventListener(PLAY_PAUSE_EVENT, handler);
    return () => window.removeEventListener(PLAY_PAUSE_EVENT, handler);
  }, []);

  const handleSeek = (e: React.ChangeEvent<HTMLInputElement>) => {
    seekTo(parseFloat(e.target.value), true);
  };

  const formatTime = (secs: number) => {
    const m = Math.floor(secs / 60);
    const s = Math.floor(secs % 60);
    return `${m}:${s < 10 ? '0' : ''}${s}`;
  };

  const audioStatusText =
    audioState === 'error'
      ? `Audio no disponible: ${audioError ?? 'error desconocido'}`
      : audioState === 'loading'
        ? 'Preparando la mezcla de audio...'
        : audioState === 'empty'
          ? 'Sin audio asignado: la vista previa es muda.'
          : `Audio: ${audioLabel} · ${audioPlaying ? `sonando desde ${formatTime(audioOffset)}` : isMuted ? 'silenciado' : 'en pausa'}`;

  const displayWidth = activeEdl
    ? activeEdl.sequence.canvas.width
    : project.settings.resolution.width;
  const displayHeight = activeEdl
    ? activeEdl.sequence.canvas.height
    : project.settings.resolution.height;
  const displayFpsLabel = activeEdl
    ? formatRationalFpsLabel(activeEdl.sequence.fps, activeEdl.sequence.fpsRational)
    : formatRationalFpsLabel(project.settings.fps, project.settings.fpsRational);

  return (
    <div className="flex flex-col items-center bg-slate-900 border border-slate-800 rounded-xl overflow-hidden shadow-2xl p-4 w-full">
      {/* Canvas Viewport */}
      <div className="relative w-full aspect-video bg-slate-950 rounded-lg overflow-hidden flex items-center justify-center border border-slate-800">
        <canvas
          ref={canvasRef}
          width={displayWidth}
          height={displayHeight}
          className="w-full h-full object-contain"
        />
      </div>

      {/* Control Bar */}
      <div className="w-full mt-4 flex flex-col gap-2">
        {/* Scrubber timeline */}
        <div className="flex items-center gap-3">
          <span className="text-xs text-slate-400 font-mono tabular-nums w-10 text-right">
            {formatTime(currentTime)}
          </span>
          <input
            type="range"
            min="0"
            max={totalDuration}
            step="0.05"
            value={Math.min(currentTime, totalDuration)}
            onChange={handleSeek}
            aria-label="Posición del video"
            className="w-full h-1.5 bg-slate-700 rounded-lg appearance-none cursor-pointer accent-indigo-500"
          />
          <span className="text-xs text-slate-400 font-mono tabular-nums w-10">
            {formatTime(totalDuration)}
          </span>
        </div>

        {/* Action Buttons */}
        <div className="flex flex-wrap items-center justify-between gap-2 mt-1">
          <div className="flex items-center gap-2">
            <button
              onClick={togglePlay}
              data-testid="play-toggle"
              data-playing={isPlaying ? 'true' : 'false'}
              className="min-h-[44px] min-w-[44px] p-2.5 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg transition-colors flex items-center justify-center"
              title={`${isPlaying ? 'Pausar' : 'Reproducir'} (Espacio)`}
              aria-label={isPlaying ? 'Pausar' : 'Reproducir'}
            >
              {isPlaying ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4 fill-white" />}
            </button>
            <button
              onClick={() => {
                if (isPlayingRef.current) {
                  isPlayingRef.current = false;
                  setIsPlaying(false);
                  onPlayingChangeRef.current?.(false);
                }
                audioEngine.stop();
                setAudioPlaying(false);
                seekTo(0, true);
              }}
              className="min-h-[44px] min-w-[44px] p-2.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-lg transition-colors flex items-center justify-center"
              title="Reiniciar"
              aria-label="Reiniciar"
            >
              <RotateCcw className="w-4 h-4" />
            </button>
            <button
              onClick={() => setIsMuted((value) => !value)}
              className={`min-h-[44px] min-w-[44px] p-2.5 rounded-lg transition-colors flex items-center justify-center ${
                isMuted
                  ? 'bg-amber-500/20 text-amber-300 hover:bg-amber-500/30'
                  : 'bg-slate-800 hover:bg-slate-700 text-slate-300'
              }`}
              title={isMuted ? 'Activar sonido' : 'Silenciar'}
              aria-label={isMuted ? 'Activar sonido' : 'Silenciar'}
              aria-pressed={isMuted}
            >
              {isMuted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
            </button>
          </div>

          <div className="text-xs text-slate-400 font-mono tabular-nums flex items-center gap-2">
            <span>
              {displayWidth}×{displayHeight}
            </span>
            <span aria-hidden="true">·</span>
            <span>{displayFpsLabel}</span>
          </div>
        </div>

        {/* Estado real del audio de la vista previa */}
        <p
          data-testid="preview-audio-status"
          data-audio-state={audioState}
          data-audio-playing={audioPlaying ? 'true' : 'false'}
          data-audio-offset={audioOffset.toFixed(3)}
          data-audio-muted={isMuted ? 'true' : 'false'}
          className={`text-xs ${
            audioState === 'error' ? 'text-rose-300' : audioState === 'empty' ? 'text-slate-500' : 'text-slate-400'
          }`}
        >
          {audioStatusText}
        </p>

        {activeEdl && missingEdlMedia.length > 0 && (
          <p
            data-testid="preview-edl-missing-notice"
            className="text-xs text-amber-300 bg-amber-950/40 border border-amber-800/60 rounded-lg px-3 py-2"
          >
            Recursos no disponibles en EDL ({missingEdlMedia.length}):{' '}
            {missingEdlMedia.map((m) => m.name).join(', ')}. No se muestran archivos ficticios.
          </p>
        )}
      </div>
    </div>
  );
};
