// ProductionStudio Component (Interactive Multi-track Timeline Editor + Unified Audio Mixer)
// Real interactive editing: Reorder/Move, Rational-Timebase Trim In/Out, Split, Duplicate, Delete,
// Safe Media Import/Replace/Delete, V2 Text Overlays, Synced Scene Subtitles, Transform & Framing,
// Color/Filter Presets, Full Transitions & Speed, Persistent Undo/Redo with Shortcuts, and P0 4-Bus Audio Mixer.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  EasingCurve,
  KeyframeProperty,
  MediaAsset,
  Project,
  Scene,
  SubtitleAnimation,
  TimelineClip,
  TransitionType,
} from '../types';
import { AudioMeterMetrics } from '../types/audio';
import {
  TimelineEngine,
  UndoRedoManager,
  rehydrateProjectSnapshotBlobs,
} from '../services/timeline/timelineEngine';
import { VideoPlayer } from '../components/VideoPlayer';
import { audioRecorder } from '../services/audio/AudioRecorder';
import { audioMixer } from '../services/audio/AudioMixer';
import { audioEngine } from '../services/audio/AudioEngine';
import { AudioPersistence } from '../services/audio/AudioPersistence';
import { VIDEO_AUDIO_TRACK_ID } from '../engine/audioTrack';
import {
  deleteMediaAssetBlob,
  getHistoryFromStorage,
  getMediaAssetBlob,
  saveHistoryToStorage,
} from '../services/storage/db';
import { MediaImporter } from '../services/media/mediaImporter';
import { formatRationalFpsLabel } from '../services/guided/guidedProduction';
import { matchShortcut } from '../engine/shortcuts';
import {
  ArrowLeft,
  ArrowRight,
  ArrowRightLeft,
  Copy,
  Download,
  Eye,
  EyeOff,
  Film,
  Layers,
  Lock,
  Mic,
  Music,
  Palette,
  Pause,
  Play,
  Plus,
  Redo2,
  RotateCcw,
  Scissors,
  Square,
  Subtitles,
  Trash2,
  Type,
  Undo2,
  Unlock,
  Upload,
  Volume2,
  VolumeX,
} from 'lucide-react';

interface ProductionStudioProps {
  project: Project;
  onUpdateProject: (updated: Project) => void;
  onRequestExportModal?: () => void;
}

type ProductionCategory =
  | 'medios'
  | 'audio'
  | 'texto'
  | 'subtitulos'
  | 'transformar'
  | 'color'
  | 'transiciones';

type FilterPresetValue = NonNullable<TimelineClip['filterPreset']>;

const FILTER_PRESETS: Array<{ id: FilterPresetValue; label: string; hint: string }> = [
  { id: 'none', label: 'Neutro', hint: 'Sin filtro aplicado' },
  { id: 'cinematic', label: 'Cinematográfico', hint: 'Contraste y saturación sutil' },
  { id: 'documentary-warm', label: 'Documental Cálido', hint: 'Tono cálido suave' },
  { id: 'noir', label: 'Noir (B/N)', hint: 'Escala de grises' },
  { id: 'vintage', label: 'Vintage', hint: 'Sepia clásico suave' },
  { id: 'vivid', label: 'Vívido', hint: 'Colores intensos' },
];

const TRANSITION_OPTIONS: Array<{ id: TransitionType; label: string }> = [
  { id: 'cut', label: 'Corte Directo' },
  { id: 'fade', label: 'Fundido (Fade)' },
  { id: 'crossfade', label: 'Disolvencia Cruzada' },
  { id: 'fade-to-black', label: 'Fundido a Negro' },
  { id: 'fade-from-black', label: 'Desde Negro' },
  { id: 'slide-left', label: 'Deslizar Izquierda' },
  { id: 'slide-right', label: 'Deslizar Derecha' },
  { id: 'slide-up', label: 'Deslizar Arriba' },
  { id: 'slide-down', label: 'Deslizar Abajo' },
  { id: 'wipe-left', label: 'Barrido Izquierda' },
  { id: 'wipe-right', label: 'Barrido Derecha' },
  { id: 'zoom-in', label: 'Zoom In' },
  { id: 'zoom-out', label: 'Zoom Out' },
];

const CAMERA_MOTIONS: Array<{ id: Scene['cameraMotion']; label: string }> = [
  { id: 'Static', label: 'Estática' },
  { id: 'Zoom In', label: 'Zoom In' },
  { id: 'Zoom Out', label: 'Zoom Out' },
  { id: 'Pan Left', label: 'Paneo Izquierda' },
  { id: 'Pan Right', label: 'Paneo Derecha' },
];

function dbToPercent(db: number): number {
  if (!Number.isFinite(db) || db <= -60) return 0;
  return Math.max(0, Math.min(100, ((db + 60) / 60) * 100));
}

function formatRecordingTimer(ms: number): string {
  const secs = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return `${m}:${s < 10 ? '0' : ''}${s}`;
}

async function hydrateHistoryStacksWithStoredBlobs(
  snapshots: Project[],
  liveAssets: MediaAsset[]
): Promise<Project[]> {
  const missingIds = new Set<string>();
  const liveById = new Map(liveAssets.map((a) => [a.id, a]));
  for (const snap of snapshots) {
    for (const asset of snap.mediaAssets || []) {
      if (!asset.fileBlob && !liveById.get(asset.id)?.fileBlob) {
        missingIds.add(asset.id);
      }
    }
  }
  const extraAssets: MediaAsset[] = [];
  await Promise.all(
    Array.from(missingIds).map(async (id) => {
      try {
        const stored = await getMediaAssetBlob(id);
        if (stored?.fileBlob) extraAssets.push(stored);
      } catch {
        // Ignore single missing DB blob
      }
    })
  );
  const combinedFallback = [...liveAssets, ...extraAssets];
  return snapshots.map((snap) => rehydrateProjectSnapshotBlobs(snap, combinedFallback));
}

export const ProductionStudio: React.FC<ProductionStudioProps> = ({
  project,
  onUpdateProject,
  onRequestExportModal,
}) => {
  const [activeCategory, setActiveCategory] = useState<ProductionCategory>('medios');
  const [timelineZoom, setTimelineZoom] = useState<number>(1);
  const [playheadMs, setPlayheadMs] = useState<number>(0);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [seekRequest, setSeekRequest] = useState<{ ms: number; seq: number }>({ ms: 0, seq: 0 });
  const [togglePlaySeq, setTogglePlaySeq] = useState<number>(0);

  const [selectedClipId, setSelectedClipId] = useState<string | null>(null);
  const [selectedTrackId, setSelectedTrackId] = useState<string>('track-v1');
  const [, setMixerRevision] = useState<number>(0);

  // Media Import & Feedback state
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [isImportingMedia, setIsImportingMedia] = useState<boolean>(false);
  const [mediaNotice, setMediaNotice] = useState<string | null>(null);
  const [mediaError, setMediaError] = useState<string | null>(null);

  // Subtitle Draft & Scene Selection state
  const [subtitleSceneId, setSubtitleSceneId] = useState<string>('');
  const [newCueText, setNewCueText] = useState<string>('');
  const [newCueAnimation, setNewCueAnimation] = useState<SubtitleAnimation>('Fade');

  // Duration Draft for active clip numeric editor
  const [durationDraftSec, setDurationDraftSec] = useState<string>('');

  // Voice Recorder state
  const [isRecording, setIsRecording] = useState<boolean>(() => audioRecorder.isRecordingActive());
  const [recordingMs, setRecordingMs] = useState<number>(0);
  const [audioNotice, setAudioNotice] = useState<string | null>(null);
  const [audioError, setAudioError] = useState<string | null>(null);

  // Real-time Master Peak/RMS meter
  const [liveMeter, setLiveMeter] = useState<AudioMeterMetrics>({
    peak: 0,
    peakDb: -140,
    rms: 0,
    rmsDb: -140,
    clipped: false,
  });

  // Undo/Redo History Manager Reference & Slider Transaction Buffer
  const historyRef = useRef<UndoRedoManager>(new UndoRedoManager(30));
  const [, setHistoryRevision] = useState<number>(0);
  const sliderBaseProjectRef = useRef<Project | null>(null);
  const sliderCommitTimerRef = useRef<number | null>(null);

  const initializedProject = useMemo(() => TimelineEngine.ensureTimeline(project), [project]);
  const latestProjectRef = useRef<Project>(initializedProject);
  latestProjectRef.current = initializedProject;

  const tracks = initializedProject.timeline?.tracks || [];
  const activeTrack = tracks.find((t) => t.id === selectedTrackId) || tracks[0];
  const activeClip = activeTrack?.clips.find((c) => c.id === selectedClipId) || activeTrack?.clips[0];
  const activeClipIndex = activeTrack && activeClip
    ? activeTrack.clips.findIndex((c) => c.id === activeClip.id)
    : -1;

  const scenes = initializedProject.script?.scenes || [];
  const frameStepMs = TimelineEngine.getFrameStepMs(initializedProject);
  const fpsLabel = formatRationalFpsLabel(
    initializedProject.settings.fps,
    initializedProject.settings.fpsRational
  );

  // Sync duration draft whenever active clip or duration changes
  useEffect(() => {
    if (activeClip) {
      setDurationDraftSec((activeClip.durationMs / 1000).toFixed(2));
    } else {
      setDurationDraftSec('');
    }
  }, [activeClip?.id, activeClip?.durationMs]);

  // Keep subtitleSceneId aligned with selected V1 clip or available scene
  useEffect(() => {
    if (activeClip?.sceneId && scenes.some((s) => s.id === activeClip.sceneId)) {
      setSubtitleSceneId(activeClip.sceneId);
    } else if (!scenes.some((s) => s.id === subtitleSceneId) && scenes.length > 0) {
      setSubtitleSceneId(scenes[0].id);
    }
  }, [activeClip?.sceneId, scenes, subtitleSceneId]);

  // Total project duration in ms
  const totalDurationMs = tracks.reduce((max, track) => {
    const trackEnd = track.clips.reduce((tMax, c) => Math.max(tMax, c.startMs + c.durationMs), 0);
    return Math.max(max, trackEnd);
  }, 0);

  // Subscribe to unified AudioMixer updates
  useEffect(() => {
    return audioMixer.subscribe(() => setMixerRevision((v) => v + 1));
  }, []);

  // Subscribe to AudioRecorder updates
  useEffect(() => {
    audioRecorder.setOnUpdate((session) => {
      setIsRecording(session.isRecording);
      setRecordingMs(session.durationMs);
      if (session.errorMessage) {
        setAudioError(session.errorMessage);
      }
    });
  }, []);

  // Live Peak/RMS telemetry loop while playing
  useEffect(() => {
    if (!isPlaying) {
      const prepared = audioEngine.getPreparedMeters()?.master;
      if (prepared) {
        setLiveMeter(prepared);
      } else {
        setLiveMeter({ peak: 0, peakDb: -140, rms: 0, rmsDb: -140, clipped: false });
      }
      return;
    }

    let frameId = 0;
    const poll = () => {
      const meters = audioEngine.getLiveMeterLevels();
      setLiveMeter(meters);
      frameId = requestAnimationFrame(poll);
    };
    frameId = requestAnimationFrame(poll);
    return () => cancelAnimationFrame(frameId);
  }, [isPlaying, initializedProject]);

  const appliedEdlTimestamp = project.guidedProduction?.lastAppliedEdl?.appliedAt ?? 0;

  useEffect(() => {
    let cancelled = false;
    getHistoryFromStorage(project.id)
      .then(async (stored) => {
        if (cancelled) return;
        if (stored) {
          const liveAssets = latestProjectRef.current.mediaAssets || [];
          const [hydratedPast, hydratedFuture] = await Promise.all([
            hydrateHistoryStacksWithStoredBlobs(stored.past, liveAssets),
            hydrateHistoryStacksWithStoredBlobs(stored.future, liveAssets),
          ]);
          if (cancelled) return;
          historyRef.current.hydrateFromHistory(hydratedPast, hydratedFuture);
        } else {
          historyRef.current.clear();
        }
        setHistoryRevision((v) => v + 1);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [project.id, appliedEdlTimestamp]);

  const clearPendingSliderTimer = useCallback(() => {
    if (sliderCommitTimerRef.current !== null) {
      window.clearTimeout(sliderCommitTimerRef.current);
      sliderCommitTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => clearPendingSliderTimer();
  }, [clearPendingSliderTimer]);

  const commitSliderTransaction = useCallback(() => {
    clearPendingSliderTimer();
    const baseState = sliderBaseProjectRef.current;
    if (!baseState) return;
    sliderBaseProjectRef.current = null;
    const currentState = latestProjectRef.current;
    if (baseState === currentState) return;
    historyRef.current.pushState(baseState);
    setHistoryRevision((v) => v + 1);
    void saveHistoryToStorage(
      currentState.id,
      historyRef.current.exportHistoryStacks(currentState)
    ).catch(() => undefined);
  }, [clearPendingSliderTimer]);

  const beginSliderTransaction = useCallback(() => {
    clearPendingSliderTimer();
    if (!sliderBaseProjectRef.current) {
      sliderBaseProjectRef.current = latestProjectRef.current;
    }
  }, [clearPendingSliderTimer]);

  const previewSliderUpdate = useCallback(
    (nextProject: Project) => {
      if (!sliderBaseProjectRef.current) {
        sliderBaseProjectRef.current = latestProjectRef.current;
      }
      onUpdateProject(nextProject);
      clearPendingSliderTimer();
      sliderCommitTimerRef.current = window.setTimeout(() => {
        commitSliderTransaction();
      }, 400);
    },
    [clearPendingSliderTimer, commitSliderTransaction, onUpdateProject]
  );

  const applyChangeWithHistory = useCallback(
    (newProject: Project) => {
      commitSliderTransaction();
      historyRef.current.pushState(latestProjectRef.current);
      setHistoryRevision((v) => v + 1);
      void saveHistoryToStorage(
        newProject.id,
        historyRef.current.exportHistoryStacks(newProject)
      ).catch(() => undefined);
      onUpdateProject(newProject);
    },
    [commitSliderTransaction, onUpdateProject]
  );

  const handleUndo = useCallback(() => {
    commitSliderTransaction();
    if (!historyRef.current.canUndo()) return;
    const previous = historyRef.current.undo(latestProjectRef.current);
    if (previous) {
      const rehydrated = TimelineEngine.ensureTimeline(
        rehydrateProjectSnapshotBlobs(previous, latestProjectRef.current.mediaAssets)
      );
      audioMixer.syncFromProject(rehydrated);
      setHistoryRevision((v) => v + 1);
      void saveHistoryToStorage(
        rehydrated.id,
        historyRef.current.exportHistoryStacks(rehydrated)
      ).catch(() => undefined);
      onUpdateProject(rehydrated);
    }
  }, [commitSliderTransaction, onUpdateProject]);

  const handleRedo = useCallback(() => {
    commitSliderTransaction();
    if (!historyRef.current.canRedo()) return;
    const next = historyRef.current.redo(latestProjectRef.current);
    if (next) {
      const rehydrated = TimelineEngine.ensureTimeline(
        rehydrateProjectSnapshotBlobs(next, latestProjectRef.current.mediaAssets)
      );
      audioMixer.syncFromProject(rehydrated);
      setHistoryRevision((v) => v + 1);
      void saveHistoryToStorage(
        rehydrated.id,
        historyRef.current.exportHistoryStacks(rehydrated)
      ).catch(() => undefined);
      onUpdateProject(rehydrated);
    }
  }, [commitSliderTransaction, onUpdateProject]);

  // Keyboard shortcuts for Undo / Redo (Ctrl+Z, Ctrl+Y, Cmd+Shift+Z)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const action = matchShortcut(e, e.target);
      if (action === 'undo') {
        e.preventDefault();
        handleUndo();
      } else if (action === 'redo') {
        e.preventDefault();
        handleRedo();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleUndo, handleRedo]);

  const seekPlayhead = (targetMs: number) => {
    const bounded = Math.max(0, Math.min(Math.max(1000, totalDurationMs), Math.round(targetMs)));
    setPlayheadMs(bounded);
    setSeekRequest((prev) => ({ ms: bounded, seq: prev.seq + 1 }));
  };

  // Timeline Clip Operations (P0)
  const isSequentialV1 = selectedTrackId === 'track-v1';

  const handleMoveRelative = (direction: -1 | 1) => {
    if (!activeClip || !selectedTrackId) return;
    const moved = TimelineEngine.moveClipRelative(
      initializedProject,
      selectedTrackId,
      activeClip.id,
      direction,
      1000
    );
    if (moved !== initializedProject) {
      applyChangeWithHistory(moved);
      const updatedTrack = moved.timeline?.tracks.find((t) => t.id === selectedTrackId);
      const updatedClip = updatedTrack?.clips.find((c) => c.id === activeClip.id);
      if (updatedClip) seekPlayhead(updatedClip.startMs);
    }
  };

  const handleSplit = () => {
    if (!activeClip || !selectedTrackId) return;
    const splitProject = TimelineEngine.splitClipAtPlayhead(
      initializedProject,
      selectedTrackId,
      activeClip.id,
      playheadMs
    );
    applyChangeWithHistory(splitProject);
  };

  const handleDuplicate = () => {
    if (!activeClip || !selectedTrackId) return;
    const duplicated = TimelineEngine.duplicateClip(
      initializedProject,
      selectedTrackId,
      activeClip.id
    );
    applyChangeWithHistory(duplicated);
  };

  const handleDelete = () => {
    if (!activeClip || !selectedTrackId) return;
    const deleted = TimelineEngine.deleteClip(
      initializedProject,
      selectedTrackId,
      activeClip.id
    );
    applyChangeWithHistory(deleted);
    setSelectedClipId(null);
  };

  const handleTrimIn = (deltaMs: number) => {
    if (!activeClip || !selectedTrackId) return;
    const trimmed = TimelineEngine.trimClipIn(
      initializedProject,
      selectedTrackId,
      activeClip.id,
      deltaMs,
      { rippleSequence: isSequentialV1, minDurationMs: 500 }
    );
    applyChangeWithHistory(trimmed);
  };

  const handleTrimOut = (deltaMs: number) => {
    if (!activeClip || !selectedTrackId) return;
    const candidateMs = Math.max(500, activeClip.durationMs + deltaMs);
    const snappedMs = Math.max(500, TimelineEngine.snapMsToTimebase(candidateMs, initializedProject, 1));
    const trimmed = TimelineEngine.trimClipOut(
      initializedProject,
      selectedTrackId,
      activeClip.id,
      snappedMs,
      { rippleSequence: isSequentialV1, minDurationMs: 500 }
    );
    applyChangeWithHistory(trimmed);
  };

  const handleApplyNumericDuration = () => {
    if (!activeClip || !selectedTrackId) return;
    const parsedSec = parseFloat(durationDraftSec);
    if (!Number.isFinite(parsedSec) || parsedSec <= 0) {
      setDurationDraftSec((activeClip.durationMs / 1000).toFixed(2));
      return;
    }
    const targetMs = Math.max(500, TimelineEngine.snapMsToTimebase(parsedSec * 1000, initializedProject, 1));
    const trimmed = TimelineEngine.trimClipOut(
      initializedProject,
      selectedTrackId,
      activeClip.id,
      targetMs,
      { rippleSequence: isSequentialV1, minDurationMs: 500 }
    );
    applyChangeWithHistory(trimmed);
  };

  // Track toggles (all undoable)
  const handleToggleLock = (trackId: string) => {
    applyChangeWithHistory(TimelineEngine.toggleTrackLock(initializedProject, trackId));
  };

  const handleToggleVisibility = (trackId: string) => {
    applyChangeWithHistory(TimelineEngine.toggleTrackVisibility(initializedProject, trackId));
  };

  const handleToggleMute = (trackId: string) => {
    const currentTrack = tracks.find((t) => t.id === trackId);
    const nextMuted = !(currentTrack?.isMuted ?? false);
    audioMixer.setTrackMute(trackId, nextMuted);
    const toggled = TimelineEngine.toggleTrackMute(initializedProject, trackId);
    applyChangeWithHistory(audioMixer.applyToProject(toggled));
  };

  // Unified Audio Mixer commit helpers
  const commitMixerImmediate = () => {
    applyChangeWithHistory(audioMixer.applyToProject(initializedProject));
  };

  const previewMixerSlider = () => {
    previewSliderUpdate(audioMixer.applyToProject(latestProjectRef.current));
  };

  const buildClipPatchedProject = (
    baseProject: Project,
    trackId: string,
    clipId: string,
    patch: Partial<TimelineClip>,
    syncScenes: boolean = true
  ): Project => {
    const ensured = TimelineEngine.ensureTimeline(baseProject);
    const updatedTracks = ensured.timeline!.tracks.map((t) => {
      if (t.id !== trackId) return t;
      return {
        ...t,
        clips: t.clips.map((c) => (c.id === clipId ? { ...c, ...patch } : c)),
      };
    });
    const next = {
      ...ensured,
      timeline: { ...ensured.timeline!, tracks: updatedTracks },
    };
    return syncScenes ? TimelineEngine.syncScenesFromTimeline(next) : next;
  };

  const updateActiveClip = (patch: Partial<TimelineClip>, syncScenes = true) => {
    if (!activeClip || !selectedTrackId) return;
    applyChangeWithHistory(
      buildClipPatchedProject(initializedProject, selectedTrackId, activeClip.id, patch, syncScenes)
    );
  };

  const previewActiveClipSlider = (patch: Partial<TimelineClip>, syncScenes = true) => {
    if (!activeClip || !selectedTrackId) return;
    previewSliderUpdate(
      buildClipPatchedProject(latestProjectRef.current, selectedTrackId, activeClip.id, patch, syncScenes)
    );
  };

  // Inline Media Import & Safe Operations
  const handleImportMediaFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    setIsImportingMedia(true);
    setMediaError(null);
    setMediaNotice(null);
    try {
      const existingAssets = initializedProject.mediaAssets || [];
      const res = await MediaImporter.importMultipleFiles(fileList, existingAssets);
      if (res.imported.length > 0) {
        applyChangeWithHistory({
          ...initializedProject,
          mediaAssets: [...existingAssets, ...res.imported],
        });
        setMediaNotice(
          `${res.imported.length} recurso(s) importado(s)${
            res.duplicatesCount > 0 ? ` (${res.duplicatesCount} duplicado(s) omitido(s))` : ''
          }.`
        );
      } else if (res.duplicatesCount > 0) {
        setMediaNotice(`${res.duplicatesCount} archivo(s) ya estaban en la biblioteca.`);
      }
      if (res.errors.length > 0) {
        setMediaError(res.errors[0]);
      }
    } catch (err) {
      setMediaError(err instanceof Error ? err.message : 'No se pudieron importar los archivos.');
    } finally {
      setIsImportingMedia(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleAssignAssetToActiveClip = (asset: MediaAsset) => {
    setMediaError(null);
    setMediaNotice(null);
    if (!activeClip || !selectedTrackId) {
      setMediaError('Selecciona primero un clip en el timeline para reemplazar su recurso.');
      return;
    }
    const replaced = TimelineEngine.replaceClipMediaAsset(
      initializedProject,
      selectedTrackId,
      activeClip.id,
      asset
    );
    if (replaced === initializedProject) {
      setMediaError(
        `No se puede asignar un archivo de tipo "${asset.type}" a la pista "${activeTrack?.name ?? selectedTrackId}".`
      );
      return;
    }
    applyChangeWithHistory(replaced);
    setMediaNotice(`"${asset.name}" asignado al clip "${activeClip.name}".`);
  };

  const handleSafeDeleteAsset = async (asset: MediaAsset) => {
    setMediaError(null);
    setMediaNotice(null);
    const res = TimelineEngine.deleteAssetSafelyFromProject(initializedProject, asset.id);
    if (!res.success) {
      setMediaError(
        `No se puede eliminar "${asset.name}": está en uso en ${res.usageCount} clip(s) o escena(s).`
      );
      return;
    }
    applyChangeWithHistory(res.project);
    await deleteMediaAssetBlob(asset.id).catch(() => undefined);
    setMediaNotice(`Recurso "${asset.name}" eliminado de forma segura.`);
  };

  const handleToggleVoiceRecording = async () => {
    setAudioError(null);
    setAudioNotice(null);
    try {
      if (audioRecorder.isRecordingActive()) {
        const { blob, asset } = await audioRecorder.stopRecording(
          `Locución: ${activeClip?.name || 'Escena'}`
        );

        let exactDurationSeconds = asset.durationSeconds ?? 1;
        try {
          const ctx = audioEngine.getContext() ?? (await audioEngine.initContext());
          const ab = await blob.arrayBuffer();
          const decoded = await ctx.decodeAudioData(ab);
          if (decoded.duration > 0 && Number.isFinite(decoded.duration)) {
            exactDurationSeconds = Number(decoded.duration.toFixed(3));
          }
        } catch {
          // Keep timer duration fallback if browser decoder is unavailable
        }

        const finalAsset = {
          ...asset,
          durationSeconds: Math.max(0.25, exactDurationSeconds),
        };
        await AudioPersistence.saveAudioAsset(finalAsset);

        const projectWithAsset: Project = {
          ...initializedProject,
          mediaAssets: [...(initializedProject.mediaAssets || []), finalAsset],
        };
        const withClip = TimelineEngine.insertMediaAssetAsClip(
          projectWithAsset,
          finalAsset,
          'track-a1',
          playheadMs
        );
        audioEngine.invalidateCache();
        applyChangeWithHistory(withClip);
        setSelectedTrackId('track-a1');
        setAudioNotice(
          `Grabación "${finalAsset.name}" (${finalAsset.durationSeconds?.toFixed(1)}s) guardada en Pista A1.`
        );
      } else {
        await audioRecorder.startRecording();
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Error con el micrófono';
      setAudioError(msg);
    }
  };

  // Subtitle helpers
  const activeSubtitleScene =
    scenes.find((s) => s.id === subtitleSceneId) || scenes[0];
  const activeSceneCues = useMemo(() => {
    if (!activeSubtitleScene) return [];
    return (activeSubtitleScene.subtitles ?? []).map((entry) =>
      typeof entry === 'string'
        ? { text: entry, startSeconds: 0, durationSeconds: Math.max(1, activeSubtitleScene.durationSeconds), animation: 'Fade' as SubtitleAnimation }
        : {
            text: entry.text,
            startSeconds: entry.startSeconds ?? 0,
            durationSeconds: entry.durationSeconds ?? 2,
            animation: (entry.animation ?? 'Fade') as SubtitleAnimation,
          }
    );
  }, [activeSubtitleScene]);

  const activeSceneStartMs = useMemo(() => {
    if (!activeSubtitleScene) return 0;
    const v1Clip = tracks.find((t) => t.id === 'track-v1')?.clips.find((c) => c.sceneId === activeSubtitleScene.id);
    return v1Clip?.startMs ?? 0;
  }, [activeSubtitleScene, tracks]);

  // Text V2 clips list
  const v2Track = tracks.find((t) => t.id === 'track-v2');
  const v2TextClips = (v2Track?.clips || []).filter((c) => c.type === 'text');
  const t1Track = tracks.find((t) => t.id === 'track-t1');

  const mixerBuses = audioMixer.getAllTrackConfigs();
  const masterVolume = audioMixer.getMasterVolume();
  const duckingEnabled = audioMixer.isDuckingEnabled();
  const duckLevel = audioMixer.getDuckLevel();
  const preparedMeters = audioEngine.getPreparedMeters();

  const categories: Array<{ id: ProductionCategory; label: string; icon: React.ComponentType<{ className?: string }> }> = [
    { id: 'medios', label: 'Medios', icon: Film },
    { id: 'audio', label: 'Audio', icon: Music },
    { id: 'texto', label: 'Texto', icon: Type },
    { id: 'subtitulos', label: 'Subtítulos', icon: Subtitles },
    { id: 'transformar', label: 'Encuadre', icon: Layers },
    { id: 'color', label: 'Color', icon: Palette },
    { id: 'transiciones', label: 'Transiciones', icon: ArrowRightLeft },
  ];

  const canEditClipAudio = Boolean(
    activeClip &&
      (activeClip.type === 'audio' ||
        activeClip.type === 'video' ||
        activeTrack?.type === 'audio' ||
        activeTrack?.type === 'video')
  );

  const canEditVisualClip = Boolean(
    activeClip &&
      (activeClip.type === 'image' ||
        activeClip.type === 'video' ||
        activeClip.type === 'text' ||
        activeTrack?.type === 'video')
  );

  const linkedV1Scene =
    activeClip?.sceneId ? scenes.find((s) => s.id === activeClip.sceneId) : undefined;

  const canMoveBackward =
    Boolean(activeClip) &&
    (isSequentialV1 ? activeClipIndex > 0 : (activeClip?.startMs ?? 0) > 0);
  const canMoveForward =
    Boolean(activeClip) &&
    (isSequentialV1
      ? activeClipIndex >= 0 && activeClipIndex < (activeTrack?.clips.length ?? 0) - 1
      : true);

  return (
    <div className="space-y-4">
      {/* Top Controls Bar */}
      <div className="bg-slate-900 border border-slate-800 rounded-xl p-3 flex flex-wrap items-center justify-between gap-3 shadow-sm">
        <div className="flex items-center gap-2.5">
          <div className="p-2 bg-indigo-600 rounded-lg text-white shrink-0">
            <Film className="w-4 h-4" />
          </div>
          <div>
            <h2 className="text-sm font-bold text-slate-100 flex items-center gap-2 flex-wrap">
              <span>Modo Editor</span>
              <span className="text-[10px] font-mono px-1.5 py-0.5 bg-indigo-950 text-indigo-300 border border-indigo-800/60 rounded">
                {fpsLabel} · {(totalDurationMs / 1000).toFixed(1)}s
              </span>
            </h2>
            <p className="text-[11px] text-slate-400">
              Revisa escenas, ajusta tiempos, texto, audio y color antes de exportar.
            </p>
          </div>
        </div>

        {/* Undo, Redo, Export Modal */}
        <div className="flex items-center gap-2">
          <div className="flex items-center bg-slate-950 border border-slate-800 rounded-lg p-0.5 text-xs">
            <button
              type="button"
              onClick={handleUndo}
              disabled={!historyRef.current.canUndo()}
              data-testid="editor-undo-btn"
              className="min-h-[38px] px-2.5 flex items-center gap-1 text-slate-200 hover:text-white disabled:opacity-30 disabled:hover:text-slate-300 transition-colors rounded"
              title="Deshacer cambio (Ctrl+Z)"
            >
              <Undo2 className="w-4 h-4" />
              <span className="hidden sm:inline text-[11px]">Deshacer</span>
            </button>
            <button
              type="button"
              onClick={handleRedo}
              disabled={!historyRef.current.canRedo()}
              data-testid="editor-redo-btn"
              className="min-h-[38px] px-2.5 flex items-center gap-1 text-slate-200 hover:text-white disabled:opacity-30 disabled:hover:text-slate-300 transition-colors rounded"
              title="Rehacer cambio (Ctrl+Y)"
            >
              <Redo2 className="w-4 h-4" />
              <span className="hidden sm:inline text-[11px]">Rehacer</span>
            </button>
          </div>

          {onRequestExportModal && (
            <button
              type="button"
              onClick={onRequestExportModal}
              className="min-h-[40px] flex items-center gap-1.5 px-3.5 py-2 bg-gradient-to-r from-indigo-600 to-indigo-500 hover:from-indigo-500 hover:to-indigo-400 text-white rounded-lg text-xs font-semibold shadow-md transition-all"
            >
              <Download className="w-4 h-4" />
              <span>Exportar vídeo</span>
            </button>
          )}
        </div>
      </div>

      {/* Main Studio Workspace: Monitor & Timeline (Left) + Inspector Tools (Right) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Left Column: Canvas Monitor + Timeline */}
        <div className="lg:col-span-7 space-y-3">
          <div className="bg-slate-950 border border-slate-800 rounded-xl p-3 space-y-2.5 shadow-lg">
            <div className="flex items-center justify-between border-b border-slate-800 pb-2 text-xs">
              <span className="font-mono text-slate-300 font-semibold uppercase tracking-wider flex items-center gap-2">
                <span
                  className={`w-2 h-2 rounded-full ${
                    isPlaying ? 'bg-emerald-400 animate-pulse' : 'bg-emerald-500'
                  }`}
                />
                Vista Previa Real (Canvas 2D)
              </span>
              <span className="text-slate-400 font-mono text-[11px]">
                {(playheadMs / 1000).toFixed(2)}s / {(totalDurationMs / 1000).toFixed(2)}s
              </span>
            </div>

            <VideoPlayer
              project={initializedProject}
              externalSeekMs={seekRequest.ms}
              externalSeekSeq={seekRequest.seq}
              externalTogglePlaySeq={togglePlaySeq}
              onPlayheadChange={setPlayheadMs}
              onPlayingChange={setIsPlaying}
            />
          </div>

          {/* Interactive Multi-track Timeline Panel */}
          <div className="bg-slate-900 border border-slate-800 rounded-xl p-3 space-y-3 shadow-sm">
            {/* Primary Transport & Clip Toolbar */}
            <div className="flex items-center justify-between border-b border-slate-800 pb-2.5 text-xs gap-2 flex-wrap">
              <div className="flex items-center gap-1.5 flex-wrap">
                <button
                  type="button"
                  onClick={() => setTogglePlaySeq((s) => s + 1)}
                  data-testid="timeline-play-toggle"
                  className="min-h-[40px] flex items-center gap-1.5 px-3 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg text-xs font-semibold transition-colors"
                >
                  {isPlaying ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
                  <span>{isPlaying ? 'Pausar' : 'Reproducir'}</span>
                </button>

                <button
                  type="button"
                  onClick={() => handleMoveRelative(-1)}
                  disabled={!canMoveBackward}
                  data-testid="clip-move-left"
                  className="min-h-[40px] px-2.5 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 rounded-lg text-xs transition-colors disabled:opacity-40 flex items-center gap-1"
                  title={isSequentialV1 ? 'Mover escena antes' : 'Mover clip 1s antes'}
                >
                  <ArrowLeft className="w-3.5 h-3.5" />
                  <span>{isSequentialV1 ? 'Antes' : '-1s'}</span>
                </button>

                <button
                  type="button"
                  onClick={() => handleMoveRelative(1)}
                  disabled={!canMoveForward}
                  data-testid="clip-move-right"
                  className="min-h-[40px] px-2.5 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 rounded-lg text-xs transition-colors disabled:opacity-40 flex items-center gap-1"
                  title={isSequentialV1 ? 'Mover escena después' : 'Mover clip 1s después'}
                >
                  <span>{isSequentialV1 ? 'Después' : '+1s'}</span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>

                <button
                  type="button"
                  onClick={handleSplit}
                  disabled={!activeClip}
                  data-testid="clip-split-btn"
                  className="min-h-[40px] flex items-center gap-1 px-2.5 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 rounded-lg text-xs transition-colors disabled:opacity-40"
                  title="Dividir clip en el cabezal"
                >
                  <Scissors className="w-3.5 h-3.5 text-indigo-400" />
                  <span>Dividir</span>
                </button>

                <button
                  type="button"
                  onClick={handleDuplicate}
                  disabled={!activeClip}
                  className="min-h-[40px] flex items-center gap-1 px-2.5 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 rounded-lg text-xs transition-colors disabled:opacity-40"
                  title="Duplicar clip seleccionado"
                >
                  <Copy className="w-3.5 h-3.5 text-slate-400" />
                  <span>Duplicar</span>
                </button>

                <button
                  type="button"
                  onClick={handleDelete}
                  disabled={!activeClip}
                  data-testid="clip-delete-btn"
                  className="min-h-[40px] flex items-center gap-1 px-2.5 bg-rose-950/70 hover:bg-rose-900 text-rose-300 border border-rose-800/80 rounded-lg text-xs transition-colors disabled:opacity-40"
                  title="Eliminar clip"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>Eliminar</span>
                </button>
              </div>

              {/* Zoom Slider */}
              <div className="flex items-center gap-2 text-[11px] font-mono text-slate-400">
                <span>Zoom</span>
                <input
                  type="range"
                  min="0.5"
                  max="2.5"
                  step="0.1"
                  value={timelineZoom}
                  onChange={(e) => setTimelineZoom(parseFloat(e.target.value))}
                  aria-label="Zoom del timeline"
                  className="w-20 accent-indigo-500"
                />
              </div>
            </div>

            {/* Trim & Exact Duration Bar for Active Clip */}
            {activeClip && (
              <div className="bg-slate-950 border border-slate-800 rounded-lg p-2 flex flex-wrap items-center justify-between gap-2 text-[11px]">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="font-mono text-slate-400 mr-1">
                    Recorte ({activeClip.name}):
                  </span>
                  <button
                    type="button"
                    onClick={() => handleTrimIn(-500)}
                    disabled={!activeClip || activeClip.offsetMs <= 0}
                    className="min-h-[34px] px-2 bg-slate-900 hover:bg-slate-800 border border-slate-700 rounded text-slate-200 font-mono disabled:opacity-35"
                    title="Extender entrada hacia atrás (-0.5s)"
                  >
                    In -0.5s
                  </button>
                  <button
                    type="button"
                    onClick={() => handleTrimIn(500)}
                    disabled={!activeClip || activeClip.durationMs <= 1000}
                    className="min-h-[34px] px-2 bg-slate-900 hover:bg-slate-800 border border-slate-700 rounded text-slate-200 font-mono disabled:opacity-35"
                    title="Avanzar punto de entrada (+0.5s)"
                  >
                    In +0.5s
                  </button>
                  <button
                    type="button"
                    onClick={() => handleTrimOut(-frameStepMs)}
                    disabled={!activeClip || activeClip.durationMs <= 500 + frameStepMs}
                    className="min-h-[34px] px-2 bg-slate-900 hover:bg-slate-800 border border-slate-700 rounded text-slate-200 font-mono disabled:opacity-35"
                    title={`Reducir 1 frame (${frameStepMs}ms)`}
                  >
                    -1f
                  </button>
                  <button
                    type="button"
                    onClick={() => handleTrimOut(frameStepMs)}
                    disabled={!activeClip}
                    className="min-h-[34px] px-2 bg-slate-900 hover:bg-slate-800 border border-slate-700 rounded text-slate-200 font-mono disabled:opacity-35"
                    title={`Extender 1 frame (${frameStepMs}ms)`}
                  >
                    +1f
                  </button>
                  <button
                    type="button"
                    onClick={() => handleTrimOut(-500)}
                    disabled={!activeClip || activeClip.durationMs <= 1000}
                    className="min-h-[34px] px-2 bg-slate-900 hover:bg-slate-800 border border-slate-700 rounded text-slate-200 font-mono disabled:opacity-35"
                    title="Reducir salida (-0.5s)"
                  >
                    Out -0.5s
                  </button>
                  <button
                    type="button"
                    onClick={() => handleTrimOut(500)}
                    disabled={!activeClip}
                    className="min-h-[34px] px-2 bg-slate-900 hover:bg-slate-800 border border-slate-700 rounded text-slate-200 font-mono disabled:opacity-35"
                    title="Extender salida (+0.5s)"
                  >
                    Out +0.5s
                  </button>
                </div>

                <div className="flex items-center gap-1.5 font-mono">
                  <label htmlFor="clip-duration-input" className="text-slate-400">
                    Duración (s):
                  </label>
                  <input
                    id="clip-duration-input"
                    type="number"
                    min="0.5"
                    step="0.1"
                    value={durationDraftSec}
                    onChange={(e) => setDurationDraftSec(e.target.value)}
                    onBlur={handleApplyNumericDuration}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') handleApplyNumericDuration();
                    }}
                    className="w-20 min-h-[34px] px-2 bg-slate-900 border border-slate-700 rounded text-slate-100 text-right"
                  />
                </div>
              </div>
            )}

            {/* Playhead Scrubber Range */}
            <div className="space-y-1">
              <div className="flex justify-between text-[10px] font-mono text-slate-500">
                <span>0.0s</span>
                <span>Cabezal: {(playheadMs / 1000).toFixed(2)}s</span>
                <span>{(totalDurationMs / 1000).toFixed(2)}s</span>
              </div>
              <input
                type="range"
                min="0"
                max={Math.max(1000, totalDurationMs)}
                value={playheadMs}
                onChange={(e) => seekPlayhead(parseInt(e.target.value, 10))}
                aria-label="Cabezal del timeline"
                className="w-full accent-indigo-500 cursor-pointer"
              />
            </div>

            {/* Multi-track Timeline Strips */}
            <div className="space-y-2 text-xs font-mono">
              {tracks.map((track) => (
                <div key={track.id} className="flex items-center gap-2">
                  {/* Track Header Controls */}
                  <div className="w-28 bg-slate-950 p-1.5 rounded-lg border border-slate-800 flex items-center justify-between text-[10px] text-slate-300 shrink-0">
                    <span className="font-bold truncate">{track.name.split(' ')[0]}</span>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => handleToggleVisibility(track.id)}
                        className={`p-1 hover:text-white ${track.isVisible ? 'text-slate-400' : 'text-rose-400'}`}
                        title={track.isVisible ? 'Pista visible' : 'Pista oculta'}
                      >
                        {track.isVisible ? <Eye className="w-3 h-3" /> : <EyeOff className="w-3 h-3" />}
                      </button>
                      <button
                        type="button"
                        onClick={() => handleToggleLock(track.id)}
                        className={`p-1 hover:text-white ${track.isLocked ? 'text-amber-400' : 'text-slate-400'}`}
                        title={track.isLocked ? 'Pista bloqueada' : 'Pista desbloqueada'}
                      >
                        {track.isLocked ? <Lock className="w-3 h-3" /> : <Unlock className="w-3 h-3" />}
                      </button>
                      {track.type === 'audio' && (
                        <button
                          type="button"
                          onClick={() => handleToggleMute(track.id)}
                          className={`p-1 hover:text-white ${track.isMuted ? 'text-rose-400' : 'text-emerald-400'}`}
                          title={track.isMuted ? 'Pista silenciada' : 'Audio activo'}
                        >
                          {track.isMuted ? <VolumeX className="w-3 h-3" /> : <Volume2 className="w-3 h-3" />}
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Track Clips Container */}
                  <div className="flex-1 flex gap-1.5 overflow-x-auto p-1.5 bg-slate-950 rounded-lg border border-slate-800/80 min-h-[48px] items-center">
                    {track.clips.length === 0 ? (
                      <span className="text-[10px] text-slate-600 italic px-2">
                        Sin clips en {track.name.split(' ')[0]}
                      </span>
                    ) : (
                      track.clips.map((clip, i) => {
                        const isSelected = clip.id === activeClip?.id;
                        const isVideo = track.type === 'video';
                        const isAudio = track.type === 'audio';

                        return (
                          <button
                            type="button"
                            key={clip.id}
                            onClick={() => {
                              setSelectedTrackId(track.id);
                              setSelectedClipId(clip.id);
                              seekPlayhead(clip.startMs);
                            }}
                            className={`min-h-[36px] px-2.5 flex items-center justify-between rounded text-[11px] cursor-pointer transition-all shrink-0 border select-none text-left ${
                              isSelected
                                ? 'bg-indigo-600 border-indigo-300 text-white shadow-md'
                                : isVideo
                                ? 'bg-slate-900 border-slate-700 text-slate-200 hover:bg-slate-800'
                                : isAudio
                                ? 'bg-emerald-950 border-emerald-800 text-emerald-300 hover:bg-emerald-900'
                                : 'bg-indigo-950 border-indigo-800 text-indigo-300 hover:bg-indigo-900'
                            }`}
                            style={{
                              minWidth: `${Math.max(82, (clip.durationMs / 1000) * 14 * timelineZoom)}px`,
                            }}
                            title={`${clip.name} (${(clip.durationMs / 1000).toFixed(2)}s)`}
                          >
                            <span className="truncate max-w-[130px]">
                              #{i + 1} {clip.name}
                            </span>
                            <span className="text-[9px] opacity-80 ml-1.5 shrink-0">
                              {(clip.durationMs / 1000).toFixed(1)}s
                            </span>
                          </button>
                        );
                      })
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>

        {/* Right Column: Clean 7-Tab Tool Inspector */}
        <div className="lg:col-span-5 space-y-3">
          {/* Category Navigation */}
          <div className="bg-slate-900 border border-slate-800 rounded-xl p-1.5 flex items-center gap-1 overflow-x-auto shadow-sm">
            {categories.map((cat) => {
              const Icon = cat.icon;
              const isActive = activeCategory === cat.id;
              return (
                <button
                  type="button"
                  key={cat.id}
                  onClick={() => setActiveCategory(cat.id)}
                  className={`min-h-[40px] flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                    isActive
                      ? 'bg-indigo-600 text-white shadow'
                      : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" />
                  <span>{cat.label}</span>
                </button>
              );
            })}
          </div>

          {/* Active Category Panel */}
          <div className="bg-slate-900 border border-slate-800 rounded-xl p-4 space-y-4 shadow-sm text-xs">
            {/* 1. MEDIOS */}
            {activeCategory === 'medios' && (
              <div className="space-y-3">
                <div className="flex items-center justify-between border-b border-slate-800 pb-2 gap-2 flex-wrap">
                  <div>
                    <h3 className="font-semibold text-slate-200">Medios del Proyecto</h3>
                    <p className="text-[11px] text-slate-400">
                      Clip seleccionado: <span className="text-slate-200">{activeClip?.name || 'Ninguno'}</span>
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      ref={fileInputRef}
                      type="file"
                      multiple
                      accept="image/*,video/*,audio/*"
                      onChange={(e) => void handleImportMediaFiles(e.target.files)}
                      className="hidden"
                    />
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      disabled={isImportingMedia}
                      className="min-h-[38px] px-3 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg font-semibold flex items-center gap-1.5 disabled:opacity-50"
                    >
                      <Upload className="w-3.5 h-3.5" />
                      <span>{isImportingMedia ? 'Importando...' : 'Importar archivos'}</span>
                    </button>
                  </div>
                </div>

                {mediaNotice && (
                  <p className="text-[11px] text-emerald-400 bg-emerald-950/50 border border-emerald-800/60 rounded-lg px-2.5 py-1.5">
                    {mediaNotice}
                  </p>
                )}
                {mediaError && (
                  <p className="text-[11px] text-rose-300 bg-rose-950/50 border border-rose-800/60 rounded-lg px-2.5 py-1.5">
                    {mediaError}
                  </p>
                )}

                {(initializedProject.mediaAssets || []).length === 0 ? (
                  <div className="bg-slate-950 border border-dashed border-slate-800 rounded-xl p-5 text-center text-slate-400 space-y-2">
                    <p>No hay archivos en este proyecto todavía.</p>
                    <p className="text-[11px] text-slate-500">
                      Importa imágenes, vídeos o pistas de audio reales desde tu dispositivo.
                    </p>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 max-h-[430px] overflow-y-auto pr-1">
                    {(initializedProject.mediaAssets || []).map((asset) => (
                      <div
                        key={asset.id}
                        className="p-2.5 bg-slate-950 border border-slate-800 rounded-lg flex flex-col justify-between gap-2"
                      >
                        <div
                          onClick={() => handleAssignAssetToActiveClip(asset)}
                          className="aspect-video bg-slate-900 rounded overflow-hidden flex items-center justify-center cursor-pointer relative border border-slate-800 hover:border-indigo-500 transition-colors"
                          title="Reemplazar el recurso del clip seleccionado"
                        >
                          {asset.thumbnailUrl ? (
                            <img src={asset.thumbnailUrl} alt={asset.name} className="w-full h-full object-cover" />
                          ) : asset.type === 'image' && asset.url ? (
                            <img src={asset.url} alt={asset.name} className="w-full h-full object-cover" />
                          ) : (
                            <span className="text-[11px] font-mono text-slate-400 px-2 truncate">
                              {asset.type.toUpperCase()} · {asset.name}
                            </span>
                          )}
                          {asset.isMissing && (
                            <span className="absolute top-1 left-1 px-1.5 py-0.5 rounded bg-rose-900/90 text-rose-200 text-[9px] font-semibold">
                              Sin archivo
                            </span>
                          )}
                        </div>

                        <div className="flex items-center justify-between gap-1">
                          <p className="text-[11px] text-slate-200 truncate" title={asset.name}>
                            {asset.name}
                          </p>
                          <button
                            type="button"
                            onClick={() => void handleSafeDeleteAsset(asset)}
                            className="p-1 text-slate-500 hover:text-rose-400 shrink-0"
                            title="Eliminar recurso de la biblioteca (si no está en uso)"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>

                        <div className="flex items-center gap-1 flex-wrap">
                          {activeClip && (
                            <button
                              type="button"
                              onClick={() => handleAssignAssetToActiveClip(asset)}
                              className="min-h-[30px] px-2 py-1 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded text-[10px] font-medium"
                              title="Sustituir el recurso del clip seleccionado"
                            >
                              Usar en clip
                            </button>
                          )}

                          {asset.type === 'audio' ? (
                            <>
                              <button
                                type="button"
                                onClick={() => {
                                  const updated = TimelineEngine.insertMediaAssetAsClip(
                                    initializedProject,
                                    asset,
                                    'track-a1',
                                    playheadMs
                                  );
                                  applyChangeWithHistory(updated);
                                  setSelectedTrackId('track-a1');
                                }}
                                className="min-h-[30px] px-2 bg-emerald-700 hover:bg-emerald-600 text-white rounded text-[10px] font-semibold"
                              >
                                + A1
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  const updated = TimelineEngine.insertMediaAssetAsClip(
                                    initializedProject,
                                    asset,
                                    'track-a2',
                                    playheadMs
                                  );
                                  applyChangeWithHistory(updated);
                                  setSelectedTrackId('track-a2');
                                }}
                                className="min-h-[30px] px-2 bg-indigo-600 hover:bg-indigo-500 text-white rounded text-[10px] font-semibold"
                              >
                                + A2
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  const updated = TimelineEngine.insertMediaAssetAsClip(
                                    initializedProject,
                                    asset,
                                    'track-a3',
                                    playheadMs
                                  );
                                  applyChangeWithHistory(updated);
                                  setSelectedTrackId('track-a3');
                                }}
                                className="min-h-[30px] px-2 bg-amber-700 hover:bg-amber-600 text-white rounded text-[10px] font-semibold"
                              >
                                + A3
                              </button>
                            </>
                          ) : (
                            <>
                              <button
                                type="button"
                                onClick={() => {
                                  const updated = TimelineEngine.insertMediaAssetAsClip(
                                    initializedProject,
                                    asset,
                                    'track-v1',
                                    playheadMs
                                  );
                                  applyChangeWithHistory(updated);
                                  setSelectedTrackId('track-v1');
                                }}
                                className="min-h-[30px] px-2 bg-indigo-600 hover:bg-indigo-500 text-white rounded text-[10px] font-semibold"
                              >
                                + V1
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  const updated = TimelineEngine.insertMediaAssetAsClip(
                                    initializedProject,
                                    asset,
                                    'track-v2',
                                    playheadMs
                                  );
                                  applyChangeWithHistory(updated);
                                  setSelectedTrackId('track-v2');
                                }}
                                className="min-h-[30px] px-2 bg-slate-700 hover:bg-slate-600 text-white rounded text-[10px] font-semibold"
                              >
                                + V2 Overlay
                              </button>
                            </>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* 2. AUDIO (Motor P0 Unificado) */}
            {activeCategory === 'audio' && (
              <div className="space-y-3.5 max-h-[620px] overflow-y-auto pr-1">
                <div className="flex items-center justify-between border-b border-slate-800 pb-2">
                  <h3 className="font-semibold text-slate-200">
                    Mezclador Multipista & Locución
                  </h3>
                  <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-emerald-950 text-emerald-400 border border-emerald-800/60">
                    Motor P0
                  </span>
                </div>

                {/* Real-time Master Peak & RMS Meter */}
                <div className="bg-slate-950 p-3 rounded-xl border border-slate-800 space-y-2">
                  <div className="flex items-center justify-between text-[11px] font-mono">
                    <span className="text-slate-300 font-semibold">Medidor Master</span>
                    <span className={liveMeter.clipped ? 'text-rose-400 font-bold' : 'text-emerald-400'}>
                      Peak: {liveMeter.peakDb <= -100 ? '-∞' : `${liveMeter.peakDb.toFixed(1)} dB`} · RMS:{' '}
                      {liveMeter.rmsDb <= -100 ? '-∞' : `${liveMeter.rmsDb.toFixed(1)} dB`}
                    </span>
                  </div>
                  <div className="space-y-1">
                    <div className="h-2 bg-slate-900 rounded-full overflow-hidden border border-slate-800">
                      <div
                        className={`h-full transition-all duration-75 ${
                          liveMeter.peak > 0.9 ? 'bg-amber-400' : 'bg-emerald-500'
                        }`}
                        style={{ width: `${dbToPercent(liveMeter.peakDb)}%` }}
                      />
                    </div>
                    <div className="h-1.5 bg-slate-900 rounded-full overflow-hidden border border-slate-800">
                      <div
                        className="h-full bg-indigo-400 transition-all duration-75"
                        style={{ width: `${dbToPercent(liveMeter.rmsDb)}%` }}
                      />
                    </div>
                  </div>
                </div>

                {/* Voice Recorder */}
                <div className="bg-slate-950 p-3 rounded-xl border border-slate-800 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-semibold text-slate-300 flex items-center gap-1.5">
                      <Mic className={`w-3.5 h-3.5 text-rose-400 ${isRecording ? 'animate-pulse' : ''}`} />
                      <span>Grabador de Locución</span>
                    </span>
                    <span className="text-[10px] font-mono text-slate-400">
                      {isRecording ? `Grabando ${formatRecordingTimer(recordingMs)}` : 'Entrada local'}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={handleToggleVoiceRecording}
                    className={`w-full min-h-[40px] flex items-center justify-center gap-2 py-2 px-3 rounded-lg font-semibold text-xs transition-colors shadow-md ${
                      isRecording
                        ? 'bg-amber-600 hover:bg-amber-500 text-white'
                        : 'bg-rose-600 hover:bg-rose-500 text-white'
                    }`}
                  >
                    {isRecording ? <Square className="w-3.5 h-3.5 fill-white" /> : <Mic className="w-3.5 h-3.5" />}
                    <span>
                      {isRecording
                        ? `Detener y Guardar en A1 (${formatRecordingTimer(recordingMs)})`
                        : 'Grabar Locución en A1'}
                    </span>
                  </button>
                  {audioNotice && <p className="text-[11px] text-emerald-400 font-mono">{audioNotice}</p>}
                  {audioError && <p className="text-[11px] text-rose-400 font-mono">{audioError}</p>}
                </div>

                {/* Global Narration / Music Quick Assignment */}
                {(initializedProject.mediaAssets || []).some((a) => a.type === 'audio') && (
                  <div className="bg-slate-950 p-3 rounded-xl border border-slate-800 grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-[11px]">
                    <div>
                      <label htmlFor="global-narration-select" className="block text-slate-400 mb-1">
                        Locución global base
                      </label>
                      <select
                        id="global-narration-select"
                        value={initializedProject.narrationAssetId || ''}
                        onChange={(e) =>
                          applyChangeWithHistory({
                            ...initializedProject,
                            narrationAssetId: e.target.value || undefined,
                          })
                        }
                        className="w-full min-h-[36px] bg-slate-900 border border-slate-700 rounded-lg px-2 text-slate-200"
                      >
                        <option value="">Ninguna global</option>
                        {(initializedProject.mediaAssets || [])
                          .filter((a) => a.type === 'audio')
                          .map((a) => (
                            <option key={a.id} value={a.id}>
                              {a.name}
                            </option>
                          ))}
                      </select>
                    </div>
                    <div>
                      <label htmlFor="global-music-select" className="block text-slate-400 mb-1">
                        Música de fondo global
                      </label>
                      <select
                        id="global-music-select"
                        value={initializedProject.musicAssetId || ''}
                        onChange={(e) =>
                          applyChangeWithHistory({
                            ...initializedProject,
                            musicAssetId: e.target.value || undefined,
                          })
                        }
                        className="w-full min-h-[36px] bg-slate-900 border border-slate-700 rounded-lg px-2 text-slate-200"
                      >
                        <option value="">Sin música global</option>
                        {(initializedProject.mediaAssets || [])
                          .filter((a) => a.type === 'audio')
                          .map((a) => (
                            <option key={a.id} value={a.id}>
                              {a.name}
                            </option>
                          ))}
                      </select>
                    </div>
                  </div>
                )}

                {/* 4 Unified Track Buses */}
                <div className="space-y-2">
                  {mixerBuses.map((bus) => {
                    const busTelemetry = preparedMeters?.tracks[bus.id];
                    const isVideoBus = bus.id === VIDEO_AUDIO_TRACK_ID;
                    const accentClass =
                      bus.id === 'track-a1'
                        ? 'accent-emerald-500'
                        : bus.id === 'track-a2'
                        ? 'accent-indigo-500'
                        : bus.id === 'track-a3'
                        ? 'accent-amber-500'
                        : 'accent-cyan-500';

                    return (
                      <div key={bus.id} className="space-y-1.5 bg-slate-950 p-2.5 rounded-lg border border-slate-800">
                        <div className="flex items-center justify-between gap-2 text-[11px]">
                          <span className="text-slate-200 font-medium truncate">{bus.name}</span>
                          <div className="flex items-center gap-1.5 shrink-0 font-mono">
                            {busTelemetry && (
                              <span className="text-[10px] text-slate-500">
                                {busTelemetry.peakDb <= -100 ? '-∞' : `${busTelemetry.peakDb.toFixed(0)}dB`}
                              </span>
                            )}
                            <span className="text-slate-300 w-9 text-right">
                              {Math.round(bus.volume * 100)}%
                            </span>
                            <button
                              type="button"
                              onClick={() => {
                                audioMixer.toggleMute(bus.id);
                                commitMixerImmediate();
                              }}
                              aria-label={`${isVideoBus ? 'Silenciar audio original' : 'Silenciar'} ${bus.name}`}
                              className={`min-h-[30px] px-2 py-0.5 rounded text-[10px] font-bold border transition-colors ${
                                bus.isMuted
                                  ? 'bg-rose-600 border-rose-400 text-white'
                                  : 'bg-slate-900 border-slate-700 text-slate-400 hover:text-white'
                              }`}
                            >
                              M
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                audioMixer.toggleSolo(bus.id);
                                commitMixerImmediate();
                              }}
                              aria-label={`Solo ${bus.name}`}
                              className={`min-h-[30px] px-2 py-0.5 rounded text-[10px] font-bold border transition-colors ${
                                bus.isSolo
                                  ? 'bg-amber-500 border-amber-300 text-slate-950'
                                  : 'bg-slate-900 border-slate-700 text-slate-400 hover:text-white'
                              }`}
                            >
                              S
                            </button>
                          </div>
                        </div>
                        <input
                          type="range"
                          min="0"
                          max="150"
                          value={Math.round(bus.volume * 100)}
                          aria-label={`Volumen ${bus.name}`}
                          onPointerDown={beginSliderTransaction}
                          onPointerUp={commitSliderTransaction}
                          onBlur={commitSliderTransaction}
                          onChange={(e) => {
                            audioMixer.setTrackVolume(bus.id, parseInt(e.target.value, 10) / 100);
                            previewMixerSlider();
                          }}
                          className={`w-full ${accentClass}`}
                        />
                      </div>
                    );
                  })}

                  {/* Master Volume */}
                  <div className="space-y-1.5 bg-slate-950 p-2.5 rounded-lg border border-indigo-900/60">
                    <div className="flex justify-between text-[11px] text-slate-200 font-semibold">
                      <span>Volumen Master General</span>
                      <span className="font-mono">{Math.round(masterVolume * 100)}%</span>
                    </div>
                    <input
                      type="range"
                      min="0"
                      max="150"
                      value={Math.round(masterVolume * 100)}
                      aria-label="Volumen Master General"
                      onPointerDown={beginSliderTransaction}
                      onPointerUp={commitSliderTransaction}
                      onBlur={commitSliderTransaction}
                      onChange={(e) => {
                        audioMixer.setMasterVolume(parseInt(e.target.value, 10) / 100);
                        previewMixerSlider();
                      }}
                      className="w-full accent-indigo-400"
                    />
                  </div>
                </div>

                {/* Configurable Auto-Ducking */}
                <div className="bg-slate-950 p-3 rounded-xl border border-slate-800 space-y-2">
                  <div className="flex items-center justify-between">
                    <label className="flex items-center gap-2 text-[11px] text-slate-200 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={duckingEnabled}
                        onChange={(e) => {
                          audioMixer.setDuckingEnabled(e.target.checked);
                          commitMixerImmediate();
                        }}
                        className="accent-indigo-500 rounded"
                      />
                      <span>Auto-Ducking (atenuar música con voz)</span>
                    </label>
                    <span className="font-mono text-[11px] text-indigo-300">
                      {Math.round(duckLevel * 100)}%
                    </span>
                  </div>
                  <input
                    type="range"
                    min="10"
                    max="100"
                    disabled={!duckingEnabled}
                    value={Math.round(duckLevel * 100)}
                    aria-label="Nivel de Auto-Ducking"
                    onPointerDown={beginSliderTransaction}
                    onPointerUp={commitSliderTransaction}
                    onBlur={commitSliderTransaction}
                    onChange={(e) => {
                      audioMixer.setDuckLevel(parseInt(e.target.value, 10) / 100);
                      previewMixerSlider();
                    }}
                    className="w-full accent-indigo-500 disabled:opacity-40"
                  />
                </div>

                {/* Selected Clip Audio Inspector */}
                {canEditClipAudio && activeClip && (
                  <div className="bg-slate-950 p-3 rounded-xl border border-slate-800 space-y-2.5">
                    <div className="flex items-center justify-between border-b border-slate-800 pb-1.5">
                      <span className="text-[11px] font-semibold text-slate-200 truncate">
                        Clip: {activeClip.name}
                      </span>
                      <button
                        type="button"
                        onClick={() => updateActiveClip({ isMuted: !activeClip.isMuted })}
                        className={`min-h-[32px] px-2.5 py-1 rounded text-[10px] font-semibold border ${
                          activeClip.isMuted
                            ? 'bg-rose-600 border-rose-400 text-white'
                            : 'bg-slate-900 border-slate-700 text-slate-300'
                        }`}
                      >
                        {activeClip.isMuted ? 'Clip Silenciado' : 'Silenciar Clip'}
                      </button>
                    </div>

                    <div className="grid grid-cols-2 gap-2.5 text-[11px]">
                      <div>
                        <div className="flex justify-between text-slate-400 mb-0.5">
                          <span>Ganancia Clip</span>
                          <span className="font-mono">{Math.round((activeClip.volume ?? 1) * 100)}%</span>
                        </div>
                        <input
                          type="range"
                          min="0"
                          max="200"
                          value={Math.round((activeClip.volume ?? 1) * 100)}
                          onPointerDown={beginSliderTransaction}
                          onPointerUp={commitSliderTransaction}
                          onBlur={commitSliderTransaction}
                          onChange={(e) =>
                            previewActiveClipSlider({ volume: parseInt(e.target.value, 10) / 100 })
                          }
                          className="w-full accent-emerald-500"
                        />
                      </div>

                      <div>
                        <div className="flex justify-between text-slate-400 mb-0.5">
                          <span>Fade In</span>
                          <span className="font-mono">{(activeClip.fadeInSeconds ?? 0).toFixed(1)}s</span>
                        </div>
                        <input
                          type="range"
                          min="0"
                          max="5"
                          step="0.1"
                          value={activeClip.fadeInSeconds ?? 0}
                          onPointerDown={beginSliderTransaction}
                          onPointerUp={commitSliderTransaction}
                          onBlur={commitSliderTransaction}
                          onChange={(e) =>
                            previewActiveClipSlider({ fadeInSeconds: parseFloat(e.target.value) })
                          }
                          className="w-full accent-indigo-500"
                        />
                      </div>

                      <div>
                        <div className="flex justify-between text-slate-400 mb-0.5">
                          <span>Fade Out</span>
                          <span className="font-mono">{(activeClip.fadeOutSeconds ?? 0).toFixed(1)}s</span>
                        </div>
                        <input
                          type="range"
                          min="0"
                          max="5"
                          step="0.1"
                          value={activeClip.fadeOutSeconds ?? 0}
                          onPointerDown={beginSliderTransaction}
                          onPointerUp={commitSliderTransaction}
                          onBlur={commitSliderTransaction}
                          onChange={(e) =>
                            previewActiveClipSlider({ fadeOutSeconds: parseFloat(e.target.value) })
                          }
                          className="w-full accent-indigo-500"
                        />
                      </div>

                      <div>
                        <div className="flex justify-between text-slate-400 mb-0.5">
                          <span>J-Cut (Pre-roll)</span>
                          <span className="font-mono">{activeClip.jCutMs ?? 0} ms</span>
                        </div>
                        <input
                          type="range"
                          min="0"
                          max="3000"
                          step="100"
                          value={activeClip.jCutMs ?? 0}
                          onPointerDown={beginSliderTransaction}
                          onPointerUp={commitSliderTransaction}
                          onBlur={commitSliderTransaction}
                          onChange={(e) =>
                            previewActiveClipSlider({ jCutMs: parseInt(e.target.value, 10) })
                          }
                          className="w-full accent-cyan-500"
                        />
                      </div>

                      <div>
                        <div className="flex justify-between text-slate-400 mb-0.5">
                          <span>L-Cut (Cola)</span>
                          <span className="font-mono">{activeClip.lCutMs ?? 0} ms</span>
                        </div>
                        <input
                          type="range"
                          min="0"
                          max="3000"
                          step="100"
                          value={activeClip.lCutMs ?? 0}
                          onPointerDown={beginSliderTransaction}
                          onPointerUp={commitSliderTransaction}
                          onBlur={commitSliderTransaction}
                          onChange={(e) =>
                            previewActiveClipSlider({ lCutMs: parseInt(e.target.value, 10) })
                          }
                          className="w-full accent-cyan-500"
                        />
                      </div>

                      {(activeClip.type === 'video' || activeTrack?.type === 'video') && (
                        <div className="flex items-end">
                          <label className="flex items-center gap-1.5 text-slate-300 cursor-pointer pb-1">
                            <input
                              type="checkbox"
                              checked={Boolean(activeClip.muteOriginalAudio)}
                              onChange={(e) =>
                                updateActiveClip({ muteOriginalAudio: e.target.checked })
                              }
                              className="accent-rose-500 rounded"
                            />
                            <span>Mutar audio original</span>
                          </label>
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* 3. TEXTO EN OVERLAY (PISTA V2) */}
            {activeCategory === 'texto' && (
              <div className="space-y-3">
                <div className="flex items-center justify-between border-b border-slate-800 pb-2 gap-2">
                  <h3 className="font-semibold text-slate-200">Títulos en Pantalla (Pista V2)</h3>
                  <button
                    type="button"
                    onClick={() => {
                      const created = TimelineEngine.insertTextOverlayClip(
                        initializedProject,
                        playheadMs,
                        {
                          text: 'Nuevo título',
                          durationMs: 4000,
                          fontSize: 44,
                          color: '#ffffff',
                          backgroundColor: 'rgba(15, 23, 42, 0.78)',
                        }
                      );
                      if (created.clipId) {
                        applyChangeWithHistory(created.project);
                        setSelectedTrackId('track-v2');
                        setSelectedClipId(created.clipId);
                      }
                    }}
                    className="min-h-[36px] px-2.5 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg font-semibold flex items-center gap-1"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>Añadir título</span>
                  </button>
                </div>

                {v2TextClips.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {v2TextClips.map((tc, idx) => (
                      <button
                        type="button"
                        key={tc.id}
                        onClick={() => {
                          setSelectedTrackId('track-v2');
                          setSelectedClipId(tc.id);
                          seekPlayhead(tc.startMs);
                        }}
                        className={`min-h-[32px] px-2.5 rounded-lg border text-[11px] font-medium ${
                          activeClip?.id === tc.id
                            ? 'bg-indigo-600 border-indigo-400 text-white'
                            : 'bg-slate-950 border-slate-800 text-slate-300 hover:bg-slate-800'
                        }`}
                      >
                        #{idx + 1} {tc.textPayload?.slice(0, 18) || 'Título'}
                      </button>
                    ))}
                  </div>
                )}

                {activeClip?.type === 'text' ? (
                  <div className="space-y-3 bg-slate-950 p-3 rounded-xl border border-slate-800">
                    <div>
                      <label htmlFor="v2-text-payload" className="block text-[11px] text-slate-400 mb-1">
                        Contenido del título
                      </label>
                      <textarea
                        id="v2-text-payload"
                        rows={3}
                        value={activeClip.textPayload || ''}
                        onFocus={beginSliderTransaction}
                        onBlur={commitSliderTransaction}
                        onChange={(e) => {
                          const text = e.target.value;
                          previewActiveClipSlider(
                            {
                              textPayload: text,
                              name: text.trim().slice(0, 28) || 'Título',
                            },
                            false
                          );
                        }}
                        className="w-full bg-slate-900 border border-slate-700 rounded-lg p-2.5 text-slate-100 focus:outline-none focus:border-indigo-500"
                        placeholder="Escribe el título visible sobre el vídeo..."
                      />
                    </div>

                    <div className="grid grid-cols-2 gap-3 text-[11px]">
                      <div>
                        <div className="flex justify-between text-slate-400 mb-1">
                          <span>Tamaño</span>
                          <span className="font-mono">{activeClip.textStyle?.fontSize ?? 42}px</span>
                        </div>
                        <input
                          type="range"
                          min="18"
                          max="96"
                          value={activeClip.textStyle?.fontSize ?? 42}
                          onPointerDown={beginSliderTransaction}
                          onPointerUp={commitSliderTransaction}
                          onBlur={commitSliderTransaction}
                          onChange={(e) =>
                            previewActiveClipSlider(
                              {
                                textStyle: {
                                  ...activeClip.textStyle,
                                  fontSize: parseInt(e.target.value, 10),
                                },
                              },
                              false
                            )
                          }
                          className="w-full accent-indigo-500"
                        />
                      </div>

                      <div>
                        <div className="flex justify-between text-slate-400 mb-1">
                          <span>Posición vertical (Y)</span>
                          <span className="font-mono">{activeClip.transform?.y ?? 0}px</span>
                        </div>
                        <input
                          type="range"
                          min="-200"
                          max="360"
                          step="10"
                          value={activeClip.transform?.y ?? 0}
                          onPointerDown={beginSliderTransaction}
                          onPointerUp={commitSliderTransaction}
                          onBlur={commitSliderTransaction}
                          onChange={(e) =>
                            previewActiveClipSlider(
                              {
                                transform: {
                                  x: activeClip.transform?.x ?? 0,
                                  y: parseInt(e.target.value, 10),
                                  scale: activeClip.transform?.scale ?? 1,
                                  rotation: activeClip.transform?.rotation ?? 0,
                                },
                              },
                              false
                            )
                          }
                          className="w-full accent-indigo-500"
                        />
                      </div>

                      <div className="flex items-center justify-between gap-2">
                        <span className="text-slate-400">Color texto</span>
                        <input
                          type="color"
                          aria-label="Color del texto"
                          value={activeClip.textStyle?.color ?? '#ffffff'}
                          onChange={(e) =>
                            updateActiveClip(
                              {
                                textStyle: {
                                  ...activeClip.textStyle,
                                  color: e.target.value,
                                },
                              },
                              false
                            )
                          }
                          className="h-8 w-12 bg-slate-900 border border-slate-700 rounded cursor-pointer"
                        />
                      </div>

                      <div className="flex items-center justify-between gap-2">
                        <label className="flex items-center gap-1.5 text-slate-300 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={Boolean(activeClip.textStyle?.backgroundColor)}
                            onChange={(e) =>
                              updateActiveClip(
                                {
                                  textStyle: {
                                    ...activeClip.textStyle,
                                    backgroundColor: e.target.checked
                                      ? 'rgba(15, 23, 42, 0.78)'
                                      : undefined,
                                  },
                                },
                                false
                              )
                            }
                            className="accent-indigo-500 rounded"
                          />
                          <span>Caja de fondo</span>
                        </label>
                      </div>
                    </div>
                  </div>
                ) : (
                  <p className="text-[11px] text-slate-400 bg-slate-950 border border-slate-800 rounded-lg p-3">
                    Pulsa «Añadir título» para superponer texto en la pista V2 o selecciona un clip de texto existente.
                  </p>
                )}
              </div>
            )}

            {/* 4. SUBTÍTULOS SINCRONIZADOS */}
            {activeCategory === 'subtitulos' && (
              <div className="space-y-3 max-h-[600px] overflow-y-auto pr-1">
                <div className="flex items-center justify-between border-b border-slate-800 pb-2 gap-2">
                  <h3 className="font-semibold text-slate-200">Subtítulos Sincronizados</h3>
                  <button
                    type="button"
                    onClick={() => handleToggleVisibility('track-t1')}
                    className={`min-h-[32px] px-2.5 rounded-lg border text-[11px] font-medium ${
                      t1Track?.isVisible !== false
                        ? 'bg-emerald-950 border-emerald-700 text-emerald-300'
                        : 'bg-slate-950 border-slate-700 text-slate-400'
                    }`}
                  >
                    {t1Track?.isVisible !== false ? 'Visibles' : 'Ocultos'}
                  </button>
                </div>

                {scenes.length === 0 ? (
                  <p className="text-[11px] text-slate-400">
                    Añade al menos una escena en V1 para gestionar subtítulos.
                  </p>
                ) : (
                  <>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <div>
                        <label htmlFor="sub-scene-select" className="block text-[11px] text-slate-400 mb-1">
                          Escena
                        </label>
                        <select
                          id="sub-scene-select"
                          value={activeSubtitleScene?.id || ''}
                          onChange={(e) => setSubtitleSceneId(e.target.value)}
                          className="w-full min-h-[36px] bg-slate-950 border border-slate-700 rounded-lg px-2 text-slate-200"
                        >
                          {scenes.map((sc, i) => (
                            <option key={sc.id} value={sc.id}>
                              #{i + 1} {sc.title} ({sc.durationSeconds.toFixed(1)}s)
                            </option>
                          ))}
                        </select>
                      </div>

                      <div className="grid grid-cols-2 gap-2">
                        <div>
                          <label htmlFor="sub-color-input" className="block text-[11px] text-slate-400 mb-1">
                            Color global
                          </label>
                          <input
                            id="sub-color-input"
                            type="color"
                            value={initializedProject.settings.subtitleColor || '#ffffff'}
                            onChange={(e) =>
                              applyChangeWithHistory({
                                ...initializedProject,
                                settings: {
                                  ...initializedProject.settings,
                                  subtitleColor: e.target.value,
                                },
                              })
                            }
                            className="w-full h-[36px] bg-slate-950 border border-slate-700 rounded-lg cursor-pointer px-1"
                          />
                        </div>
                        <div>
                          <label htmlFor="sub-font-select" className="block text-[11px] text-slate-400 mb-1">
                            Tipografía
                          </label>
                          <select
                            id="sub-font-select"
                            value={initializedProject.settings.subtitleFontFamily || 'sans-serif'}
                            onChange={(e) =>
                              applyChangeWithHistory({
                                ...initializedProject,
                                settings: {
                                  ...initializedProject.settings,
                                  subtitleFontFamily: e.target.value,
                                },
                              })
                            }
                            className="w-full min-h-[36px] bg-slate-950 border border-slate-700 rounded-lg px-2 text-slate-200"
                          >
                            <option value="sans-serif">Sans</option>
                            <option value="serif">Serif</option>
                            <option value="monospace">Mono</option>
                          </select>
                        </div>
                      </div>
                    </div>

                    {/* Add Subtitle Form */}
                    {activeSubtitleScene && (
                      <div className="bg-slate-950 p-2.5 rounded-xl border border-slate-800 space-y-2">
                        <div className="flex gap-2">
                          <input
                            type="text"
                            value={newCueText}
                            onChange={(e) => setNewCueText(e.target.value)}
                            placeholder="Texto del nuevo subtítulo..."
                            className="flex-1 min-h-[36px] bg-slate-900 border border-slate-700 rounded-lg px-2.5 text-slate-100"
                          />
                          <select
                            value={newCueAnimation}
                            onChange={(e) => setNewCueAnimation(e.target.value as SubtitleAnimation)}
                            aria-label="Animación del nuevo subtítulo"
                            className="min-h-[36px] bg-slate-900 border border-slate-700 rounded-lg px-2 text-slate-200"
                          >
                            <option value="Fade">Fade</option>
                            <option value="Typewriter">Typewriter</option>
                            <option value="SlideUp">SlideUp</option>
                          </select>
                          <button
                            type="button"
                            disabled={!newCueText.trim()}
                            onClick={() => {
                              const next = TimelineEngine.addSubtitleCue(
                                initializedProject,
                                activeSubtitleScene.id,
                                {
                                  text: newCueText,
                                  animation: newCueAnimation,
                                }
                              );
                              applyChangeWithHistory(next);
                              setNewCueText('');
                            }}
                            className="min-h-[36px] px-3 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg font-semibold disabled:opacity-40"
                          >
                            Añadir
                          </button>
                        </div>
                      </div>
                    )}

                    {/* Active Scene Cues */}
                    <div className="space-y-2">
                      {activeSceneCues.length === 0 ? (
                        <p className="text-[11px] text-slate-500 italic">
                          Esta escena no tiene subtítulos definidos todavía.
                        </p>
                      ) : (
                        activeSceneCues.map((cue, idx) => (
                          <div
                            key={`${activeSubtitleScene?.id}-cue-${idx}`}
                            className="bg-slate-950 p-2.5 rounded-lg border border-slate-800 space-y-2"
                          >
                            <div className="flex items-center gap-2">
                              <input
                                type="text"
                                value={cue.text}
                                onFocus={beginSliderTransaction}
                                onBlur={commitSliderTransaction}
                                onChange={(e) => {
                                  if (!activeSubtitleScene) return;
                                  previewSliderUpdate(
                                    TimelineEngine.updateSubtitleCue(
                                      latestProjectRef.current,
                                      activeSubtitleScene.id,
                                      idx,
                                      { text: e.target.value }
                                    )
                                  );
                                }}
                                className="flex-1 min-h-[34px] bg-slate-900 border border-slate-700 rounded px-2 text-slate-100"
                              />
                              <button
                                type="button"
                                onClick={() =>
                                  seekPlayhead(activeSceneStartMs + Math.round(cue.startSeconds * 1000))
                                }
                                className="min-h-[34px] px-2 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded text-[10px]"
                                title="Saltar al momento de este subtítulo"
                              >
                                Ver
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  if (!activeSubtitleScene) return;
                                  applyChangeWithHistory(
                                    TimelineEngine.deleteSubtitleCue(
                                      initializedProject,
                                      activeSubtitleScene.id,
                                      idx
                                    )
                                  );
                                }}
                                className="min-h-[34px] px-2 text-rose-400 hover:bg-rose-950 rounded"
                                title="Eliminar subtítulo"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>

                            <div className="grid grid-cols-3 gap-2 text-[10px] font-mono text-slate-400">
                              <label className="flex flex-col gap-0.5">
                                <span>Inicio (s)</span>
                                <input
                                  type="number"
                                  min="0"
                                  step="0.2"
                                  value={cue.startSeconds}
                                  onChange={(e) => {
                                    if (!activeSubtitleScene) return;
                                    const val = parseFloat(e.target.value);
                                    if (!Number.isFinite(val)) return;
                                    applyChangeWithHistory(
                                      TimelineEngine.updateSubtitleCue(
                                        initializedProject,
                                        activeSubtitleScene.id,
                                        idx,
                                        { startSeconds: val }
                                      )
                                    );
                                  }}
                                  className="min-h-[30px] bg-slate-900 border border-slate-700 rounded px-2 text-slate-100"
                                />
                              </label>
                              <label className="flex flex-col gap-0.5">
                                <span>Duración (s)</span>
                                <input
                                  type="number"
                                  min="0.2"
                                  step="0.2"
                                  value={cue.durationSeconds}
                                  onChange={(e) => {
                                    if (!activeSubtitleScene) return;
                                    const val = parseFloat(e.target.value);
                                    if (!Number.isFinite(val)) return;
                                    applyChangeWithHistory(
                                      TimelineEngine.updateSubtitleCue(
                                        initializedProject,
                                        activeSubtitleScene.id,
                                        idx,
                                        { durationSeconds: val }
                                      )
                                    );
                                  }}
                                  className="min-h-[30px] bg-slate-900 border border-slate-700 rounded px-2 text-slate-100"
                                />
                              </label>
                              <label className="flex flex-col gap-0.5">
                                <span>Animación</span>
                                <select
                                  value={cue.animation}
                                  onChange={(e) => {
                                    if (!activeSubtitleScene) return;
                                    applyChangeWithHistory(
                                      TimelineEngine.updateSubtitleCue(
                                        initializedProject,
                                        activeSubtitleScene.id,
                                        idx,
                                        { animation: e.target.value as SubtitleAnimation }
                                      )
                                    );
                                  }}
                                  className="min-h-[30px] bg-slate-900 border border-slate-700 rounded px-1.5 text-slate-100"
                                >
                                  <option value="Fade">Fade</option>
                                  <option value="Typewriter">Typewriter</option>
                                  <option value="SlideUp">SlideUp</option>
                                </select>
                              </label>
                            </div>
                          </div>
                        ))
                      )}
                    </div>
                  </>
                )}
              </div>
            )}

            {/* 5. TRANSFORMAR / ENCUADRE & CAPAS */}
            {activeCategory === 'transformar' && (
              <div className="space-y-3.5">
                <div className="flex items-center justify-between border-b border-slate-800 pb-2">
                  <h3 className="font-semibold text-slate-200">
                    Encuadre, Transformación & Capas
                  </h3>
                  {canEditVisualClip && activeClip && (
                    <button
                      type="button"
                      onClick={() =>
                        updateActiveClip({
                          framing: 'cover',
                          opacity: 1,
                          transform: { x: 0, y: 0, scale: 1, rotation: 0 },
                        })
                      }
                      className="min-h-[30px] px-2 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded flex items-center gap-1 text-[10px]"
                    >
                      <RotateCcw className="w-3 h-3" />
                      <span>Restablecer</span>
                    </button>
                  )}
                </div>

                {canEditVisualClip && activeClip ? (
                  <div className="bg-slate-950 p-3 rounded-xl border border-slate-800 space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] text-slate-400">Modo de encuadre</span>
                      <div className="flex gap-1.5">
                        {(
                          [
                            { id: 'cover', label: 'Llenar (Cover)' },
                            { id: 'contain', label: 'Ajustar (Contain)' },
                          ] as const
                        ).map((opt) => (
                          <button
                            type="button"
                            key={opt.id}
                            onClick={() => updateActiveClip({ framing: opt.id })}
                            className={`min-h-[32px] px-2.5 rounded-lg border text-[11px] font-medium ${
                              (activeClip.framing ?? 'cover') === opt.id
                                ? 'bg-indigo-600 border-indigo-400 text-white'
                                : 'bg-slate-900 border-slate-700 text-slate-300'
                            }`}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="grid grid-cols-2 gap-3 text-[11px]">
                      <div>
                        <div className="flex justify-between text-slate-400 mb-0.5">
                          <span>Escala</span>
                          <span className="font-mono">{(activeClip.transform?.scale ?? 1).toFixed(2)}x</span>
                        </div>
                        <input
                          type="range"
                          min="0.25"
                          max="2.5"
                          step="0.05"
                          value={activeClip.transform?.scale ?? 1}
                          onPointerDown={beginSliderTransaction}
                          onPointerUp={commitSliderTransaction}
                          onBlur={commitSliderTransaction}
                          onChange={(e) =>
                            previewActiveClipSlider({
                              transform: {
                                x: activeClip.transform?.x ?? 0,
                                y: activeClip.transform?.y ?? 0,
                                scale: parseFloat(e.target.value),
                                rotation: activeClip.transform?.rotation ?? 0,
                              },
                            })
                          }
                          className="w-full accent-indigo-500"
                        />
                      </div>

                      <div>
                        <div className="flex justify-between text-slate-400 mb-0.5">
                          <span>Opacidad</span>
                          <span className="font-mono">{Math.round((activeClip.opacity ?? 1) * 100)}%</span>
                        </div>
                        <input
                          type="range"
                          min="0"
                          max="100"
                          value={Math.round((activeClip.opacity ?? 1) * 100)}
                          onPointerDown={beginSliderTransaction}
                          onPointerUp={commitSliderTransaction}
                          onBlur={commitSliderTransaction}
                          onChange={(e) =>
                            previewActiveClipSlider({ opacity: parseInt(e.target.value, 10) / 100 })
                          }
                          className="w-full accent-indigo-500"
                        />
                      </div>

                      <div>
                        <div className="flex justify-between text-slate-400 mb-0.5">
                          <span>Posición X</span>
                          <span className="font-mono">{activeClip.transform?.x ?? 0}px</span>
                        </div>
                        <input
                          type="range"
                          min="-400"
                          max="400"
                          step="10"
                          value={activeClip.transform?.x ?? 0}
                          onPointerDown={beginSliderTransaction}
                          onPointerUp={commitSliderTransaction}
                          onBlur={commitSliderTransaction}
                          onChange={(e) =>
                            previewActiveClipSlider({
                              transform: {
                                x: parseInt(e.target.value, 10),
                                y: activeClip.transform?.y ?? 0,
                                scale: activeClip.transform?.scale ?? 1,
                                rotation: activeClip.transform?.rotation ?? 0,
                              },
                            })
                          }
                          className="w-full accent-indigo-500"
                        />
                      </div>

                      <div>
                        <div className="flex justify-between text-slate-400 mb-0.5">
                          <span>Posición Y</span>
                          <span className="font-mono">{activeClip.transform?.y ?? 0}px</span>
                        </div>
                        <input
                          type="range"
                          min="-300"
                          max="300"
                          step="10"
                          value={activeClip.transform?.y ?? 0}
                          onPointerDown={beginSliderTransaction}
                          onPointerUp={commitSliderTransaction}
                          onBlur={commitSliderTransaction}
                          onChange={(e) =>
                            previewActiveClipSlider({
                              transform: {
                                x: activeClip.transform?.x ?? 0,
                                y: parseInt(e.target.value, 10),
                                scale: activeClip.transform?.scale ?? 1,
                                rotation: activeClip.transform?.rotation ?? 0,
                              },
                            })
                          }
                          className="w-full accent-indigo-500"
                        />
                      </div>

                      <div className="col-span-2">
                        <div className="flex justify-between text-slate-400 mb-0.5">
                          <span>Rotación</span>
                          <span className="font-mono">{activeClip.transform?.rotation ?? 0}°</span>
                        </div>
                        <input
                          type="range"
                          min="-180"
                          max="180"
                          step="1"
                          value={activeClip.transform?.rotation ?? 0}
                          onPointerDown={beginSliderTransaction}
                          onPointerUp={commitSliderTransaction}
                          onBlur={commitSliderTransaction}
                          onChange={(e) =>
                            previewActiveClipSlider({
                              transform: {
                                x: activeClip.transform?.x ?? 0,
                                y: activeClip.transform?.y ?? 0,
                                scale: activeClip.transform?.scale ?? 1,
                                rotation: parseInt(e.target.value, 10),
                              },
                            })
                          }
                          className="w-full accent-indigo-500"
                        />
                      </div>
                    </div>
                  </div>
                ) : (
                  <p className="text-[11px] text-slate-400">
                    Selecciona un clip visual en V1 o V2 para ajustar su encuadre, escala y posición.
                  </p>
                )}

                {/* Track Layer Visibility / Lock Summary */}
                <div className="bg-slate-950 p-3 rounded-xl border border-slate-800 space-y-2">
                  <span className="text-[11px] font-semibold text-slate-300">Capas del Timeline</span>
                  <div className="space-y-1.5">
                    {tracks.map((tr) => (
                      <div
                        key={tr.id}
                        className="flex items-center justify-between text-[11px] px-2 py-1.5 rounded bg-slate-900 border border-slate-800"
                      >
                        <span className="text-slate-200 truncate">
                          {tr.name} ({tr.clips.length})
                        </span>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => handleToggleVisibility(tr.id)}
                            className={`px-2 py-0.5 rounded border text-[10px] ${
                              tr.isVisible
                                ? 'border-slate-700 text-slate-300'
                                : 'border-rose-700 bg-rose-950 text-rose-300'
                            }`}
                          >
                            {tr.isVisible ? 'Visible' : 'Oculta'}
                          </button>
                          <button
                            type="button"
                            onClick={() => handleToggleLock(tr.id)}
                            className={`px-2 py-0.5 rounded border text-[10px] ${
                              tr.isLocked
                                ? 'border-amber-700 bg-amber-950 text-amber-300'
                                : 'border-slate-700 text-slate-400'
                            }`}
                          >
                            {tr.isLocked ? 'Bloq.' : 'Libre'}
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {/* 6. COLOR & FILTROS (REAL RENDER PARITY) */}
            {activeCategory === 'color' && (
              <div className="space-y-3.5">
                <div className="flex items-center justify-between border-b border-slate-800 pb-2">
                  <h3 className="font-semibold text-slate-200">
                    Color & Filtros ({activeClip?.name || 'Clip'})
                  </h3>
                  {canEditVisualClip && activeClip && (
                    <button
                      type="button"
                      onClick={() =>
                        updateActiveClip({
                          filterPreset: 'none',
                          colorAdjustments: {
                            brightness: 0,
                            contrast: 1,
                            saturation: 1,
                            temperature: 0,
                            vignette: 0,
                          },
                        })
                      }
                      className="min-h-[30px] px-2 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded flex items-center gap-1 text-[10px]"
                    >
                      <RotateCcw className="w-3 h-3" />
                      <span>Restablecer</span>
                    </button>
                  )}
                </div>

                {canEditVisualClip && activeClip ? (
                  <>
                    <div className="space-y-2">
                      <span className="text-[11px] font-semibold text-slate-300">
                        Filtros estilísticos (Preview + Exportación)
                      </span>
                      <div className="grid grid-cols-2 gap-2">
                        {FILTER_PRESETS.map((preset) => {
                          const selected = (activeClip.filterPreset ?? 'none') === preset.id;
                          return (
                            <button
                              type="button"
                              key={preset.id}
                              onClick={() => updateActiveClip({ filterPreset: preset.id })}
                              className={`min-h-[40px] p-2 rounded-lg border text-left transition-colors ${
                                selected
                                  ? 'bg-indigo-600 border-indigo-400 text-white'
                                  : 'bg-slate-950 border-slate-800 text-slate-300 hover:border-slate-700'
                              }`}
                            >
                              <div className="font-medium text-[11px]">{preset.label}</div>
                              <div className="text-[10px] opacity-75">{preset.hint}</div>
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    <div className="bg-slate-950 p-3 rounded-xl border border-slate-800 space-y-3 text-[11px]">
                      <div>
                        <div className="flex justify-between text-slate-300 mb-0.5">
                          <span>Exposición / Brillo</span>
                          <span className="font-mono">
                            {((activeClip.colorAdjustments?.brightness ?? 0) * 100).toFixed(0)}%
                          </span>
                        </div>
                        <input
                          type="range"
                          min="-50"
                          max="50"
                          step="1"
                          value={Math.round((activeClip.colorAdjustments?.brightness ?? 0) * 100)}
                          aria-label="Brillo del clip"
                          onPointerDown={beginSliderTransaction}
                          onPointerUp={commitSliderTransaction}
                          onBlur={commitSliderTransaction}
                          onChange={(e) =>
                            previewActiveClipSlider({
                              colorAdjustments: {
                                brightness: parseInt(e.target.value, 10) / 100,
                                contrast: activeClip.colorAdjustments?.contrast ?? 1,
                                saturation: activeClip.colorAdjustments?.saturation ?? 1,
                                temperature: activeClip.colorAdjustments?.temperature ?? 0,
                                vignette: activeClip.colorAdjustments?.vignette ?? 0,
                              },
                            })
                          }
                          className="w-full accent-indigo-500"
                        />
                      </div>

                      <div>
                        <div className="flex justify-between text-slate-300 mb-0.5">
                          <span>Contraste</span>
                          <span className="font-mono">
                            {Math.round((activeClip.colorAdjustments?.contrast ?? 1) * 100)}%
                          </span>
                        </div>
                        <input
                          type="range"
                          min="50"
                          max="180"
                          step="2"
                          value={Math.round((activeClip.colorAdjustments?.contrast ?? 1) * 100)}
                          aria-label="Contraste del clip"
                          onPointerDown={beginSliderTransaction}
                          onPointerUp={commitSliderTransaction}
                          onBlur={commitSliderTransaction}
                          onChange={(e) =>
                            previewActiveClipSlider({
                              colorAdjustments: {
                                brightness: activeClip.colorAdjustments?.brightness ?? 0,
                                contrast: parseInt(e.target.value, 10) / 100,
                                saturation: activeClip.colorAdjustments?.saturation ?? 1,
                                temperature: activeClip.colorAdjustments?.temperature ?? 0,
                                vignette: activeClip.colorAdjustments?.vignette ?? 0,
                              },
                            })
                          }
                          className="w-full accent-indigo-500"
                        />
                      </div>

                      <div>
                        <div className="flex justify-between text-slate-300 mb-0.5">
                          <span>Saturación</span>
                          <span className="font-mono">
                            {Math.round((activeClip.colorAdjustments?.saturation ?? 1) * 100)}%
                          </span>
                        </div>
                        <input
                          type="range"
                          min="0"
                          max="200"
                          step="5"
                          value={Math.round((activeClip.colorAdjustments?.saturation ?? 1) * 100)}
                          aria-label="Saturación del clip"
                          onPointerDown={beginSliderTransaction}
                          onPointerUp={commitSliderTransaction}
                          onBlur={commitSliderTransaction}
                          onChange={(e) =>
                            previewActiveClipSlider({
                              colorAdjustments: {
                                brightness: activeClip.colorAdjustments?.brightness ?? 0,
                                contrast: activeClip.colorAdjustments?.contrast ?? 1,
                                saturation: parseInt(e.target.value, 10) / 100,
                                temperature: activeClip.colorAdjustments?.temperature ?? 0,
                                vignette: activeClip.colorAdjustments?.vignette ?? 0,
                              },
                            })
                          }
                          className="w-full accent-indigo-500"
                        />
                      </div>
                    </div>
                  </>
                ) : (
                  <p className="text-[11px] text-slate-400">
                    Selecciona un clip visual en V1 o V2 para ajustar su filtro y color.
                  </p>
                )}
              </div>
            )}

            {/* 7. TRANSICIONES, VELOCIDAD Y ANIMACIÓN */}
            {activeCategory === 'transiciones' && (
              <div className="space-y-3.5 max-h-[600px] overflow-y-auto pr-1">
                <div className="flex items-center justify-between border-b border-slate-800 pb-2">
                  <h3 className="font-semibold text-slate-200">
                    Transiciones, Velocidad & Movimiento
                  </h3>
                  <span className="text-[10px] font-mono text-indigo-400">
                    {activeClip?.transition?.type || 'cut'}
                  </span>
                </div>

                {!activeClip ? (
                  <p className="text-[11px] text-slate-400">
                    Selecciona un clip del timeline para configurar su transición o velocidad.
                  </p>
                ) : (
                  <>
                    {/* Transition Options */}
                    {isSequentialV1 && activeClipIndex === 0 ? (
                      <p className="text-[11px] text-slate-400 bg-slate-950 border border-slate-800 rounded-lg p-2.5">
                        El primer clip de V1 siempre inicia sin transición de entrada previa. Selecciona el segundo clip o posterior para aplicar una transición entre escenas.
                      </p>
                    ) : (
                      <div className="space-y-2.5 bg-slate-950 p-3 rounded-xl border border-slate-800">
                        <div className="grid grid-cols-2 gap-1.5">
                          {TRANSITION_OPTIONS.map((t) => (
                            <button
                              type="button"
                              key={t.id}
                              onClick={() => {
                                const prevClip =
                                  activeClipIndex > 0 ? activeTrack?.clips[activeClipIndex - 1] : undefined;
                                updateActiveClip({
                                  transition:
                                    t.id === 'cut'
                                      ? undefined
                                      : {
                                          id: activeClip.transition?.id || `trans-${activeClip.id}`,
                                          type: t.id,
                                          durationMs: activeClip.transition?.durationMs ?? 700,
                                          easing: activeClip.transition?.easing ?? 'ease-in-out',
                                          ...(prevClip ? { fromClipId: prevClip.id } : {}),
                                          toClipId: activeClip.id,
                                        },
                                });
                              }}
                              className={`min-h-[34px] px-2 py-1.5 rounded-lg border text-[11px] font-medium transition-colors text-left ${
                                (activeClip.transition?.type ?? 'cut') === t.id
                                  ? 'bg-indigo-600 border-indigo-400 text-white'
                                  : 'bg-slate-900 border-slate-800 text-slate-300 hover:bg-slate-800'
                              }`}
                            >
                              {t.label}
                            </button>
                          ))}
                        </div>

                        {activeClip.transition && activeClip.transition.type !== 'cut' && (
                          <div className="grid grid-cols-2 gap-2.5 pt-1 text-[11px]">
                            <div>
                              <div className="flex justify-between text-slate-400 mb-0.5">
                                <span>Duración</span>
                                <span className="font-mono">
                                  {((activeClip.transition.durationMs ?? 700) / 1000).toFixed(2)}s
                                </span>
                              </div>
                              <input
                                type="range"
                                min="200"
                                max="2500"
                                step="100"
                                value={activeClip.transition.durationMs ?? 700}
                                onPointerDown={beginSliderTransaction}
                                onPointerUp={commitSliderTransaction}
                                onBlur={commitSliderTransaction}
                                onChange={(e) =>
                                  previewActiveClipSlider({
                                    transition: {
                                      ...activeClip.transition!,
                                      durationMs: parseInt(e.target.value, 10),
                                    },
                                  })
                                }
                                className="w-full accent-indigo-500"
                              />
                            </div>
                            <div>
                              <label htmlFor="trans-easing-select" className="block text-slate-400 mb-0.5">
                                Curva (Easing)
                              </label>
                              <select
                                id="trans-easing-select"
                                value={activeClip.transition.easing ?? 'ease-in-out'}
                                onChange={(e) =>
                                  updateActiveClip({
                                    transition: {
                                      ...activeClip.transition!,
                                      easing: e.target.value as EasingCurve,
                                    },
                                  })
                                }
                                className="w-full min-h-[32px] bg-slate-900 border border-slate-700 rounded px-2 text-slate-200"
                              >
                                <option value="linear">Lineal</option>
                                <option value="ease-in">Ease In</option>
                                <option value="ease-out">Ease Out</option>
                                <option value="ease-in-out">Ease In-Out</option>
                              </select>
                            </div>
                          </div>
                        )}
                      </div>
                    )}

                    {/* Playback Rate */}
                    <div className="bg-slate-950 p-3 rounded-xl border border-slate-800 space-y-2">
                      <div className="flex justify-between text-[11px]">
                        <span className="text-slate-300 font-semibold">Velocidad del clip</span>
                        <span className="font-mono text-indigo-300">{(activeClip.speed ?? 1).toFixed(2)}x</span>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {[0.5, 0.75, 1, 1.25, 1.5, 2].map((rate) => (
                          <button
                            type="button"
                            key={rate}
                            onClick={() => updateActiveClip({ speed: rate })}
                            className={`min-h-[32px] px-2.5 rounded border text-[11px] font-mono ${
                              Math.abs((activeClip.speed ?? 1) - rate) < 0.01
                                ? 'bg-indigo-600 border-indigo-400 text-white'
                                : 'bg-slate-900 border-slate-700 text-slate-300'
                            }`}
                          >
                            {rate}x
                          </button>
                        ))}
                      </div>
                    </div>

                    {/* Scene Camera Motion (if linked V1 scene) */}
                    {linkedV1Scene && (
                      <div className="bg-slate-950 p-3 rounded-xl border border-slate-800 space-y-2">
                        <span className="text-[11px] font-semibold text-slate-300 block">
                          Movimiento de cámara de escena
                        </span>
                        <div className="flex flex-wrap gap-1.5">
                          {CAMERA_MOTIONS.map((cm) => (
                            <button
                              type="button"
                              key={cm.id}
                              onClick={() => {
                                const nextScenes = scenes.map((sc) =>
                                  sc.id === linkedV1Scene.id ? { ...sc, cameraMotion: cm.id } : sc
                                );
                                applyChangeWithHistory({
                                  ...initializedProject,
                                  script: { ...initializedProject.script, scenes: nextScenes },
                                });
                              }}
                              className={`min-h-[32px] px-2.5 rounded border text-[11px] ${
                                linkedV1Scene.cameraMotion === cm.id
                                  ? 'bg-indigo-600 border-indigo-400 text-white'
                                  : 'bg-slate-900 border-slate-700 text-slate-300'
                              }`}
                            >
                              {cm.label}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Keyframe Presets */}
                    {canEditVisualClip && (
                      <div className="bg-slate-950 p-3 rounded-xl border border-slate-800 space-y-2">
                        <div className="flex items-center justify-between">
                          <span className="text-[11px] font-semibold text-slate-300">
                            Curvas por Keyframes ({activeClip.animations?.length || 0})
                          </span>
                          {(activeClip.animations?.length ?? 0) > 0 && (
                            <button
                              type="button"
                              onClick={() => updateActiveClip({ animations: [] })}
                              className="text-[10px] text-rose-400 hover:text-rose-300"
                            >
                              Quitar curvas
                            </button>
                          )}
                        </div>
                        <div className="grid grid-cols-2 gap-1.5">
                          {(
                            [
                              { label: 'Zoom Suave (1.0 -> 1.25)', prop: 'scale', k1: 1.0, k2: 1.25 },
                              { label: 'Desvanecer (1.0 -> 0.0)', prop: 'opacity', k1: 1.0, k2: 0.0 },
                              { label: 'Paneo Derecha (0 -> 60px)', prop: 'positionX', k1: 0, k2: 60 },
                              { label: 'Paneo Arriba (0 -> -40px)', prop: 'positionY', k1: 0, k2: -40 },
                            ] as Array<{ label: string; prop: KeyframeProperty; k1: number; k2: number }>
                          ).map((preset, idx) => (
                            <button
                              type="button"
                              key={idx}
                              onClick={() => {
                                const dur = activeClip.durationMs || 5000;
                                const newAnim = {
                                  property: preset.prop,
                                  keyframes: [
                                    { id: `k1-${Date.now()}`, timeOffsetMs: 0, value: preset.k1, easing: 'ease-in-out' as const },
                                    { id: `k2-${Date.now()}`, timeOffsetMs: dur, value: preset.k2, easing: 'ease-in-out' as const },
                                  ],
                                };
                                updateActiveClip({
                                  animations: [
                                    ...(activeClip.animations || []).filter((a) => a.property !== preset.prop),
                                    newAnim,
                                  ],
                                });
                              }}
                              className="min-h-[36px] p-2 bg-slate-900 border border-slate-800 rounded-lg text-slate-300 hover:border-indigo-500 text-[11px] text-left transition-colors"
                            >
                              {preset.label}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
