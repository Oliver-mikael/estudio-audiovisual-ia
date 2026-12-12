// Adaptador de lectura y puente determinista entre `Project` (modelo actual) y `EDLDocument` (v1).
//
// FASE ACTUAL (EDL v1):
// - `projectToEdl(project)` convierte el proyecto actual en un `EDLDocument` inmutable
//   sin modificar el `Project` original y preservando IDs, referencias de medios, orden,
//   tiempos, mezcla de audio, fades, J/L cuts, transiciones y subtítulos.
// - `edlToAudioProjectBridge(edl, mediaAssets)` proyecta un `EDLDocument` al contrato de
//   `Project` que espera el motor de audio P0 (`prepareProjectAudioStems` / `prepareProjectAudio`),
//   garantizando equivalencia real de mezcla sin reescribir el motor de audio.
// - No se implementa `edlToProject()` en esta fase: `Project` sigue siendo el modelo editable.

import type {
  ClipTransition,
  EasingCurve,
  MediaAsset,
  Project,
  Scene,
  TimelineClip,
  TimelineTrack,
  TransitionType,
} from '../../types';
import type {
  AudioTrack,
  AudioTrackRole,
  EDLAudioMixConfig,
  EDLClip,
  EDLClipBinding,
  EDLColorGrade,
  EDLDocument,
  MediaReference,
  Provenance,
  RationalRate,
  RenderProfile,
  Subtitle,
  Timebase,
  Transition,
  VideoTrack,
  VideoTrackRole,
} from '../../types/edl';
import {
  AUDIO_BITRATE,
  KEYFRAME_INTERVAL_SECONDS,
  videoBitrateForResolution,
} from '../exporter';
import {
  AUDIO_SAMPLE_RATE,
  DEFAULT_MUSIC_VOLUME,
  DEFAULT_SFX_VOLUME,
  TRACK_A1_ID,
  TRACK_A2_ID,
  TRACK_A3_ID,
  VIDEO_AUDIO_TRACK_ID,
  findMusicAsset,
  findNarrationAsset,
  findSceneVideoAsset,
  findSfxAsset,
  resolveAudioMixerState,
  sceneNarrationSlots,
} from '../audioTrack';
import { effectiveSettings, isLimitedForMobile } from '../capabilities';
import {
  buildTimeline,
  subtitleCues,
  transitionSecondsFor,
} from '../renderEngine';
import {
  computeDeterministicHash,
  createTimebase,
  deterministicId,
  framesToMs,
  framesToSeconds,
  isValidRationalRate,
  msToFrames,
  normalizeRationalFps,
  rationalFpsToDisplayNumber,
  resolveSequenceTimebase,
  secondsToFrames,
  timebaseToRationalFps,
} from './timebase';

const DEFAULT_FALLBACK_ISO = '1970-01-01T00:00:00.000Z';

function safeIsoDate(timestampMs: number | undefined): string {
  if (typeof timestampMs !== 'number' || !Number.isFinite(timestampMs) || timestampMs <= 0) {
    return DEFAULT_FALLBACK_ISO;
  }
  try {
    return new Date(timestampMs).toISOString();
  } catch {
    return DEFAULT_FALLBACK_ISO;
  }
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

function mapSceneTransitionToEdl(transition: Scene['transition'] | undefined): TransitionType {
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

function makeMigratorProvenance(createdAtIso: string, sourceIds?: string[]): Provenance {
  return {
    actorType: 'migrator',
    actorId: 'project-edl-adapter-v1',
    createdAtIso,
    ...(sourceIds && sourceIds.length > 0 ? { sourceIds } : {}),
    confidence: 1,
  };
}

function buildMediaReference(asset: MediaAsset, timebaseOrFps: number | Timebase): MediaReference {
  const hasDuration =
    typeof asset.durationSeconds === 'number' &&
    Number.isFinite(asset.durationSeconds) &&
    asset.durationSeconds > 0;

  return {
    id: asset.id,
    assetId: asset.id,
    kind: asset.type,
    name: asset.name,
    mimeType: asset.mimeType || 'application/octet-stream',
    ...(asset.sha256 ? { sha256: asset.sha256 } : {}),
    byteLength: Math.max(0, Math.round(asset.sizeBytes ?? 0)),
    ...(asset.width !== undefined ? { width: asset.width } : {}),
    ...(asset.height !== undefined ? { height: asset.height } : {}),
    ...(hasDuration
      ? {
          durationMs: Math.round(asset.durationSeconds! * 1000),
          durationFrames: secondsToFrames(asset.durationSeconds!, timebaseOrFps, 1),
        }
      : {}),
    ...(asset.type === 'audio' || asset.type === 'video' ? { sampleRate: AUDIO_SAMPLE_RATE } : {}),
    license: asset.license || 'Unverified',
    provenanceNote: asset.provenance || 'Proyecto',
  };
}

function resolveColorGrade(
  clip: TimelineClip,
  linkedScene: Scene | undefined
): EDLColorGrade | undefined {
  const ca = clip.colorAdjustments;
  const sg = linkedScene?.colorGrade;
  if (!ca && !sg && !clip.filterPreset) return undefined;
  const hasClipAdjustments = Boolean(
    ca &&
      (Math.abs((ca.brightness ?? 0)) > 1e-4 ||
        Math.abs((ca.contrast ?? 1) - 1) > 1e-4 ||
        Math.abs((ca.saturation ?? 1) - 1) > 1e-4)
  );
  return {
    brightness: hasClipAdjustments && ca ? 1 + ca.brightness : sg?.brightness ?? (ca ? 1 + ca.brightness : undefined),
    contrast: hasClipAdjustments && ca ? ca.contrast : sg?.contrast ?? ca?.contrast,
    saturation: hasClipAdjustments && ca ? ca.saturation : sg?.saturation ?? ca?.saturation,
    ...(ca?.temperature !== undefined ? { temperature: ca.temperature } : {}),
    ...(ca?.vignette !== undefined ? { vignette: ca.vignette } : {}),
    ...(clip.filterPreset ? { filterPreset: clip.filterPreset } : {}),
  };
}

function computeSourceOutFrame(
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

function resolveVideoTrackRole(trackId: string, index: number): VideoTrackRole {
  if (trackId === 'track-v1' || index === 0) return 'primary';
  if (trackId === 'track-v2' || index === 1) return 'overlay';
  return 'broll';
}

function resolveAudioTrackRole(trackId: string): AudioTrackRole {
  if (trackId === TRACK_A1_ID) return 'narration';
  if (trackId === TRACK_A2_ID) return 'music';
  if (trackId === TRACK_A3_ID) return 'sfx';
  if (trackId === VIDEO_AUDIO_TRACK_ID) return 'embedded-video';
  if (trackId.includes('music')) return 'music';
  if (trackId.includes('sfx')) return 'sfx';
  return 'narration';
}

function intervalsOverlap(
  aStart: number,
  aDur: number,
  bStart: number,
  bDur: number
): boolean {
  return aStart < bStart + bDur && bStart < aStart + aDur;
}

function mapClipTransition(
  tr: ClipTransition,
  timebaseOrFps: number | Timebase,
  fallbackFromClipId: string,
  fallbackToClipId: string,
  createdAtIso: string
): Transition {
  return {
    id: tr.id,
    type: tr.type,
    durationFrames: msToFrames(tr.durationMs, timebaseOrFps, 0),
    easing: (tr.easing ?? 'ease-in-out') as EasingCurve,
    fromClipId: tr.fromClipId || fallbackFromClipId,
    toClipId: tr.toClipId || fallbackToClipId,
    provenance: makeMigratorProvenance(createdAtIso, [
      tr.fromClipId || fallbackFromClipId,
      tr.toClipId || fallbackToClipId,
    ]),
    rationale: {
      summary: `Transición ${tr.type} preservada desde timeline del proyecto`,
      ruleOrCriterion: 'timeline-transition-preservation',
    },
  };
}

function resolveProjectRationalFps(settings?: Project['settings']): RationalRate {
  if (settings?.fpsRational && isValidRationalRate(settings.fpsRational)) {
    const rationalVal = settings.fpsRational.num / settings.fpsRational.den;
    if (
      typeof settings.fps !== 'number' ||
      !Number.isFinite(settings.fps) ||
      Math.abs(settings.fps - rationalVal) < 0.05
    ) {
      return normalizeRationalFps(settings.fpsRational);
    }
  }
  return normalizeRationalFps(settings?.fps);
}

function buildRenderProfile(
  project: Project,
  fpsRational: RationalRate
): RenderProfile {
  const applied = effectiveSettings(project);
  const width = Math.max(2, Math.round(applied.resolution?.width || 1280));
  const height = Math.max(2, Math.round(applied.resolution?.height || 720));
  const appliedRational =
    applied.fps !== undefined || applied.fpsRational !== undefined
      ? resolveProjectRationalFps(applied)
      : fpsRational;
  const appliedFps = rationalFpsToDisplayNumber(appliedRational);
  const appliedTb = createTimebase(appliedRational);
  return {
    id: deterministicId(
      'profile',
      `${project.id}:${width}x${height}:${appliedRational.num}/${appliedRational.den}`
    ),
    name: `${height}p ${appliedFps}fps`,
    container: 'mp4',
    width,
    height,
    fps: appliedFps,
    fpsRational: appliedRational,
    videoCodecPriority: ['avc1.42E01E', 'vp09.00.10.08', 'vp8'],
    audioCodecPriority: ['mp4a.40.2', 'opus'],
    videoBitrateBps: videoBitrateForResolution(width, height),
    audioBitrateBps: AUDIO_BITRATE,
    keyframeIntervalFrames: secondsToFrames(KEYFRAME_INTERVAL_SECONDS, appliedTb, 1),
    rendererBackend: 'canvas2d',
    ioBackend: 'legacy-muxer',
    mobileSafeCap: isLimitedForMobile(project.settings),
  };
}

/**
 * Adapta un `Project` actual a un `EDLDocument` determinista sin mutar el proyecto origen.
 */
export function projectToEdl(project: Project): EDLDocument {
  const fpsRational = resolveProjectRationalFps(project.settings);
  const timebase = createTimebase(fpsRational);
  const fps = rationalFpsToDisplayNumber(fpsRational);
  const createdAtIso = safeIsoDate(project.createdAt);
  const updatedAtIso = safeIsoDate(project.updatedAt);

  const scenes = project.script?.scenes ?? [];
  const sceneById = new Map(scenes.map((scene) => [scene.id, scene]));
  const timelineEntries = buildTimeline(project);
  const timelineTracks = project.timeline?.tracks ?? [];
  const mixerState = resolveAudioMixerState(project);

  // 1. Registro inmutable de referencias de medios (sin blobs binarios ni URLs volátiles)
  const mediaRegistry: Record<string, MediaReference> = {};
  for (const asset of project.mediaAssets ?? []) {
    mediaRegistry[asset.id] = buildMediaReference(asset, timebase);
  }
  for (const scene of scenes) {
    const fallbackVideo = findSceneVideoAsset(project, scene.id);
    if (fallbackVideo && !mediaRegistry[fallbackVideo.id]) {
      mediaRegistry[fallbackVideo.id] = buildMediaReference(fallbackVideo, timebase);
    }
  }

  // 2. Pistas de vídeo y clips visuales
  const rawVideoTracks = timelineTracks.filter((track) => track.type === 'video');
  const videoTracks: VideoTrack[] = [];
  const coveredSceneIds = new Set<string>();

  if (rawVideoTracks.length > 0) {
    rawVideoTracks.forEach((track, trackIdx) => {
      const edlClips: EDLClip[] = [];
      const transitions: Transition[] = [];
      const transitionIds = new Set<string>();

      track.clips.forEach((clip, clipIdx) => {
        const linkedScene = clip.sceneId ? sceneById.get(clip.sceneId) : undefined;
        if (linkedScene) coveredSceneIds.add(linkedScene.id);

        let mediaRefId: string | undefined = clip.assetId || undefined;
        let binding: EDLClipBinding = 'timeline-clip';
        let loopSource = Boolean(clip.loopSource);

        if (!mediaRefId && linkedScene) {
          const sceneVideo = findSceneVideoAsset(project, linkedScene.id);
          if (sceneVideo) {
            mediaRefId = sceneVideo.id;
            binding = 'scene-video';
            loopSource = true;
          } else if (linkedScene.imageAssetId) {
            mediaRefId = linkedScene.imageAssetId;
            binding = 'scene-visual';
          } else {
            binding = 'scene-visual';
          }
        }

        const mediaRef = mediaRefId ? mediaRegistry[mediaRefId] : undefined;
        const resolvedKind: EDLClip['kind'] =
          mediaRef?.kind === 'video' || clip.type === 'video'
            ? 'video'
            : mediaRef?.kind === 'image' || clip.type === 'image'
            ? 'image'
            : clip.type === 'text' || clip.type === 'caption'
            ? 'text'
            : 'generated-bg';

        const startFrame = msToFrames(clip.startMs, timebase, 0);
        const durationFrames = msToFrames(clip.durationMs, timebase, 1);
        const sourceInFrame = msToFrames(clip.offsetMs ?? 0, timebase, 0);
        const playbackRate = clampNumber(clip.speed, 0.25, 4.0, 1.0);
        let sourceOutFrame = computeSourceOutFrame(
          sourceInFrame,
          durationFrames,
          playbackRate,
          mediaRef,
          loopSource
        );
        if (clip.sourceOutMs !== undefined && Number.isFinite(clip.sourceOutMs)) {
          const explicitOut = msToFrames(clip.sourceOutMs, timebase, sourceInFrame + 1);
          sourceOutFrame =
            mediaRef?.durationFrames && mediaRef.durationFrames > sourceInFrame
              ? Math.min(mediaRef.durationFrames, Math.max(sourceInFrame + 1, explicitOut))
              : Math.max(sourceInFrame + 1, explicitOut);
        }

        const clipVol = clip.volume !== undefined ? clampNumber(clip.volume, 0, 2, 1.0) : 1.0;
        const sceneVol = linkedScene?.videoVolume ?? 1.0;
        const combinedVideoAudioGain = clampNumber(clipVol * sceneVol, 0, 2, 1.0);

        const edlClip: EDLClip = {
          id: clip.id,
          trackId: track.id,
          kind: resolvedKind,
          name: clip.name || linkedScene?.title || `Clip ${clipIdx + 1}`,
          ...(clip.sceneId ? { sceneId: clip.sceneId } : {}),
          ...(mediaRefId ? { mediaRefId } : {}),
          binding,
          startFrame,
          durationFrames,
          sourceInFrame,
          sourceOutFrame,
          playbackRate,
          loopSource,
          ...(linkedScene?.cameraMotion ? { cameraMotion: linkedScene.cameraMotion } : {}),
          ...(clip.transform || clip.opacity !== undefined || clip.framing
            ? {
                transform: {
                  x: clip.transform?.x ?? 0,
                  y: clip.transform?.y ?? 0,
                  scale: clip.transform?.scale ?? 1,
                  rotation: clip.transform?.rotation ?? 0,
                  opacity: clampNumber(clip.opacity, 0, 1, 1),
                  ...(clip.framing && clip.framing !== 'cover' ? { framing: clip.framing } : {}),
                },
              }
            : {}),
          ...(resolveColorGrade(clip, linkedScene)
            ? { colorGrade: resolveColorGrade(clip, linkedScene) }
            : {}),
          ...(clip.animations && clip.animations.length > 0
            ? { animations: clip.animations.map((a) => ({ ...a, keyframes: [...a.keyframes] })) }
            : {}),
          ...(clip.textPayload ? { textPayload: clip.textPayload } : {}),
          ...(clip.textStyle ? { textStyle: { ...clip.textStyle } } : {}),
          audio: {
            gain: combinedVideoAudioGain,
            isMuted: Boolean(clip.isMuted),
            muteEmbeddedAudio: Boolean(clip.muteOriginalAudio || linkedScene?.muteOriginalAudio),
            fadeInFrames: secondsToFrames(clip.fadeInSeconds ?? 0, timebase, 0),
            fadeOutFrames: secondsToFrames(clip.fadeOutSeconds ?? 0, timebase, 0),
            jCutFrames: msToFrames(clip.jCutMs ?? 0, timebase, 0),
            lCutFrames: msToFrames(clip.lCutMs ?? 0, timebase, 0),
          },
          ...(clip.isLocked !== undefined ? { isLocked: clip.isLocked } : {}),
          provenance: makeMigratorProvenance(
            createdAtIso,
            [clip.id, ...(mediaRefId ? [mediaRefId] : []), ...(clip.sceneId ? [clip.sceneId] : [])]
          ),
          rationale: {
            summary: 'Adaptado desde pista de vídeo del timeline actual',
            ruleOrCriterion:
              binding === 'scene-video'
                ? 'timeline-clip-with-scene-video-fallback'
                : 'timeline-clip-preservation',
          },
        };
        edlClips.push(edlClip);

        if (clip.transition && clipIdx > 0) {
          const mapped = mapClipTransition(
            clip.transition,
            timebase,
            edlClips[clipIdx - 1].id,
            edlClip.id,
            createdAtIso
          );
          if (!transitionIds.has(mapped.id)) {
            transitionIds.add(mapped.id);
            transitions.push(mapped);
          }
        }
      });

      for (const tr of track.transitions ?? []) {
        if (transitionIds.has(tr.id)) continue;
        transitionIds.add(tr.id);
        const fromId = tr.fromClipId || edlClips[0]?.id || '';
        const toId = tr.toClipId || edlClips[1]?.id || edlClips[0]?.id || '';
        transitions.push(mapClipTransition(tr, timebase, fromId, toId, createdAtIso));
      }

      videoTracks.push({
        id: track.id,
        name: track.name,
        role: resolveVideoTrackRole(track.id, trackIdx),
        order: track.order,
        isVisible: track.isVisible,
        isLocked: track.isLocked,
        clips: edlClips,
        transitions,
      });
    });

    // Preservar escenas con vídeo no cubiertas por clips del timeline (coherente con audioTrack.ts)
    const primaryTrack = videoTracks.find((t) => t.id === 'track-v1') ?? videoTracks[0];
    const uncoveredVideoClips: EDLClip[] = [];
    for (const entry of timelineEntries) {
      if (coveredSceneIds.has(entry.scene.id)) continue;
      const sceneVideo = findSceneVideoAsset(project, entry.scene.id);
      if (!sceneVideo) continue;
      const startFrame = secondsToFrames(entry.start, timebase, 0);
      const durationFrames = secondsToFrames(entry.duration, timebase, 1);
      const mediaRef = mediaRegistry[sceneVideo.id];
      const overlapsPrimary = primaryTrack.clips.some((c) =>
        intervalsOverlap(c.startFrame, c.durationFrames, startFrame, durationFrames)
      );
      const targetTrackId = overlapsPrimary ? 'track-v-scenes' : primaryTrack.id;
      const edlClip: EDLClip = {
        id: deterministicId('clip-scene-video', `${entry.scene.id}:${sceneVideo.id}`),
        trackId: targetTrackId,
        kind: 'video',
        name: entry.scene.title,
        sceneId: entry.scene.id,
        mediaRefId: sceneVideo.id,
        binding: 'scene-video',
        startFrame,
        durationFrames,
        sourceInFrame: 0,
        sourceOutFrame: computeSourceOutFrame(0, durationFrames, 1, mediaRef, true),
        playbackRate: 1,
        loopSource: true,
        cameraMotion: entry.scene.cameraMotion,
        ...(entry.scene.colorGrade ? { colorGrade: { ...entry.scene.colorGrade } } : {}),
        audio: {
          gain: clampNumber(entry.scene.videoVolume, 0, 2, 1.0),
          isMuted: false,
          muteEmbeddedAudio: Boolean(entry.scene.muteOriginalAudio),
          fadeInFrames: 0,
          fadeOutFrames: 0,
          jCutFrames: 0,
          lCutFrames: 0,
        },
        provenance: makeMigratorProvenance(createdAtIso, [entry.scene.id, sceneVideo.id]),
        rationale: {
          summary: 'Vídeo de escena no representado en timeline explícito',
          ruleOrCriterion: 'uncovered-scene-video-preservation',
        },
      };
      if (overlapsPrimary) {
        uncoveredVideoClips.push(edlClip);
      } else {
        primaryTrack.clips.push(edlClip);
        primaryTrack.clips.sort((a, b) => a.startFrame - b.startFrame);
      }
    }
    if (uncoveredVideoClips.length > 0) {
      videoTracks.push({
        id: 'track-v-scenes',
        name: 'Video Escenas (Fallback)',
        role: 'broll',
        order: videoTracks.length,
        isVisible: true,
        isLocked: false,
        clips: uncoveredVideoClips,
        transitions: [],
      });
    }
  } else {
    // Proyecto clásico basado únicamente en `script.scenes`
    const v1Clips: EDLClip[] = [];
    const transitions: Transition[] = [];

    timelineEntries.forEach((entry, idx) => {
      const scene = entry.scene;
      const startFrame = secondsToFrames(entry.start, timebase, 0);
      const durationFrames = secondsToFrames(entry.duration, timebase, 1);
      const sceneVideo = findSceneVideoAsset(project, scene.id);

      let mediaRefId: string | undefined;
      let binding: EDLClipBinding = 'scene-visual';
      let loopSource = false;
      let kind: EDLClip['kind'] = 'generated-bg';

      if (sceneVideo) {
        mediaRefId = sceneVideo.id;
        binding = 'scene-video';
        loopSource = true;
        kind = 'video';
      } else if (scene.imageAssetId) {
        mediaRefId = scene.imageAssetId;
        binding = 'scene-visual';
        kind = 'image';
      } else if (scene.imageUrl) {
        kind = 'image';
      }

      const mediaRef = mediaRefId ? mediaRegistry[mediaRefId] : undefined;
      const edlClip: EDLClip = {
        id: `clip-v1-${scene.id || idx}`,
        trackId: 'track-v1',
        kind,
        name: scene.title || `Escena ${idx + 1}`,
        sceneId: scene.id,
        ...(mediaRefId ? { mediaRefId } : {}),
        binding,
        startFrame,
        durationFrames,
        sourceInFrame: 0,
        sourceOutFrame: computeSourceOutFrame(0, durationFrames, 1, mediaRef, loopSource),
        playbackRate: 1,
        loopSource,
        cameraMotion: scene.cameraMotion,
        ...(scene.colorGrade ? { colorGrade: { ...scene.colorGrade } } : {}),
        audio: {
          gain: clampNumber(scene.videoVolume, 0, 2, 1.0),
          isMuted: false,
          muteEmbeddedAudio: Boolean(scene.muteOriginalAudio),
          fadeInFrames: 0,
          fadeOutFrames: 0,
          jCutFrames: 0,
          lCutFrames: 0,
        },
        provenance: makeMigratorProvenance(
          createdAtIso,
          [scene.id, ...(mediaRefId ? [mediaRefId] : [])]
        ),
        rationale: {
          summary: 'Clip visual derivado determinísticamente de Scene',
          ruleOrCriterion: 'scene-to-v1-projection',
        },
      };
      v1Clips.push(edlClip);

      if (idx > 0 && scene.transition !== 'Cut') {
        const trFrames = secondsToFrames(transitionSecondsFor(scene), timebase, 0);
        if (trFrames > 0) {
          const prevClip = v1Clips[idx - 1];
          transitions.push({
            id: deterministicId('tr', `${prevClip.id}:${edlClip.id}`),
            type: mapSceneTransitionToEdl(scene.transition),
            durationFrames: trFrames,
            easing: 'ease-in-out',
            fromClipId: prevClip.id,
            toClipId: edlClip.id,
            provenance: makeMigratorProvenance(createdAtIso, [scene.id]),
            rationale: {
              summary: `Transición ${scene.transition} de entrada a escena`,
              ruleOrCriterion: 'scene-transition-projection',
            },
          });
        }
      }
    });

    videoTracks.push(
      {
        id: 'track-v1',
        name: 'Video 1 (Base)',
        role: 'primary',
        order: 0,
        isVisible: true,
        isLocked: false,
        clips: v1Clips,
        transitions,
      },
      {
        id: 'track-v2',
        name: 'Video 2 (Capas / Overlays)',
        role: 'overlay',
        order: 1,
        isVisible: true,
        isLocked: false,
        clips: [],
        transitions: [],
      }
    );
  }

  // 3. Calcular duración total en frames de la secuencia
  const scenesTotalSeconds = timelineEntries.reduce((sum, entry) => sum + entry.duration, 0);
  const scenesTotalFrames = secondsToFrames(scenesTotalSeconds, timebase, 0);

  let maxTrackEndFrame = scenesTotalFrames;
  for (const vt of videoTracks) {
    for (const clip of vt.clips) {
      maxTrackEndFrame = Math.max(maxTrackEndFrame, clip.startFrame + clip.durationFrames);
    }
  }
  for (const track of timelineTracks) {
    if (track.type !== 'audio') continue;
    for (const clip of track.clips) {
      if (!clip.assetId) continue;
      const endFrame =
        msToFrames(clip.startMs, timebase, 0) + msToFrames(clip.durationMs, timebase, 1);
      maxTrackEndFrame = Math.max(maxTrackEndFrame, endFrame);
    }
  }

  const sequenceDurationFrames = scenesTotalFrames > 0 ? scenesTotalFrames : maxTrackEndFrame;

  // Helper para convertir TimelineClip de audio a EDLClip
  const mapTimelineAudioClip = (
    clip: TimelineClip,
    trackId: string,
    defaultGain: number
  ): EDLClip => {
    const mediaRef = clip.assetId ? mediaRegistry[clip.assetId] : undefined;
    const startFrame = msToFrames(clip.startMs, timebase, 0);
    const durationFrames = msToFrames(clip.durationMs, timebase, 1);
    const sourceInFrame = msToFrames(clip.offsetMs ?? 0, timebase, 0);
    const playbackRate = clampNumber(clip.speed, 0.25, 4.0, 1.0);
    const matchesSceneNarration =
      trackId === TRACK_A1_ID &&
      !clip.isMuted &&
      Boolean(clip.sceneId) &&
      Boolean(clip.assetId) &&
      sceneById.get(clip.sceneId!)?.narrationAssetId === clip.assetId;

    return {
      id: clip.id,
      trackId,
      kind: 'audio',
      name: clip.name,
      ...(clip.sceneId ? { sceneId: clip.sceneId } : {}),
      ...(clip.assetId ? { mediaRefId: clip.assetId } : {}),
      binding: matchesSceneNarration ? 'scene-narration' : 'timeline-clip',
      startFrame,
      durationFrames,
      sourceInFrame,
      sourceOutFrame: computeSourceOutFrame(
        sourceInFrame,
        durationFrames,
        playbackRate,
        mediaRef,
        false
      ),
      playbackRate,
      loopSource: false,
      audio: {
        gain: clampNumber(clip.volume, 0, 2, defaultGain),
        isMuted: Boolean(clip.isMuted),
        fadeInFrames: secondsToFrames(clip.fadeInSeconds ?? 0, timebase, 0),
        fadeOutFrames: secondsToFrames(clip.fadeOutSeconds ?? 0, timebase, 0),
        jCutFrames: msToFrames(clip.jCutMs ?? 0, timebase, 0),
        lCutFrames: msToFrames(clip.lCutMs ?? 0, timebase, 0),
      },
      ...(clip.isLocked !== undefined ? { isLocked: clip.isLocked } : {}),
      provenance: makeMigratorProvenance(
        createdAtIso,
        [clip.id, ...(clip.assetId ? [clip.assetId] : [])]
      ),
      rationale: {
        summary: 'Clip de audio preservado desde timeline multipista',
        ruleOrCriterion: 'timeline-audio-clip-preservation',
      },
    };
  };

  // 4. Pistas de audio A1, A2, A3 y pistas adicionales siguiendo la regla exacta de P0 (`audioTrack.ts`)
  const rawAudioTracks = timelineTracks.filter((track) => track.type === 'audio');
  const findRawAudioTrack = (id: string): TimelineTrack | undefined =>
    rawAudioTracks.find((t) => t.id === id);

  // 4a. Bus A1 (Narración)
  const rawA1 = findRawAudioTrack(TRACK_A1_ID);
  const a1ExplicitSourceClips = (rawA1?.clips ?? []).filter((clip) => Boolean(clip.assetId));
  const a1ActiveKeys = new Set(
    a1ExplicitSourceClips
      .filter((c) => !c.isMuted)
      .map((c) => `${c.sceneId ?? ''}:${c.assetId ?? ''}`)
  );
  const a1ActiveAssetIds = new Set(
    a1ExplicitSourceClips.filter((c) => !c.isMuted).map((c) => c.assetId!)
  );

  const a1EdlClips: EDLClip[] = a1ExplicitSourceClips.map((clip) =>
    mapTimelineAudioClip(clip, TRACK_A1_ID, 1.0)
  );

  const sceneNarrations = sceneNarrationSlots(project);
  for (const slot of sceneNarrations) {
    if (a1ActiveKeys.has(`${slot.sceneId}:${slot.asset.id}`)) continue;
    const startFrame = secondsToFrames(slot.start, timebase, 0);
    const durationFrames = secondsToFrames(slot.duration, timebase, 1);
    const mediaRef = mediaRegistry[slot.asset.id];
    a1EdlClips.push({
      id: deterministicId('clip-a1-scene', `${slot.sceneId}:${slot.asset.id}`),
      trackId: TRACK_A1_ID,
      kind: 'audio',
      name: `${slot.asset.name} (Escena)`,
      sceneId: slot.sceneId,
      mediaRefId: slot.asset.id,
      binding: 'scene-narration',
      startFrame,
      durationFrames,
      sourceInFrame: 0,
      sourceOutFrame: computeSourceOutFrame(0, durationFrames, 1, mediaRef, false),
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
      provenance: makeMigratorProvenance(createdAtIso, [slot.sceneId, slot.asset.id]),
      rationale: {
        summary: 'Narración de escena proyectada en pista A1',
        ruleOrCriterion: 'scene-narration-projection',
      },
    });
  }

  const globalNarration = findNarrationAsset(project);
  if (
    globalNarration &&
    sceneNarrations.length === 0 &&
    !a1ActiveAssetIds.has(globalNarration.id)
  ) {
    const durationFrames = Math.max(1, sequenceDurationFrames);
    const mediaRef = mediaRegistry[globalNarration.id];
    a1EdlClips.push({
      id: deterministicId('clip-a1-global', globalNarration.id),
      trackId: TRACK_A1_ID,
      kind: 'audio',
      name: globalNarration.name,
      mediaRefId: globalNarration.id,
      binding: 'global-narration',
      startFrame: 0,
      durationFrames,
      sourceInFrame: 0,
      sourceOutFrame: computeSourceOutFrame(0, durationFrames, 1, mediaRef, false),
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
      provenance: makeMigratorProvenance(createdAtIso, [globalNarration.id]),
      rationale: {
        summary: 'Narración global proyectada en pista A1',
        ruleOrCriterion: 'global-narration-projection',
      },
    });
  }

  // 4b. Bus A2 (Música)
  const rawA2 = findRawAudioTrack(TRACK_A2_ID);
  const a2ExplicitSourceClips = (rawA2?.clips ?? []).filter((clip) => Boolean(clip.assetId));
  const a2ActiveAssetIds = new Set(
    a2ExplicitSourceClips.filter((c) => !c.isMuted).map((c) => c.assetId!)
  );
  const a2EdlClips: EDLClip[] = a2ExplicitSourceClips.map((clip) =>
    mapTimelineAudioClip(clip, TRACK_A2_ID, 1.0)
  );

  const globalMusic = findMusicAsset(project);
  if (globalMusic && !a2ActiveAssetIds.has(globalMusic.id)) {
    const durationFrames = Math.max(1, sequenceDurationFrames);
    const mediaRef = mediaRegistry[globalMusic.id];
    a2EdlClips.push({
      id: deterministicId('clip-a2-music', globalMusic.id),
      trackId: TRACK_A2_ID,
      kind: 'audio',
      name: globalMusic.name,
      mediaRefId: globalMusic.id,
      binding: 'global-music',
      startFrame: 0,
      durationFrames,
      sourceInFrame: 0,
      sourceOutFrame: computeSourceOutFrame(0, durationFrames, 1, mediaRef, true),
      playbackRate: 1,
      loopSource: true,
      audio: {
        gain: 1.0,
        isMuted: false,
        fadeInFrames: 0,
        fadeOutFrames: 0,
        jCutFrames: 0,
        lCutFrames: 0,
      },
      provenance: makeMigratorProvenance(createdAtIso, [globalMusic.id]),
      rationale: {
        summary: 'Música de fondo global en bucle adaptativo con ducking',
        ruleOrCriterion: 'global-music-loop-projection',
      },
    });
  }

  // 4c. Bus A3 (SFX)
  const rawA3 = findRawAudioTrack(TRACK_A3_ID);
  const a3ExplicitSourceClips = (rawA3?.clips ?? []).filter((clip) => Boolean(clip.assetId));
  const a3ActiveKeys = new Set(
    a3ExplicitSourceClips
      .filter((c) => !c.isMuted)
      .map((c) => `${c.sceneId ?? ''}:${c.assetId ?? ''}`)
  );
  const a3EdlClips: EDLClip[] = a3ExplicitSourceClips.map((clip) =>
    mapTimelineAudioClip(clip, TRACK_A3_ID, DEFAULT_SFX_VOLUME)
  );

  for (const entry of timelineEntries) {
    const sfxAsset = findSfxAsset(project, entry.scene.id);
    if (!sfxAsset) continue;
    if (a3ActiveKeys.has(`${entry.scene.id}:${sfxAsset.id}`)) continue;
    const startFrame = secondsToFrames(entry.start, timebase, 0);
    const remainingFrames = Math.max(0, sequenceDurationFrames - startFrame);
    if (remainingFrames <= 0) continue;
    const mediaRef = mediaRegistry[sfxAsset.id];
    a3EdlClips.push({
      id: deterministicId('clip-a3-sfx', `${entry.scene.id}:${sfxAsset.id}`),
      trackId: TRACK_A3_ID,
      kind: 'audio',
      name: sfxAsset.name,
      sceneId: entry.scene.id,
      mediaRefId: sfxAsset.id,
      binding: 'scene-sfx',
      startFrame,
      durationFrames: remainingFrames,
      sourceInFrame: 0,
      sourceOutFrame: computeSourceOutFrame(0, remainingFrames, 1, mediaRef, false),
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
      provenance: makeMigratorProvenance(createdAtIso, [entry.scene.id, sfxAsset.id]),
      rationale: {
        summary: 'Efecto sonoro de escena proyectado en pista A3',
        ruleOrCriterion: 'scene-sfx-projection',
      },
    });
  }

  const audioTracks: AudioTrack[] = [
    {
      id: TRACK_A1_ID,
      name: rawA1?.name ?? 'Audio 1 (Locución)',
      role: 'narration',
      order: rawA1?.order ?? 0,
      volume: mixerState.tracks['track-a1'].volume,
      isMuted: mixerState.tracks['track-a1'].isMuted,
      isSolo: mixerState.tracks['track-a1'].isSolo,
      isLocked: rawA1?.isLocked ?? false,
      clips: a1EdlClips,
    },
    {
      id: TRACK_A2_ID,
      name: rawA2?.name ?? 'Audio 2 (Música)',
      role: 'music',
      order: rawA2?.order ?? 1,
      volume: mixerState.tracks['track-a2'].volume,
      isMuted: mixerState.tracks['track-a2'].isMuted,
      isSolo: mixerState.tracks['track-a2'].isSolo,
      isLocked: rawA2?.isLocked ?? false,
      clips: a2EdlClips,
    },
    {
      id: TRACK_A3_ID,
      name: rawA3?.name ?? 'Audio 3 (Efectos)',
      role: 'sfx',
      order: rawA3?.order ?? 2,
      volume: mixerState.tracks['track-a3'].volume,
      isMuted: mixerState.tracks['track-a3'].isMuted,
      isSolo: mixerState.tracks['track-a3'].isSolo,
      isLocked: rawA3?.isLocked ?? false,
      clips: a3EdlClips,
    },
  ];

  // Preservar cualquier pista adicional de audio que pudiera existir en el proyecto
  for (const extraTrack of rawAudioTracks) {
    if (
      extraTrack.id === TRACK_A1_ID ||
      extraTrack.id === TRACK_A2_ID ||
      extraTrack.id === TRACK_A3_ID
    ) {
      continue;
    }
    audioTracks.push({
      id: extraTrack.id,
      name: extraTrack.name,
      role: resolveAudioTrackRole(extraTrack.id),
      order: extraTrack.order,
      volume: clampNumber(project.settings.audioMixer?.trackVolumes?.[extraTrack.id], 0, 1.5, 1),
      isMuted:
        project.settings.audioMixer?.trackMutes?.[extraTrack.id] ?? extraTrack.isMuted ?? false,
      isSolo: project.settings.audioMixer?.trackSolos?.[extraTrack.id] ?? false,
      isLocked: extraTrack.isLocked,
      clips: extraTrack.clips
        .filter((c) => Boolean(c.assetId))
        .map((c) => mapTimelineAudioClip(c, extraTrack.id, 1.0)),
    });
  }

  // Ajustar `sequenceDurationFrames` si algún audio explícito extiende el máximo (p. ej. L-cut en timeline puro sin escenas)
  let finalSequenceDurationFrames = sequenceDurationFrames;
  if (scenesTotalFrames === 0) {
    for (const at of audioTracks) {
      for (const c of at.clips) {
        finalSequenceDurationFrames = Math.max(
          finalSequenceDurationFrames,
          c.startFrame + c.durationFrames
        );
      }
    }
  }

  // 5. Subtítulos deterministas en frames (respeta visibilidad de track-t1)
  const subtitles: Subtitle[] = [];
  const t1Track = timelineTracks.find((t) => t.id === 'track-t1');
  const isT1Visible = t1Track ? t1Track.isVisible !== false : true;
  if (isT1Visible) {
    for (const entry of timelineEntries) {
      const cues = subtitleCues(entry.scene);
    for (const cue of cues) {
      const startFrame = secondsToFrames(entry.start + cue.start, timebase, 0);
      const endFrame = secondsToFrames(entry.start + cue.end, timebase, 0);
      const durationFrames = endFrame - startFrame;
      if (durationFrames < 1) continue;
      subtitles.push({
        id: deterministicId('sub', `${entry.scene.id}:${cue.index}:${cue.text}`),
        sceneId: entry.scene.id,
        text: cue.text,
        startFrame,
        durationFrames,
        animation: cue.animation ?? 'Fade',
        ...(project.settings.subtitleFontFamily || project.settings.subtitleColor
          ? {
              style: {
                ...(project.settings.subtitleFontFamily
                  ? { fontFamily: project.settings.subtitleFontFamily }
                  : {}),
                ...(project.settings.subtitleColor
                  ? { color: project.settings.subtitleColor }
                  : {}),
              },
            }
          : {}),
        source: 'script-sync',
        provenance: makeMigratorProvenance(createdAtIso, [entry.scene.id]),
        rationale: {
          summary: 'Subtítulo proyectado desde cues de escena',
          ruleOrCriterion: 'scene-subtitle-cue-projection',
        },
      });
    }
    }
  }

  const audioMix: EDLAudioMixConfig = {
    masterVolume: mixerState.masterVolume,
    duckingEnabled: mixerState.duckingEnabled,
    duckLevel: mixerState.duckLevel,
    muteOriginalVideoAudio: mixerState.muteOriginalVideoAudio,
    embeddedVideoTrack: {
      volume: mixerState.tracks['track-video'].volume,
      isMuted: mixerState.tracks['track-video'].isMuted,
      isSolo: mixerState.tracks['track-video'].isSolo,
    },
  };

  const sequence = {
    id: deterministicId('seq', project.id),
    name: project.title || 'Secuencia Principal',
    fps,
    fpsRational,
    timebase,
    canvas: {
      width: Math.max(2, Math.round(project.settings?.resolution?.width || 1280)),
      height: Math.max(2, Math.round(project.settings?.resolution?.height || 720)),
      aspectRatio: project.settings?.aspectRatio || '16:9',
    },
    durationFrames: finalSequenceDurationFrames,
    videoTracks,
    audioTracks,
    subtitles,
    audioMix,
  };

  const metadata = {
    title: project.title,
    description: project.description || '',
    createdAtIso,
    updatedAtIso,
    ...(project.settings.introHookEnabled !== undefined
      ? { introHookEnabled: project.settings.introHookEnabled }
      : {}),
    ...(project.settings.introHookText !== undefined
      ? { introHookText: project.settings.introHookText }
      : {}),
    ...(project.settings.subtitleFontFamily !== undefined
      ? { subtitleFontFamily: project.settings.subtitleFontFamily }
      : {}),
    ...(project.settings.subtitleColor !== undefined
      ? { subtitleColor: project.settings.subtitleColor }
      : {}),
  };

  const defaultRenderProfile = buildRenderProfile(project, fpsRational);
  const edlId = deterministicId('edl', project.id);

  const hashPayload = {
    schemaVersion: '1.0',
    projectId: project.id,
    metadata,
    mediaRegistry,
    sequence,
    defaultRenderProfile,
  };

  return {
    schemaVersion: '1.0',
    edlId,
    projectId: project.id,
    revision: 1,
    deterministicHash: computeDeterministicHash(hashPayload),
    metadata,
    mediaRegistry,
    sequence,
    defaultRenderProfile,
  };
}

function buildSynthesizedAsset(ref: MediaReference): MediaAsset {
  return {
    id: ref.assetId,
    name: ref.name,
    type: ref.kind,
    url: '',
    mimeType: ref.mimeType,
    sizeBytes: ref.byteLength,
    ...(ref.width !== undefined ? { width: ref.width } : {}),
    ...(ref.height !== undefined ? { height: ref.height } : {}),
    ...(ref.durationMs !== undefined ? { durationSeconds: ref.durationMs / 1000 } : {}),
    ...(ref.sha256 ? { sha256: ref.sha256 } : {}),
    license: ref.license,
    provenance: ref.provenanceNote,
    createdAt: 0,
  };
}

function clipUsesDefaultTimingAndEnvelope(clip: EDLClip, expectedGain: number): boolean {
  const a = clip.audio;
  if (!a) return clip.sourceInFrame === 0 && clip.playbackRate === 1;
  return (
    !a.isMuted &&
    Math.abs(a.gain - expectedGain) < 1e-6 &&
    a.fadeInFrames === 0 &&
    a.fadeOutFrames === 0 &&
    a.jCutFrames === 0 &&
    a.lCutFrames === 0 &&
    clip.sourceInFrame === 0 &&
    clip.playbackRate === 1
  );
}

/**
 * Proyecta las pistas, clips y mezcla de un `EDLDocument` al contrato `Project`
 * consumido por el motor de audio P0 (`prepareProjectAudioStems` / `prepareProjectAudio`),
 * preservando equivalencia exacta de buses, Mute/Solo, volúmenes, fades, J/L cuts y ducking.
 */
export function edlToAudioProjectBridge(
  edl: EDLDocument,
  mediaAssets: MediaAsset[] = []
): Project {
  const timebase = resolveSequenceTimebase(edl.sequence);
  const fps = rationalFpsToDisplayNumber(timebaseToRationalFps(timebase));
  const passedById = new Map(mediaAssets.map((a) => [a.id, a]));
  const mergedAssets: MediaAsset[] = [...mediaAssets];
  const mergedAssetIds = new Set(mediaAssets.map((a) => a.id));

  for (const ref of Object.values(edl.mediaRegistry)) {
    if (!mergedAssetIds.has(ref.assetId)) {
      mergedAssets.push(buildSynthesizedAsset(ref));
      mergedAssetIds.add(ref.assetId);
    }
  }

  let narrationAssetId: string | undefined;
  let musicAssetId: string | undefined;

  const trackVolumes: Record<string, number> = {
    [VIDEO_AUDIO_TRACK_ID]: edl.sequence.audioMix.embeddedVideoTrack.volume,
  };
  const trackMutes: Record<string, boolean> = {
    [VIDEO_AUDIO_TRACK_ID]: edl.sequence.audioMix.embeddedVideoTrack.isMuted,
  };
  const trackSolos: Record<string, boolean> = {
    [VIDEO_AUDIO_TRACK_ID]: edl.sequence.audioMix.embeddedVideoTrack.isSolo,
  };

  const timelineTracks: TimelineTrack[] = [];
  const sceneMap = new Map<string, Scene>();

  const getOrCreateScene = (sceneId: string, title: string, durationSeconds: number): Scene => {
    const existing = sceneMap.get(sceneId);
    if (existing) return existing;
    const created: Scene = {
      id: sceneId,
      title,
      narrationText: '',
      visualIntent: '',
      cameraMotion: 'Static',
      transition: 'Cut',
      durationSeconds,
    };
    sceneMap.set(sceneId, created);
    return created;
  };

  // Reconstruir pistas de audio y detectar recursos globales/escena
  const a2Track = edl.sequence.audioTracks.find((t) => t.id === TRACK_A2_ID);
  const musicVolume = a2Track?.volume ?? DEFAULT_MUSIC_VOLUME;

  for (const track of edl.sequence.audioTracks) {
    trackVolumes[track.id] = track.volume;
    trackMutes[track.id] = track.isMuted;
    trackSolos[track.id] = track.isSolo;

    const tlClips: TimelineClip[] = [];

    for (const clip of track.clips) {
      // Caso especial: música global en bucle -> mapear a `project.musicAssetId` para activar `loopChannels()`
      if (
        track.id === TRACK_A2_ID &&
        clip.binding === 'global-music' &&
        clip.loopSource &&
        clip.mediaRefId &&
        clipUsesDefaultTimingAndEnvelope(clip, 1.0)
      ) {
        musicAssetId = clip.mediaRefId;
        continue;
      }

      // Caso especial: narración global -> mapear a `project.narrationAssetId` para activar `fitNarrationChannels()`
      if (
        track.id === TRACK_A1_ID &&
        clip.binding === 'global-narration' &&
        clip.mediaRefId &&
        clipUsesDefaultTimingAndEnvelope(clip, 1.0)
      ) {
        narrationAssetId = clip.mediaRefId;
        continue;
      }

      // Caso narración de escena: preservar clip en A1 (exactitud de frames, fades, J/L cuts, ganancia)
      // y enlazar metadata en `scene` cuando corresponda
      if (track.id === TRACK_A1_ID && clip.binding === 'scene-narration' && clip.sceneId && clip.mediaRefId) {
        const sc = getOrCreateScene(
          clip.sceneId,
          clip.name,
          framesToSeconds(clip.durationFrames, timebase)
        );
        sc.narrationAssetId = clip.mediaRefId;
      }

      // Nota: los clips `scene-sfx` se mantienen explícitamente en `track-a3.clips` (sin duplicar
      // `scene.sfxAssetId`), preservando exactamente el instante/duración en frames y evitando que
      // `prepareProjectAudioStems` los duplique en `sfxAssets`.

      tlClips.push({
        id: clip.id,
        name: clip.name,
        trackId: track.id,
        ...(clip.sceneId ? { sceneId: clip.sceneId } : {}),
        ...(clip.mediaRefId ? { assetId: clip.mediaRefId } : {}),
        type: 'audio',
        startMs: framesToMs(clip.startFrame, timebase),
        durationMs: framesToMs(clip.durationFrames, timebase),
        offsetMs: framesToMs(clip.sourceInFrame, timebase),
        volume: clip.audio?.gain ?? (track.id === TRACK_A3_ID ? DEFAULT_SFX_VOLUME : 1.0),
        speed: clip.playbackRate,
        fadeInSeconds: clip.audio ? framesToSeconds(clip.audio.fadeInFrames, timebase) : 0,
        fadeOutSeconds: clip.audio ? framesToSeconds(clip.audio.fadeOutFrames, timebase) : 0,
        jCutMs: clip.audio ? framesToMs(clip.audio.jCutFrames, timebase) : 0,
        lCutMs: clip.audio ? framesToMs(clip.audio.lCutFrames, timebase) : 0,
        isMuted: clip.audio?.isMuted ?? false,
        isLocked: clip.isLocked ?? false,
      });
    }

    timelineTracks.push({
      id: track.id,
      name: track.name,
      type: 'audio',
      order: track.order,
      isMuted: track.isMuted,
      isLocked: track.isLocked,
      isVisible: true,
      clips: tlClips,
    });
  }

  // Reconstruir pistas de vídeo para el bus de audio original de vídeo (`track-v1` / `track-v2`)
  const v1Clips: TimelineClip[] = [];
  const v2Clips: TimelineClip[] = [];
  const uncoveredScenes: Scene[] = [];

  for (const vt of edl.sequence.videoTracks) {
    for (const clip of vt.clips) {
      const ref = clip.mediaRefId ? edl.mediaRegistry[clip.mediaRefId] : undefined;
      const passed = clip.mediaRefId ? passedById.get(clip.mediaRefId) : undefined;
      const isVideoSource =
        clip.kind === 'video' || ref?.kind === 'video' || passed?.type === 'video';
      if (!isVideoSource && !clip.sceneId) continue;

      const clipDurationSec = framesToSeconds(clip.durationFrames, timebase);
      const isSceneFallbackLoop = clip.binding === 'scene-video' && clip.loopSource;
      let sceneId = clip.sceneId;

      if (isSceneFallbackLoop && clip.mediaRefId) {
        sceneId = sceneId || clip.id;
        const sc = getOrCreateScene(sceneId, clip.name, clipDurationSec);
        sc.videoAssetId = clip.mediaRefId;
        sc.videoVolume = clip.audio?.gain ?? 1.0;
        sc.muteOriginalAudio = Boolean(clip.audio?.muteEmbeddedAudio);
      } else if (sceneId) {
        const sc = getOrCreateScene(sceneId, clip.name, clipDurationSec);
        if (clip.audio?.muteEmbeddedAudio) {
          sc.muteOriginalAudio = true;
        }
      }

      if (vt.id === 'track-v-scenes') {
        if (sceneId) {
          const sc = getOrCreateScene(sceneId, clip.name, clipDurationSec);
          uncoveredScenes.push(sc);
        }
        continue;
      }

      const tlClip: TimelineClip = {
        id: clip.id,
        name: clip.name,
        trackId: vt.id === 'track-v1' ? 'track-v1' : 'track-v2',
        ...(sceneId ? { sceneId } : {}),
        ...(!isSceneFallbackLoop && clip.mediaRefId ? { assetId: clip.mediaRefId } : {}),
        type: clip.kind === 'video' ? 'video' : 'image',
        startMs: framesToMs(clip.startFrame, timebase),
        durationMs: framesToMs(clip.durationFrames, timebase),
        offsetMs: framesToMs(clip.sourceInFrame, timebase),
        volume: isSceneFallbackLoop ? 1.0 : clip.audio?.gain ?? 1.0,
        speed: clip.playbackRate,
        fadeInSeconds: clip.audio ? framesToSeconds(clip.audio.fadeInFrames, timebase) : 0,
        fadeOutSeconds: clip.audio ? framesToSeconds(clip.audio.fadeOutFrames, timebase) : 0,
        jCutMs: clip.audio ? framesToMs(clip.audio.jCutFrames, timebase) : 0,
        lCutMs: clip.audio ? framesToMs(clip.audio.lCutFrames, timebase) : 0,
        muteOriginalAudio: Boolean(clip.audio?.muteEmbeddedAudio),
        isMuted: Boolean(clip.audio?.isMuted),
      };

      if (vt.id === 'track-v1') {
        v1Clips.push(tlClip);
      } else {
        v2Clips.push(tlClip);
      }
    }
  }

  timelineTracks.unshift(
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
      name: 'Video 2 (Overlays)',
      type: 'video',
      order: 1,
      isMuted: false,
      isLocked: false,
      isVisible: true,
      clips: v2Clips,
    }
  );

  // Construir escenas ordenadas por aparición en secuencia para que `buildTimeline()` mantenga tiempos
  const orderedScenes: Scene[] = [];
  const seenSceneIds = new Set<string>();
  const allClipsSorted = [...edl.sequence.videoTracks, ...edl.sequence.audioTracks]
    .flatMap((t) => t.clips)
    .sort((a, b) => a.startFrame - b.startFrame);

  for (const clip of allClipsSorted) {
    if (!clip.sceneId || seenSceneIds.has(clip.sceneId)) continue;
    const sc = sceneMap.get(clip.sceneId);
    if (sc) {
      seenSceneIds.add(sc.id);
      orderedScenes.push(sc);
    }
  }
  for (const sc of uncoveredScenes) {
    if (!seenSceneIds.has(sc.id)) {
      seenSceneIds.add(sc.id);
      orderedScenes.push(sc);
    }
  }

  // Asegurar que la suma de duración de escenas cubra `sequence.durationFrames` si hubo clips sin escena
  const currentSceneSum = orderedScenes.reduce((s, sc) => s + sc.durationSeconds, 0);
  const targetSeqSeconds = framesToSeconds(edl.sequence.durationFrames, timebase);
  if (orderedScenes.length === 0 && targetSeqSeconds > 0) {
    orderedScenes.push({
      id: 'edl-bridge-scene-0',
      title: edl.sequence.name || 'Secuencia EDL',
      narrationText: '',
      visualIntent: '',
      cameraMotion: 'Static',
      transition: 'Cut',
      durationSeconds: targetSeqSeconds,
    });
  } else if (currentSceneSum < targetSeqSeconds && targetSeqSeconds - currentSceneSum > 0.001) {
    const gap = targetSeqSeconds - currentSceneSum;
    orderedScenes.push({
      id: 'edl-bridge-tail',
      title: 'Cola de secuencia EDL',
      narrationText: '',
      visualIntent: '',
      cameraMotion: 'Static',
      transition: 'Cut',
      durationSeconds: gap,
    });
  }

  return {
    id: edl.projectId,
    title: edl.metadata.title,
    description: edl.metadata.description,
    createdAt: Date.parse(edl.metadata.createdAtIso) || 0,
    updatedAt: Date.parse(edl.metadata.updatedAtIso) || 0,
    angles: [],
    sources: [],
    script: {
      title: edl.metadata.title,
      summary: edl.metadata.description,
      targetAudience: '',
      tone: 'Divulgativo',
      scenes: orderedScenes,
    },
    mediaAssets: mergedAssets,
    ...(narrationAssetId ? { narrationAssetId } : {}),
    ...(musicAssetId ? { musicAssetId } : {}),
    settings: {
      fps,
      resolution: {
        width: edl.sequence.canvas.width,
        height: edl.sequence.canvas.height,
      },
      aspectRatio: edl.sequence.canvas.aspectRatio,
      musicVolume,
      audioMixer: {
        masterVolume: edl.sequence.audioMix.masterVolume,
        duckingEnabled: edl.sequence.audioMix.duckingEnabled,
        duckLevel: edl.sequence.audioMix.duckLevel,
        muteOriginalVideoAudio: edl.sequence.audioMix.muteOriginalVideoAudio,
        trackVolumes,
        trackMutes,
        trackSolos,
      },
      ...(edl.metadata.subtitleFontFamily
        ? { subtitleFontFamily: edl.metadata.subtitleFontFamily }
        : {}),
      ...(edl.metadata.subtitleColor ? { subtitleColor: edl.metadata.subtitleColor } : {}),
      ...(edl.metadata.introHookEnabled !== undefined
        ? { introHookEnabled: edl.metadata.introHookEnabled }
        : {}),
      ...(edl.metadata.introHookText !== undefined
        ? { introHookText: edl.metadata.introHookText }
        : {}),
    },
    timeline: {
      tracks: timelineTracks,
      activeTrackId: 'track-v1',
      markers: [],
    },
  };
}
