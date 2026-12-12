// Timeline & Clip Manipulation Engine (Phase 7C + Phase E Functional Editor Core)
// Provides pure functions for rational-timebase clip editing, scene/subtitle/EDL sync,
// safe media assignment/deletion, and an immutable Undo/Redo history stack preserving Blob/File.

import {
  MediaAsset,
  Project,
  Scene,
  SubtitleAnimation,
  SubtitleCue,
  TimelineClip,
  TimelineTrack,
  TransitionType,
} from '../../types';
import type { Timebase } from '../../types/edl';
import {
  createTimebase,
  framesToMs,
  msToFrames,
  normalizeRationalFps,
} from '../../engine/edl/timebase';
import { buildTimeline, subtitleCues, subtitleSlotDefaults } from '../../engine/renderEngine';
import { MediaStore } from '../media/mediaStore';

function sanitizePersistentUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  if (url.trim().toLowerCase().startsWith('blob:')) return undefined;
  return url;
}

function mapSceneTransitionToClipType(transition: Scene['transition'] | undefined): TransitionType {
  switch (transition) {
    case 'Fade':
      return 'fade';
    case 'Slide':
      return 'slide-left';
    case 'Zoom':
      return 'zoom-in';
    case 'Cut':
    default:
      return 'cut';
  }
}

function mapClipTransitionToSceneType(type: TransitionType | undefined): Scene['transition'] {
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
    default:
      return 'Fade';
  }
}

function findNonOverlappingStartMs(
  existingClips: TimelineClip[],
  desiredStartMs: number,
  durationMs: number
): number {
  const sorted = [...existingClips].sort((a, b) => a.startMs - b.startMs);
  let candidate = Math.max(0, Math.round(desiredStartMs));
  for (const clip of sorted) {
    const clipEnd = clip.startMs + clip.durationMs;
    if (candidate < clipEnd && clip.startMs < candidate + durationMs) {
      candidate = clipEnd;
    }
  }
  return candidate;
}

function ensureTrackPresent(tracks: TimelineTrack[], trackId: string): TimelineTrack[] {
  if (tracks.some((t) => t.id === trackId)) return tracks;
  const trackName =
    trackId === 'track-v1'
      ? 'Video 1 (Base)'
      : trackId === 'track-v2'
      ? 'Video 2 (Capas / Overlays)'
      : trackId === 'track-a1'
      ? 'Audio 1 (Locución)'
      : trackId === 'track-a2'
      ? 'Audio 2 (Música)'
      : trackId === 'track-a3'
      ? 'Audio 3 (Efectos)'
      : trackId === 'track-t1'
      ? 'Texto 1 (Subtítulos)'
      : `Pista ${trackId}`;
  const trackType: TimelineTrack['type'] = trackId.startsWith('track-a')
    ? 'audio'
    : trackId.startsWith('track-t')
    ? 'text'
    : 'video';
  return [
    ...tracks,
    {
      id: trackId,
      name: trackName,
      type: trackType,
      order: tracks.length,
      isMuted: false,
      isLocked: false,
      isVisible: true,
      clips: [],
    },
  ];
}

function normalizeSceneSubtitlesList(scene: Scene): SubtitleCue[] {
  const entries = scene.subtitles ?? [];
  const defaults = subtitleSlotDefaults(scene);
  const cues: SubtitleCue[] = [];
  entries.forEach((entry, idx) => {
    const text = typeof entry === 'string' ? entry : entry.text ?? '';
    if (!text.trim()) return;
    const def = defaults[idx] ?? { start: 0, duration: Math.max(0.5, scene.durationSeconds) };
    if (typeof entry === 'string') {
      cues.push({
        text,
        startSeconds: Number(def.start.toFixed(3)),
        durationSeconds: Number(def.duration.toFixed(3)),
        animation: 'Fade',
      });
    } else {
      cues.push({
        text: entry.text,
        startSeconds:
          entry.startSeconds !== undefined && Number.isFinite(entry.startSeconds)
            ? entry.startSeconds
            : Number(def.start.toFixed(3)),
        durationSeconds:
          entry.durationSeconds !== undefined && Number.isFinite(entry.durationSeconds)
            ? entry.durationSeconds
            : Number(def.duration.toFixed(3)),
        animation: entry.animation ?? 'Fade',
      });
    }
  });
  return cues;
}

export class TimelineEngine {
  /**
   * Resolves the exact rational Timebase from project settings (supports 23.976, 24, 25, 29.97, 30, 50, 59.94, 60).
   */
  public static resolveProjectTimebase(project: Project): Timebase {
    const rational = normalizeRationalFps(
      project.settings?.fpsRational ?? project.settings?.fps ?? 30
    );
    return createTimebase(rational);
  }

  /**
   * Returns nominal single-frame duration in milliseconds for fine stepping in the editor.
   */
  public static getFrameStepMs(project: Project): number {
    const tb = this.resolveProjectTimebase(project);
    return Math.max(1, framesToMs(1, tb));
  }

  /**
   * Snaps a millisecond timestamp or duration to the nearest integer frame in the project's rational timebase.
   */
  public static snapMsToTimebase(ms: number, project: Project, minFrames = 0): number {
    const tb = this.resolveProjectTimebase(project);
    const frames = msToFrames(Math.max(0, ms), tb, minFrames);
    return framesToMs(frames, tb);
  }

  /**
   * Inserts an imported MediaAsset directly as a clip into the timeline.
   */
  public static insertMediaAssetAsClip(
    project: Project,
    asset: MediaAsset,
    targetTrackId?: string,
    playheadMs: number = 0
  ): Project {
    const updated = this.ensureTimeline(project);
    const chosenTrackId =
      targetTrackId || (asset.type === 'audio' ? 'track-a1' : 'track-v1');

    const rawDurationMs = asset.durationSeconds
      ? Math.round(asset.durationSeconds * 1000)
      : asset.type === 'image'
      ? 5000
      : 3000;
    const durationMs = Math.max(250, this.snapMsToTimebase(rawDurationMs, updated, 1) || rawDurationMs);

    const tracksWithTarget = ensureTrackPresent(updated.timeline!.tracks, chosenTrackId);
    const targetTrack = tracksWithTarget.find((t) => t.id === chosenTrackId)!;
    if (targetTrack.isLocked) return updated;

    let startMs = this.snapMsToTimebase(Math.max(0, playheadMs), updated, 0);
    if (chosenTrackId === 'track-v1') {
      const lastEnd = targetTrack.clips.reduce(
        (max, c) => Math.max(max, c.startMs + c.durationMs),
        0
      );
      startMs = lastEnd;
    } else if (targetTrack.type === 'video') {
      startMs = findNonOverlappingStartMs(targetTrack.clips, startMs, durationMs);
    }

    const uniqueId = `clip-${asset.id}-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
    const sceneId =
      chosenTrackId === 'track-v1'
        ? `scene-media-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`
        : undefined;

    const newClip: TimelineClip = {
      id: uniqueId,
      name: asset.name,
      trackId: chosenTrackId,
      ...(sceneId ? { sceneId } : {}),
      assetId: asset.id,
      type: asset.type === 'audio' ? 'audio' : asset.type === 'video' ? 'video' : 'image',
      startMs,
      durationMs,
      offsetMs: 0,
      opacity: 1.0,
      volume: 1.0,
      speed: 1.0,
      framing: 'cover',
      transform: { x: 0, y: 0, scale: 1.0, rotation: 0 },
      colorAdjustments: {
        brightness: 0,
        contrast: 1.0,
        saturation: 1.0,
        temperature: 0,
        vignette: 0,
      },
    };

    let nextProject = updated;
    if (sceneId) {
      const durationSeconds = Number(Math.max(0.1, durationMs / 1000).toFixed(6));
      const newScene: Scene = {
        id: sceneId,
        title: asset.name.replace(/\.[^/.]+$/, '') || asset.name,
        narrationText: '',
        visualIntent: `Clip de ${asset.type === 'video' ? 'vídeo' : 'imagen'}: ${asset.name}`,
        cameraMotion: 'Static',
        transition: 'Cut',
        durationSeconds,
        ...(asset.type === 'video' ? { videoAssetId: asset.id } : { imageAssetId: asset.id }),
      };
      nextProject = {
        ...updated,
        script: {
          ...updated.script,
          scenes: [...(updated.script?.scenes || []), newScene],
        },
      };
    }

    const tracks = tracksWithTarget.map((t) => {
      if (t.id !== chosenTrackId) return t;
      const clips = [...t.clips, newClip].sort((a, b) => a.startMs - b.startMs);
      return { ...t, clips };
    });

    return this.syncScenesFromTimeline({
      ...nextProject,
      timeline: { ...nextProject.timeline!, tracks },
    });
  }

  /**
   * Inserts a customizable text/title overlay clip on track-v2 without illegal overlap.
   */
  public static insertTextOverlayClip(
    project: Project,
    playheadMs: number = 0,
    options: {
      text?: string;
      durationMs?: number;
      fontSize?: number;
      color?: string;
      backgroundColor?: string;
      y?: number;
    } = {}
  ): { project: Project; clipId: string } {
    const updated = this.ensureTimeline(project);
    const tracksWithV2 = ensureTrackPresent(updated.timeline!.tracks, 'track-v2');
    const v2 = tracksWithV2.find((t) => t.id === 'track-v2')!;
    if (v2.isLocked) {
      return { project: updated, clipId: '' };
    }

    const durationMs = Math.max(
      250,
      this.snapMsToTimebase(options.durationMs ?? 4000, updated, 1) || 4000
    );
    const startMs = findNonOverlappingStartMs(
      v2.clips,
      this.snapMsToTimebase(Math.max(0, playheadMs), updated, 0),
      durationMs
    );
    const clipId = `clip-text-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
    const textPayload = options.text?.trim() || 'Título';

    const textClip: TimelineClip = {
      id: clipId,
      name: textPayload.slice(0, 28) || 'Texto',
      trackId: 'track-v2',
      type: 'text',
      startMs,
      durationMs,
      offsetMs: 0,
      opacity: 1.0,
      speed: 1.0,
      transform: {
        x: 0,
        y: options.y ?? 0,
        scale: 1.0,
        rotation: 0,
      },
      textPayload,
      textStyle: {
        fontSize: options.fontSize ?? 42,
        color: options.color ?? '#ffffff',
        ...(options.backgroundColor ? { backgroundColor: options.backgroundColor } : {}),
      },
    };

    const tracks = tracksWithV2.map((t) =>
      t.id === 'track-v2'
        ? { ...t, clips: [...t.clips, textClip].sort((a, b) => a.startMs - b.startMs) }
        : t
    );

    return {
      clipId,
      project: {
        ...updated,
        timeline: { ...updated.timeline!, tracks },
      },
    };
  }

  /**
   * Ensure a project has a populated timeline model initialized from its scenes if missing.
   * Maintains 100% backward compatibility with prior projects while preserving assetIds, colorGrade and subtitles.
   */
  public static ensureTimeline(project: Project): Project {
    if (project.timeline && project.timeline.tracks && project.timeline.tracks.length > 0) {
      return project;
    }

    const scenes = project.script?.scenes || [];
    let currentStartMs = 0;

    const v1Clips: TimelineClip[] = [];
    const a1Clips: TimelineClip[] = [];
    const t1Clips: TimelineClip[] = [];

    scenes.forEach((sc, idx) => {
      const durationMs = Math.max(1, Math.round(sc.durationSeconds * 1000));
      const assetId = sc.videoAssetId ?? sc.imageAssetId;
      const clipType: TimelineClip['type'] = sc.videoAssetId || (!sc.imageUrl && !sc.imageAssetId && sc.videoUrl)
        ? 'video'
        : 'image';

      // Video track clip (V1)
      v1Clips.push({
        id: `clip-v1-${sc.id || idx}`,
        name: sc.title,
        trackId: 'track-v1',
        sceneId: sc.id,
        ...(assetId ? { assetId } : {}),
        type: clipType,
        ...(sc.videoAssetId ? { loopSource: true } : {}),
        startMs: currentStartMs,
        durationMs,
        offsetMs: 0,
        opacity: 1.0,
        volume: sc.videoVolume ?? 1.0,
        speed: 1.0,
        muteOriginalAudio: Boolean(sc.muteOriginalAudio),
        framing: 'cover',
        transform: { x: 0, y: 0, scale: 1.0, rotation: 0 },
        colorAdjustments: {
          brightness: sc.colorGrade?.brightness !== undefined ? sc.colorGrade.brightness - 1 : 0,
          contrast: sc.colorGrade?.contrast ?? 1.0,
          saturation: sc.colorGrade?.saturation ?? 1.0,
          temperature: 0,
          vignette: 0,
        },
        ...(idx > 0 && sc.transition && sc.transition !== 'Cut'
          ? {
              transition: {
                id: `trans-init-${sc.id || idx}`,
                type: mapSceneTransitionToClipType(sc.transition),
                durationMs: Math.round((sc.transitionDurationSeconds ?? 0.5) * 1000),
                easing: 'ease-in-out' as const,
                fromClipId: `clip-v1-${scenes[idx - 1].id || idx - 1}`,
                toClipId: `clip-v1-${sc.id || idx}`,
              },
            }
          : {}),
      });

      // Audio track clip (A1)
      a1Clips.push({
        id: `clip-a1-${sc.id || idx}`,
        name: `${sc.title} (Voz)`,
        trackId: 'track-a1',
        sceneId: sc.id,
        ...(sc.narrationAssetId ? { assetId: sc.narrationAssetId } : {}),
        type: 'audio',
        startMs: currentStartMs,
        durationMs,
        offsetMs: 0,
        volume: 1.0,
        speed: 1.0,
        textPayload: sc.narrationText,
      });

      // Subtitle track clip (T1) — honor explicit Scene.subtitles cues when present
      const explicitCues = subtitleCues(sc);
      if (explicitCues.length > 0) {
        explicitCues.forEach((cue, cueIdx) => {
          const cueStartMs = currentStartMs + Math.round(cue.start * 1000);
          const cueDurMs = Math.max(100, Math.round((cue.end - cue.start) * 1000));
          t1Clips.push({
            id: `clip-t1-${sc.id || idx}-${cueIdx}`,
            name: cue.text.slice(0, 32) || `Sub #${t1Clips.length + 1}`,
            trackId: 'track-t1',
            sceneId: sc.id,
            type: 'caption',
            startMs: cueStartMs,
            durationMs: cueDurMs,
            offsetMs: 0,
            textPayload: cue.text,
          });
        });
      } else {
        t1Clips.push({
          id: `clip-t1-${sc.id || idx}`,
          name: `Sub #${idx + 1}`,
          trackId: 'track-t1',
          sceneId: sc.id,
          type: 'caption',
          startMs: currentStartMs,
          durationMs,
          offsetMs: 0,
          textPayload: sc.narrationText,
        });
      }

      currentStartMs += durationMs;
    });

    const tracks: TimelineTrack[] = [
      {
        id: 'track-v1',
        name: 'Video 1 (Base)',
        type: 'video',
        order: 0,
        isMuted: false,
        isLocked: false,
        isVisible: true,
        clips: v1Clips,
      },
      {
        id: 'track-v2',
        name: 'Video 2 (Capas / Overlays)',
        type: 'video',
        order: 1,
        isMuted: false,
        isLocked: false,
        isVisible: true,
        clips: [],
      },
      {
        id: 'track-a1',
        name: 'Audio 1 (Locución)',
        type: 'audio',
        order: 2,
        isMuted: false,
        isLocked: false,
        isVisible: true,
        clips: a1Clips,
      },
      {
        id: 'track-t1',
        name: 'Texto 1 (Subtítulos)',
        type: 'text',
        order: 3,
        isMuted: false,
        isLocked: false,
        isVisible: true,
        clips: t1Clips,
      },
    ];

    return {
      ...project,
      timeline: {
        tracks,
        activeTrackId: 'track-v1',
        markers: [],
      },
    };
  }

  /**
   * Synchronizes timeline modifications back to the project's scenes array and keeps subtitle track consistent.
   */
  public static syncScenesFromTimeline(project: Project): Project {
    const v1Track = project.timeline?.tracks.find((t) => t.id === 'track-v1');
    if (!v1Track) return project;

    const sceneMap = new Map<string, Scene>();
    (project.script?.scenes || []).forEach((sc) => sceneMap.set(sc.id, sc));

    const assetById = new Map<string, MediaAsset>();
    (project.mediaAssets || []).forEach((a) => assetById.set(a.id, a));

    const updatedScenes: Scene[] = v1Track.clips.map((clip, idx) => {
      const existing = clip.sceneId ? sceneMap.get(clip.sceneId) : undefined;
      const durationSeconds =
        Number.isFinite(clip.durationMs) && clip.durationMs > 0
          ? Number(Math.max(0.001, clip.durationMs / 1000).toFixed(6))
          : 0.001;

      const resolvedAsset = clip.assetId ? assetById.get(clip.assetId) : undefined;
      const isVideoClip = resolvedAsset ? resolvedAsset.type === 'video' : clip.type === 'video';
      const isImageClip = resolvedAsset ? resolvedAsset.type === 'image' : clip.type === 'image';

      const syncedColorGrade = clip.colorAdjustments
        ? {
            brightness: Number((1 + (clip.colorAdjustments.brightness ?? 0)).toFixed(3)),
            contrast: Number((clip.colorAdjustments.contrast ?? 1).toFixed(3)),
            saturation: Number((clip.colorAdjustments.saturation ?? 1).toFixed(3)),
          }
        : existing?.colorGrade;

      const syncedTransition: Scene['transition'] =
        idx > 0 && clip.transition
          ? mapClipTransitionToSceneType(clip.transition.type)
          : idx === 0
          ? 'Cut'
          : existing?.transition ?? 'Cut';
      const syncedTransitionSec =
        idx > 0 && clip.transition
          ? Number(Math.max(0, clip.transition.durationMs / 1000).toFixed(3))
          : idx === 0
          ? 0
          : existing?.transitionDurationSeconds;

      if (existing) {
        const nextScene: Scene = {
          ...existing,
          title: clip.name,
          durationSeconds,
          transition: syncedTransition,
          ...(syncedTransitionSec !== undefined
            ? { transitionDurationSeconds: syncedTransitionSec }
            : {}),
          ...(syncedColorGrade ? { colorGrade: syncedColorGrade } : {}),
          ...(clip.muteOriginalAudio !== undefined
            ? { muteOriginalAudio: clip.muteOriginalAudio }
            : {}),
        };

        if (clip.assetId) {
          if (isVideoClip) {
            nextScene.videoAssetId = clip.assetId;
            nextScene.videoUrl = sanitizePersistentUrl(existing.videoAssetId === clip.assetId ? existing.videoUrl : undefined);
            delete nextScene.imageAssetId;
            delete nextScene.imageUrl;
          } else if (isImageClip) {
            nextScene.imageAssetId = clip.assetId;
            nextScene.imageUrl = sanitizePersistentUrl(existing.imageAssetId === clip.assetId ? existing.imageUrl : undefined);
            delete nextScene.videoAssetId;
            delete nextScene.videoUrl;
          }
        }
        return nextScene;
      }

      return {
        id: clip.sceneId || `scene-sync-${clip.id}`,
        title: clip.name || `Escena #${idx + 1}`,
        narrationText: clip.textPayload || '',
        visualIntent: 'Composición en timeline multipista',
        cameraMotion: 'Static',
        transition: syncedTransition,
        ...(syncedTransitionSec !== undefined
          ? { transitionDurationSeconds: syncedTransitionSec }
          : {}),
        durationSeconds,
        ...(clip.assetId && isVideoClip ? { videoAssetId: clip.assetId } : {}),
        ...(clip.assetId && isImageClip ? { imageAssetId: clip.assetId } : {}),
        ...(syncedColorGrade ? { colorGrade: syncedColorGrade } : {}),
      };
    });

    const syncedProject: Project = {
      ...project,
      script: {
        ...project.script,
        scenes: updatedScenes,
      },
    };

    return this.syncSubtitleTrackWithScenes(syncedProject, updatedScenes);
  }

  /**
   * Keeps `track-t1` synchronized with `Scene.subtitles` cues & V1 scene boundaries without inventing fake captions.
   */
  public static syncSubtitleTrackWithScenes(
    project: Project,
    scenesOverride?: Scene[]
  ): Project {
    const timeline = project.timeline;
    if (!timeline) return project;
    const t1 = timeline.tracks.find((t) => t.id === 'track-t1');
    if (!t1) return project;

    const scenes = scenesOverride ?? project.script?.scenes ?? [];
    const sceneIds = new Set(scenes.map((s) => s.id));
    const hasExplicitSceneSubtitles = scenes.some(
      (s) => Array.isArray(s.subtitles) && s.subtitles.length > 0
    );

    if (!hasExplicitSceneSubtitles) {
      // Remove orphaned captions pointing to deleted scenes, preserve existing fallback cues
      const validSceneClipIds = t1.clips.filter(
        (c) => !c.sceneId || sceneIds.has(c.sceneId)
      );
      if (validSceneClipIds.length === t1.clips.length) return project;
      return {
        ...project,
        timeline: {
          ...timeline,
          tracks: timeline.tracks.map((t) =>
            t.id === 'track-t1' ? { ...t, clips: validSceneClipIds } : t
          ),
        },
      };
    }

    const entries = buildTimeline({ ...project, script: { ...project.script, scenes } });
    const nextT1Clips: TimelineClip[] = [];

    for (const entry of entries) {
      const cues = subtitleCues(entry.scene);
      cues.forEach((cue, idx) => {
        const startMs = Math.round((entry.start + cue.start) * 1000);
        const durationMs = Math.max(100, Math.round((cue.end - cue.start) * 1000));
        nextT1Clips.push({
          id: `clip-t1-${entry.scene.id}-${idx}`,
          name: cue.text.slice(0, 32) || `Sub #${nextT1Clips.length + 1}`,
          trackId: 'track-t1',
          sceneId: entry.scene.id,
          type: 'caption',
          startMs,
          durationMs,
          offsetMs: 0,
          textPayload: cue.text,
        });
      });
    }

    return {
      ...project,
      timeline: {
        ...timeline,
        tracks: timeline.tracks.map((t) =>
          t.id === 'track-t1' ? { ...t, clips: nextT1Clips } : t
        ),
      },
    };
  }

  /**
   * Re-anchors clips on a sequential track (e.g. track-v1) continuously from 0 with no gaps/overlaps.
   */
  public static compactTrackSequential(project: Project, trackId: string): Project {
    const updated = this.ensureTimeline(project);
    const tracks = updated.timeline!.tracks.map((track) => {
      if (track.id !== trackId || track.isLocked) return track;
      let cursor = 0;
      const compacted = [...track.clips]
        .sort((a, b) => a.startMs - b.startMs)
        .map((c) => {
          const next = { ...c, startMs: cursor };
          cursor += c.durationMs;
          return next;
        });
      return { ...track, clips: compacted };
    });

    return this.syncScenesFromTimeline({
      ...updated,
      timeline: { ...updated.timeline!, tracks },
    });
  }

  /**
   * Adds a subtitle cue to a scene and keeps track-t1 + Scene.subtitles synchronized.
   */
  public static addSubtitleCue(
    project: Project,
    sceneId: string,
    cue: { text: string; startSeconds?: number; durationSeconds?: number; animation?: SubtitleAnimation }
  ): Project {
    const updated = this.ensureTimeline(project);
    const text = cue.text.trim();
    if (!text) return updated;

    const nextScenes = (updated.script?.scenes || []).map((sc) => {
      if (sc.id !== sceneId) return sc;
      const existing = normalizeSceneSubtitlesList(sc);
      const lastEnd = existing.reduce(
        (max, c) => Math.max(max, (c.startSeconds ?? 0) + (c.durationSeconds ?? 1)),
        0
      );
      const maxSceneDur = Math.max(0.5, sc.durationSeconds);
      const defaultDur = Math.min(3, Math.max(0.5, maxSceneDur - lastEnd));
      const startSeconds = Math.max(
        0,
        Math.min(maxSceneDur - 0.25, cue.startSeconds ?? (lastEnd < maxSceneDur - 0.3 ? lastEnd : 0))
      );
      const durationSeconds = Math.max(
        0.25,
        Math.min(maxSceneDur - startSeconds, cue.durationSeconds ?? defaultDur)
      );
      const newCue: SubtitleCue = {
        text,
        startSeconds: Number(startSeconds.toFixed(3)),
        durationSeconds: Number(durationSeconds.toFixed(3)),
        animation: cue.animation ?? 'Fade',
      };
      return {
        ...sc,
        subtitles: [...existing, newCue],
      };
    });

    return this.syncSubtitleTrackWithScenes({
      ...updated,
      script: { ...updated.script, scenes: nextScenes },
    });
  }

  /**
   * Updates an existing subtitle cue on a scene and keeps track-t1 synchronized.
   */
  public static updateSubtitleCue(
    project: Project,
    sceneId: string,
    cueIndex: number,
    patch: Partial<SubtitleCue>
  ): Project {
    const updated = this.ensureTimeline(project);
    const nextScenes = (updated.script?.scenes || []).map((sc) => {
      if (sc.id !== sceneId) return sc;
      const existing = normalizeSceneSubtitlesList(sc);
      if (cueIndex < 0 || cueIndex >= existing.length) return sc;
      const maxSceneDur = Math.max(0.5, sc.durationSeconds);
      const current = existing[cueIndex];
      const nextStart =
        patch.startSeconds !== undefined && Number.isFinite(patch.startSeconds)
          ? Math.max(0, Math.min(maxSceneDur - 0.2, patch.startSeconds))
          : current.startSeconds ?? 0;
      const nextDur =
        patch.durationSeconds !== undefined && Number.isFinite(patch.durationSeconds)
          ? Math.max(0.2, Math.min(maxSceneDur - nextStart, patch.durationSeconds))
          : Math.min(maxSceneDur - nextStart, current.durationSeconds ?? 2);
      const nextList = existing.map((c, idx) =>
        idx === cueIndex
          ? {
              ...c,
              ...patch,
              startSeconds: Number(nextStart.toFixed(3)),
              durationSeconds: Number(nextDur.toFixed(3)),
            }
          : c
      );
      return {
        ...sc,
        subtitles: nextList,
      };
    });

    return this.syncSubtitleTrackWithScenes({
      ...updated,
      script: { ...updated.script, scenes: nextScenes },
    });
  }

  /**
   * Deletes a subtitle cue from a scene and keeps track-t1 synchronized.
   */
  public static deleteSubtitleCue(
    project: Project,
    sceneId: string,
    cueIndex: number
  ): Project {
    const updated = this.ensureTimeline(project);
    const nextScenes = (updated.script?.scenes || []).map((sc) => {
      if (sc.id !== sceneId) return sc;
      const existing = normalizeSceneSubtitlesList(sc);
      const filtered = existing.filter((_, idx) => idx !== cueIndex);
      return {
        ...sc,
        subtitles: filtered,
      };
    });

    return this.syncSubtitleTrackWithScenes({
      ...updated,
      script: { ...updated.script, scenes: nextScenes },
    });
  }

  /**
   * Safely replaces the MediaAsset assigned to an existing timeline clip (never persists ephemeral blob: URLs).
   */
  public static replaceClipMediaAsset(
    project: Project,
    trackId: string,
    clipId: string,
    asset: MediaAsset
  ): Project {
    const updated = this.ensureTimeline(project);
    const track = updated.timeline!.tracks.find((t) => t.id === trackId);
    if (!track || track.isLocked) return updated;

    const targetClip = track.clips.find((c) => c.id === clipId);
    if (!targetClip) return updated;

    const isAudioTrack = track.type === 'audio';
    const isVideoTrack = track.type === 'video';
    if (isAudioTrack && asset.type !== 'audio') return updated;
    if (isVideoTrack && asset.type !== 'image' && asset.type !== 'video') return updated;

    const nextType: TimelineClip['type'] =
      asset.type === 'audio' ? 'audio' : asset.type === 'video' ? 'video' : 'image';
    const shouldLoop =
      asset.type === 'video' &&
      asset.durationSeconds !== undefined &&
      targetClip.durationMs > asset.durationSeconds * 1000;

    const tracks = updated.timeline!.tracks.map((t) => {
      if (t.id !== trackId) return t;
      return {
        ...t,
        clips: t.clips.map((c) =>
          c.id === clipId
            ? {
                ...c,
                assetId: asset.id,
                type: nextType,
                offsetMs: 0,
                loopSource: shouldLoop,
                sourceOutMs: undefined,
                name: t.id === 'track-v1' && c.name ? c.name : asset.name,
              }
            : c
        ),
      };
    });

    return this.syncScenesFromTimeline({
      ...updated,
      timeline: { ...updated.timeline!, tracks },
    });
  }

  /**
   * Safely deletes an unreferenced MediaAsset from project. Refuses if any clip/scene still uses it.
   */
  public static deleteAssetSafelyFromProject(
    project: Project,
    assetId: string
  ): { success: boolean; usageCount: number; project: Project } {
    const usageCount = MediaStore.getAssetUsageCount(project, assetId);
    if (usageCount > 0) {
      return { success: false, usageCount, project };
    }
    return {
      success: true,
      usageCount: 0,
      project: {
        ...project,
        mediaAssets: (project.mediaAssets || []).filter((a) => a.id !== assetId),
      },
    };
  }

  /**
   * Move clip to a new start position, keeping clips ordered.
   */
  public static moveClip(
    project: Project,
    trackId: string,
    clipId: string,
    newStartMs: number
  ): Project {
    const updated = this.ensureTimeline(project);
    const tracks = updated.timeline!.tracks.map((track) => {
      if (track.id !== trackId || track.isLocked) return track;

      const clipIndex = track.clips.findIndex((c) => c.id === clipId);
      if (clipIndex === -1) return track;

      const clip = track.clips[clipIndex];
      const boundedStart = Math.max(0, Math.round(newStartMs));

      const updatedClip = { ...clip, startMs: boundedStart };
      const newClips = [...track.clips];
      newClips[clipIndex] = updatedClip;
      newClips.sort((a, b) => a.startMs - b.startMs);

      return { ...track, clips: newClips };
    });

    return this.syncScenesFromTimeline({
      ...updated,
      timeline: { ...updated.timeline!, tracks },
    });
  }

  /**
   * Trim In Point (head): positive delta advances In point (reducing duration); negative delta extends head earlier when possible.
   */
  public static trimClipIn(
    project: Project,
    trackId: string,
    clipId: string,
    deltaMs: number,
    options: { minDurationMs?: number; rippleSequence?: boolean } = {}
  ): Project {
    const updated = this.ensureTimeline(project);
    const minDuration = options.minDurationMs ?? 500;
    const tracks = updated.timeline!.tracks.map((track) => {
      if (track.id !== trackId || track.isLocked) return track;

      const clip = track.clips.find((c) => c.id === clipId);
      if (!clip) return track;

      const maxAllowedDelta = clip.durationMs - minDuration;
      let effectiveDelta = Math.min(deltaMs, maxAllowedDelta);
      if (effectiveDelta < 0) {
        if (options.rippleSequence && trackId === 'track-v1') {
          // On a sequential ripple track, extending In earlier pulls back offsetMs (down to 0) and increases durationMs
          effectiveDelta = Math.max(-clip.offsetMs, effectiveDelta);
        } else {
          effectiveDelta = Math.max(-clip.startMs, effectiveDelta);
        }
      }

      if (clip.durationMs - effectiveDelta < minDuration) return track;

      const updatedClips = track.clips.map((c) => {
        if (c.id !== clipId) return c;
        const nextStartMs =
          options.rippleSequence && trackId === 'track-v1'
            ? c.startMs
            : Math.max(0, c.startMs + effectiveDelta);
        const nextOffsetMs = Math.max(0, c.offsetMs + effectiveDelta);
        const nextDurationMs = Math.max(minDuration, c.durationMs - effectiveDelta);
        return {
          ...c,
          startMs: nextStartMs,
          offsetMs: nextOffsetMs,
          durationMs: nextDurationMs,
        };
      });

      return { ...track, clips: updatedClips };
    });

    const nextProj = {
      ...updated,
      timeline: { ...updated.timeline!, tracks },
    };
    return options.rippleSequence
      ? this.compactTrackSequential(nextProj, trackId)
      : this.syncScenesFromTimeline(nextProj);
  }

  /**
   * Trim Out Point (tail): alters durationMs without altering startMs.
   */
  public static trimClipOut(
    project: Project,
    trackId: string,
    clipId: string,
    newDurationMs: number,
    options: { minDurationMs?: number; rippleSequence?: boolean } = {}
  ): Project {
    const updated = this.ensureTimeline(project);
    const minDuration = options.minDurationMs ?? 500;
    const assetById = new Map((updated.mediaAssets || []).map((a) => [a.id, a]));

    const tracks = updated.timeline!.tracks.map((track) => {
      if (track.id !== trackId || track.isLocked) return track;

      const clip = track.clips.find((c) => c.id === clipId);
      if (!clip) return track;

      const boundedDuration = Math.max(minDuration, Math.round(newDurationMs));
      const asset = clip.assetId ? assetById.get(clip.assetId) : undefined;
      const sourceMs = asset?.durationSeconds ? Math.round(asset.durationSeconds * 1000) : undefined;
      const rate = clip.speed ?? 1;
      const requiredSourceEnd = clip.offsetMs + Math.round(boundedDuration * rate);
      const needsLoop = Boolean(
        clip.type === 'video' && sourceMs && sourceMs > 0 && requiredSourceEnd > sourceMs
      );

      const updatedClips = track.clips.map((c) => {
        if (c.id !== clipId) return c;
        return {
          ...c,
          durationMs: boundedDuration,
          ...(c.sourceOutMs !== undefined
            ? {
                sourceOutMs: sourceMs
                  ? Math.min(sourceMs, Math.max(c.offsetMs + 1, requiredSourceEnd))
                  : Math.max(c.offsetMs + 1, requiredSourceEnd),
              }
            : {}),
          ...(needsLoop ? { loopSource: true } : {}),
        };
      });

      return { ...track, clips: updatedClips };
    });

    const nextProj = {
      ...updated,
      timeline: { ...updated.timeline!, tracks },
    };
    return options.rippleSequence
      ? this.compactTrackSequential(nextProj, trackId)
      : this.syncScenesFromTimeline(nextProj);
  }

  /**
   * Split clip at playhead position into two independent segments, preserving media, playbackRate and scene subtitles.
   */
  public static splitClipAtPlayhead(
    project: Project,
    trackId: string,
    clipId: string,
    playheadMs: number
  ): Project {
    const updated = this.ensureTimeline(project);
    let clonedSecondScene: Scene | null = null;
    let updatedFirstScene: Scene | null = null;

    const tracks = updated.timeline!.tracks.map((track) => {
      if (track.id !== trackId || track.isLocked) return track;

      const clipIndex = track.clips.findIndex((c) => c.id === clipId);
      if (clipIndex === -1) return track;

      const target = track.clips[clipIndex];
      const clipStart = target.startMs;
      const clipEnd = target.startMs + target.durationMs;

      if (playheadMs <= clipStart + 400 || playheadMs >= clipEnd - 400) {
        return track;
      }

      const firstPartDuration = playheadMs - clipStart;
      const secondPartDuration = target.durationMs - firstPartDuration;
      const rate = target.speed ?? 1;

      const existingIds = new Set(track.clips.map((c) => c.id));
      const uniqueSalt = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
      const pt1Id = !existingIds.has(`${target.id}-pt1`)
        ? `${target.id}-pt1`
        : `${target.id}-p1-${uniqueSalt}`;
      const pt2Id = !existingIds.has(`${target.id}-pt2`)
        ? `${target.id}-pt2`
        : `${target.id}-p2-${uniqueSalt}`;

      const secondSceneId =
        trackId === 'track-v1'
          ? `scene-split-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`
          : target.sceneId;

      if (trackId === 'track-v1' && target.sceneId && secondSceneId) {
        const origScene = (updated.script?.scenes || []).find((s) => s.id === target.sceneId);
        if (origScene) {
          const splitSec = firstPartDuration / 1000;
          const totalCues = normalizeSceneSubtitlesList(origScene);
          const part1Cues: SubtitleCue[] = [];
          const part2Cues: SubtitleCue[] = [];
          for (const cue of totalCues) {
            const cueStart = cue.startSeconds ?? 0;
            const cueDur = cue.durationSeconds ?? 1;
            if (cueStart < splitSec) {
              part1Cues.push({
                ...cue,
                durationSeconds: Number(Math.min(cueDur, Math.max(0.2, splitSec - cueStart)).toFixed(3)),
              });
            } else {
              part2Cues.push({
                ...cue,
                startSeconds: Number(Math.max(0, cueStart - splitSec).toFixed(3)),
              });
            }
          }
          updatedFirstScene = {
            ...origScene,
            durationSeconds: Number((firstPartDuration / 1000).toFixed(6)),
            ...(origScene.subtitles ? { subtitles: part1Cues } : {}),
          };
          clonedSecondScene = {
            ...origScene,
            id: secondSceneId,
            title: `${origScene.title} (P2)`,
            transition: 'Cut',
            transitionDurationSeconds: 0,
            durationSeconds: Number((secondPartDuration / 1000).toFixed(6)),
            ...(origScene.subtitles ? { subtitles: part2Cues } : {}),
          };
        }
      }

      const firstClip: TimelineClip = {
        ...target,
        id: pt1Id,
        name: `${target.name} (P1)`,
        durationMs: firstPartDuration,
      };

      const secondClip: TimelineClip = {
        ...target,
        id: pt2Id,
        name: `${target.name} (P2)`,
        ...(secondSceneId ? { sceneId: secondSceneId } : {}),
        startMs: playheadMs,
        offsetMs: Math.max(0, Math.round(target.offsetMs + firstPartDuration * rate)),
        durationMs: secondPartDuration,
        transition: undefined,
      };

      const newClips = [...track.clips];
      newClips.splice(clipIndex, 1, firstClip, secondClip);

      return { ...track, clips: newClips };
    });

    let nextScenes = updated.script?.scenes || [];
    if (updatedFirstScene && clonedSecondScene) {
      const idx = nextScenes.findIndex((s) => s.id === updatedFirstScene!.id);
      if (idx >= 0) {
        nextScenes = [
          ...nextScenes.slice(0, idx),
          updatedFirstScene,
          clonedSecondScene,
          ...nextScenes.slice(idx + 1),
        ];
      }
    }

    return this.syncScenesFromTimeline({
      ...updated,
      script: { ...updated.script, scenes: nextScenes },
      timeline: { ...updated.timeline!, tracks },
    });
  }

  /**
   * Duplicate a clip on the track, preserving its underlying Scene media/subtitles when on track-v1.
   */
  public static duplicateClip(project: Project, trackId: string, clipId: string): Project {
    const updated = this.ensureTimeline(project);
    let clonedScene: Scene | null = null;
    let sourceSceneId: string | undefined;

    const tracks = updated.timeline!.tracks.map((track) => {
      if (track.id !== trackId || track.isLocked) return track;

      const clipIndex = track.clips.findIndex((c) => c.id === clipId);
      if (clipIndex === -1) return track;

      const target = track.clips[clipIndex];
      sourceSceneId = target.sceneId;
      const newSceneId =
        trackId === 'track-v1'
          ? `scene-dup-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`
          : target.sceneId;

      if (trackId === 'track-v1' && target.sceneId && newSceneId) {
        const origScene = (updated.script?.scenes || []).find((s) => s.id === target.sceneId);
        if (origScene) {
          clonedScene = {
            ...origScene,
            id: newSceneId,
            title: `${origScene.title} (Copia)`,
            ...(origScene.subtitles
              ? {
                  subtitles: origScene.subtitles.map((s) =>
                    typeof s === 'string' ? s : { ...s }
                  ),
                }
              : {}),
          };
        }
      }

      const duplicated: TimelineClip = {
        ...target,
        id: `clip-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        ...(newSceneId ? { sceneId: newSceneId } : {}),
        name: `${target.name} (Copia)`,
        startMs:
          trackId === 'track-v1'
            ? target.startMs + target.durationMs
            : target.startMs + target.durationMs + 200,
        transition: undefined,
      };

      const newClips = [...track.clips];
      if (trackId === 'track-v1') {
        newClips.splice(clipIndex + 1, 0, duplicated);
        let cursor = 0;
        const compacted = newClips.map((c) => {
          const item = { ...c, startMs: cursor };
          cursor += c.durationMs;
          return item;
        });
        return { ...track, clips: compacted };
      }

      newClips.push(duplicated);
      newClips.sort((a, b) => a.startMs - b.startMs);
      return { ...track, clips: newClips };
    });

    let nextScenes = updated.script?.scenes || [];
    if (clonedScene && sourceSceneId) {
      const idx = nextScenes.findIndex((s) => s.id === sourceSceneId);
      if (idx >= 0) {
        nextScenes = [
          ...nextScenes.slice(0, idx + 1),
          clonedScene,
          ...nextScenes.slice(idx + 1),
        ];
      }
    }

    return this.syncScenesFromTimeline({
      ...updated,
      script: { ...updated.script, scenes: nextScenes },
      timeline: { ...updated.timeline!, tracks },
    });
  }

  /**
   * Delete clip from timeline track. When deleting from track-v1, compacts remaining clips continuously.
   */
  public static deleteClip(project: Project, trackId: string, clipId: string): Project {
    const updated = this.ensureTimeline(project);
    const tracks = updated.timeline!.tracks.map((track) => {
      if (track.id !== trackId || track.isLocked) return track;
      const filtered = track.clips.filter((c) => c.id !== clipId);
      if (trackId === 'track-v1') {
        let cursor = 0;
        return {
          ...track,
          clips: filtered.map((c) => {
            const item = { ...c, startMs: cursor };
            cursor += c.durationMs;
            return item;
          }),
        };
      }
      return { ...track, clips: filtered };
    });

    return this.syncScenesFromTimeline({
      ...updated,
      timeline: { ...updated.timeline!, tracks },
    });
  }

  /**
   * Reorder clips in track and re-anchor startMs continuously.
   */
  public static reorderClips(
    project: Project,
    trackId: string,
    sourceIndex: number,
    destinationIndex: number
  ): Project {
    const updated = this.ensureTimeline(project);
    const tracks = updated.timeline!.tracks.map((track) => {
      if (track.id !== trackId || track.isLocked) return track;
      if (
        sourceIndex < 0 ||
        sourceIndex >= track.clips.length ||
        destinationIndex < 0 ||
        destinationIndex >= track.clips.length ||
        sourceIndex === destinationIndex
      ) {
        return track;
      }

      const clips = [...track.clips];
      const [removed] = clips.splice(sourceIndex, 1);
      clips.splice(destinationIndex, 0, removed);

      let currStart = 0;
      const reanchored = clips.map((c) => {
        const item = { ...c, startMs: currStart };
        currStart += c.durationMs;
        return item;
      });

      return { ...track, clips: reanchored };
    });

    return this.syncScenesFromTimeline({
      ...updated,
      timeline: { ...updated.timeline!, tracks },
    });
  }

  /**
   * Moves a clip one slot earlier (-1) or later (+1) in sequence tracks, or by 1s/timebase step on overlay/audio tracks.
   */
  public static moveClipRelative(
    project: Project,
    trackId: string,
    clipId: string,
    direction: -1 | 1,
    stepMs: number = 1000
  ): Project {
    const updated = this.ensureTimeline(project);
    const track = updated.timeline!.tracks.find((t) => t.id === trackId);
    if (!track || track.isLocked) return updated;

    const index = track.clips.findIndex((c) => c.id === clipId);
    if (index === -1) return updated;

    if (trackId === 'track-v1') {
      const destIndex = index + direction;
      if (destIndex < 0 || destIndex >= track.clips.length) return updated;
      return this.reorderClips(updated, trackId, index, destIndex);
    }

    const target = track.clips[index];
    const desiredStart = Math.max(0, target.startMs + direction * stepMs);
    const snapped = this.snapMsToTimebase(desiredStart, updated, 0);
    return this.moveClip(updated, trackId, clipId, snapped);
  }

  /**
   * Track state toggles: Mute, Lock, Visibility
   */
  public static toggleTrackLock(project: Project, trackId: string): Project {
    const updated = this.ensureTimeline(project);
    const tracks = updated.timeline!.tracks.map((t) =>
      t.id === trackId ? { ...t, isLocked: !t.isLocked } : t
    );
    return { ...updated, timeline: { ...updated.timeline!, tracks } };
  }

  public static toggleTrackVisibility(project: Project, trackId: string): Project {
    const updated = this.ensureTimeline(project);
    const tracks = updated.timeline!.tracks.map((t) =>
      t.id === trackId ? { ...t, isVisible: !t.isVisible } : t
    );
    return { ...updated, timeline: { ...updated.timeline!, tracks } };
  }

  public static toggleTrackMute(project: Project, trackId: string): Project {
    const updated = this.ensureTimeline(project);
    const tracks = updated.timeline!.tracks.map((t) =>
      t.id === trackId ? { ...t, isMuted: !t.isMuted } : t
    );
    return { ...updated, timeline: { ...updated.timeline!, tracks } };
  }
}

function cloneValueWithBlobs<T>(value: T): T {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (typeof File !== 'undefined' && value instanceof File) {
    return new File([value], value.name, {
      type: value.type,
      lastModified: value.lastModified,
    }) as unknown as T;
  }
  if (typeof Blob !== 'undefined' && value instanceof Blob) {
    return value.slice(0, value.size, value.type) as unknown as T;
  }
  if (value instanceof Date) {
    return new Date(value.getTime()) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => cloneValueWithBlobs(item)) as unknown as T;
  }
  if (ArrayBuffer.isView(value)) {
    return (typeof structuredClone === 'function'
      ? structuredClone(value)
      : new Uint8Array(value as unknown as Uint8Array)) as unknown as T;
  }
  const source = value as Record<string, unknown>;
  const cloned: Record<string, unknown> = {};
  for (const key of Object.keys(source)) {
    cloned[key] = cloneValueWithBlobs(source[key]);
  }
  return cloned as T;
}

export function cloneProjectSnapshot(project: Project): Project {
  // Clonación profunda explícita que preserva tanto Blob como File (incluso en Node/Vitest,
  // donde `structuredClone` degrada `File` a `Blob` perdiendo `.name` y prototipo).
  return cloneValueWithBlobs(project);
}

/**
 * Immutable Undo/Redo State Manager for Studio Timeline Operations
 */
export class UndoRedoManager {
  private undoStack: Project[] = [];
  private redoStack: Project[] = [];
  private maxHistory: number = 30;

  constructor(maxHistory: number = 30) {
    this.maxHistory = maxHistory;
  }

  public pushState(currentState: Project): void {
    const snapshot = cloneProjectSnapshot(currentState);
    this.undoStack.push(snapshot);
    if (this.undoStack.length > this.maxHistory) {
      this.undoStack.shift();
    }
    this.redoStack = [];
  }

  public undo(currentState: Project): Project | null {
    if (this.undoStack.length === 0) return null;

    const previous = this.undoStack.pop()!;
    this.redoStack.push(cloneProjectSnapshot(currentState));
    return previous;
  }

  public redo(currentState: Project): Project | null {
    if (this.redoStack.length === 0) return null;

    const next = this.redoStack.pop()!;
    this.undoStack.push(cloneProjectSnapshot(currentState));
    return next;
  }

  public canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  public canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  public clear(): void {
    this.undoStack = [];
    this.redoStack = [];
  }

  public hydrateFromHistory(past: Project[], future: Project[]): void {
    this.undoStack = past.slice(-this.maxHistory).map((p) => cloneProjectSnapshot(p));
    this.redoStack = future.slice(0, this.maxHistory).map((p) => cloneProjectSnapshot(p));
  }

  public exportHistoryStacks(present: Project): {
    past: Project[];
    present: Project;
    future: Project[];
  } {
    return {
      past: this.undoStack.map((p) => sanitizeProjectForHistoryStorage(cloneProjectSnapshot(p))),
      present: sanitizeProjectForHistoryStorage(cloneProjectSnapshot(present)),
      future: this.redoStack.map((p) => sanitizeProjectForHistoryStorage(cloneProjectSnapshot(p))),
    };
  }
}

function isEphemeralBlobUrl(url: string | undefined): boolean {
  return typeof url === 'string' && url.trim().toLowerCase().startsWith('blob:');
}

/**
 * Strips ephemeral `blob:` URLs from snapshots before persisting while preserving `File`/`Blob` objects and `assetId`s.
 */
export function sanitizeProjectForHistoryStorage(project: Project): Project {
  const mediaAssets = (project.mediaAssets || []).map((asset) => ({
    ...asset,
    url: isEphemeralBlobUrl(asset.url) ? '' : asset.url,
    ...(asset.thumbnailUrl !== undefined
      ? { thumbnailUrl: isEphemeralBlobUrl(asset.thumbnailUrl) ? undefined : asset.thumbnailUrl }
      : {}),
  }));
  const scenes = (project.script?.scenes || []).map((sc) => ({
    ...sc,
    ...(sc.imageUrl && isEphemeralBlobUrl(sc.imageUrl) ? { imageUrl: undefined } : {}),
    ...(sc.secondaryImageUrl && isEphemeralBlobUrl(sc.secondaryImageUrl)
      ? { secondaryImageUrl: undefined }
      : {}),
    ...(sc.videoUrl && isEphemeralBlobUrl(sc.videoUrl) ? { videoUrl: undefined } : {}),
    ...(sc.audioUrl && isEphemeralBlobUrl(sc.audioUrl) ? { audioUrl: undefined } : {}),
  }));
  return {
    ...project,
    mediaAssets,
    script: {
      ...project.script,
      scenes,
    },
  };
}

/**
 * Rehydrates missing `fileBlob` references on restored Undo/Redo snapshots from live in-memory assets (or stored assets)
 * and clears stale `blob:` URLs so preview/export resolve fresh object URLs cleanly.
 */
export function rehydrateProjectSnapshotBlobs(
  snapshot: Project,
  fallbackAssets: MediaAsset[] = []
): Project {
  const fallbackById = new Map(fallbackAssets.map((a) => [a.id, a]));
  const mediaAssets = (snapshot.mediaAssets || []).map((asset) => {
    const fallback = fallbackById.get(asset.id);
    const fileBlob = asset.fileBlob ?? fallback?.fileBlob;
    const cleanUrl = !isEphemeralBlobUrl(asset.url)
      ? asset.url
      : fileBlob && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
      ? URL.createObjectURL(fileBlob)
      : fallback?.url && !isEphemeralBlobUrl(fallback.url)
      ? fallback.url
      : '';
    return {
      ...asset,
      ...(fileBlob ? { fileBlob } : {}),
      url: cleanUrl,
      ...(asset.isMissing && fileBlob ? { isMissing: false } : {}),
    };
  });

  const scenes = (snapshot.script?.scenes || []).map((sc) => ({
    ...sc,
    ...(sc.imageUrl && isEphemeralBlobUrl(sc.imageUrl) ? { imageUrl: undefined } : {}),
    ...(sc.secondaryImageUrl && isEphemeralBlobUrl(sc.secondaryImageUrl)
      ? { secondaryImageUrl: undefined }
      : {}),
    ...(sc.videoUrl && isEphemeralBlobUrl(sc.videoUrl) ? { videoUrl: undefined } : {}),
    ...(sc.audioUrl && isEphemeralBlobUrl(sc.audioUrl) ? { audioUrl: undefined } : {}),
  }));

  return {
    ...snapshot,
    mediaAssets,
    script: {
      ...snapshot.script,
      scenes,
    },
  };
}
