// Contratos de dominio para EDL v1 (Edit Decision List determinista).
//
// Representa la estructura de edición mediante frames enteros y una escala
// temporal explícita (`fps` + `timebase`), conservando la procedencia y
// justificación de cada decisión automatizada sin duplicar blobs binarios ni
// URLs volátiles de objeto.

import type {
  ClipAnimation,
  EasingCurve,
  Scene,
  SceneColorGrade,
  SubtitleAnimation,
  TimelineClip,
  TransitionType,
} from './index';

export type EDLSchemaVersion = '1.0';

/** Frecuencias nominales de cuadro soportadas en EDL v1.1 (enteras y NTSC racionales). */
export type SupportedFps = 23.976 | 24 | 25 | 29.97 | 30 | 50 | 59.94 | 60;

/** Frecuencia racional exacta (`num / den` cuadros por segundo), p. ej. `{ num: 30000, den: 1001 }`. */
export interface RationalRate {
  readonly num: number;
  readonly den: number;
}

/** Escala temporal racional explícita: duración de un frame en segundos = num / den. */
export interface Timebase {
  readonly num: number;
  readonly den: number;
}

export type DecisionActorType =
  | 'human'
  | 'migrator'
  | 'auto-director'
  | 'agent-researcher'
  | 'agent-scriptwriter'
  | 'agent-director'
  | 'agent-editor'
  | 'agent-sound-designer'
  | 'agent-critic';

export interface Provenance {
  actorType: DecisionActorType;
  actorId: string;
  createdAtIso: string;
  sourceIds?: string[];
  parentRevisionId?: string;
  confidence?: number;
}

export interface Rationale {
  summary: string;
  ruleOrCriterion: string;
  metricsSnapshot?: Record<string, number | string | boolean>;
}

export interface MediaReference {
  id: string;
  assetId: string;
  kind: 'image' | 'video' | 'audio';
  name: string;
  mimeType: string;
  sha256?: string;
  byteLength: number;
  width?: number;
  height?: number;
  intrinsicFps?: number;
  durationFrames?: number;
  durationMs?: number;
  hasAudioStream?: boolean;
  sampleRate?: number;
  license: string;
  provenanceNote: string;
}

export type EDLTransitionType = TransitionType;

export interface Transition {
  id: string;
  type: EDLTransitionType;
  durationFrames: number;
  easing: EasingCurve;
  fromClipId: string;
  toClipId: string;
  provenance: Provenance;
  rationale?: Rationale;
}

export interface EDLColorGrade extends SceneColorGrade {
  temperature?: number;
  vignette?: number;
  filterPreset?: TimelineClip['filterPreset'];
}

export interface EDLClipTransform {
  x: number;
  y: number;
  scale: number;
  rotation: number;
  opacity: number;
  framing?: 'cover' | 'contain';
}

export interface EDLClipAudioSettings {
  gain: number;
  isMuted: boolean;
  muteEmbeddedAudio?: boolean;
  fadeInFrames: number;
  fadeOutFrames: number;
  jCutFrames: number;
  lCutFrames: number;
}

export type EDLClipBinding =
  | 'timeline-clip'
  | 'scene-visual'
  | 'scene-video'
  | 'scene-narration'
  | 'scene-sfx'
  | 'global-narration'
  | 'global-music';

export interface EDLClipTextStyle {
  fontSize?: number;
  color?: string;
  backgroundColor?: string;
  fontFamily?: string;
}

export interface EDLClip {
  id: string;
  trackId: string;
  kind: 'video' | 'image' | 'audio' | 'text' | 'generated-bg';
  name: string;
  sceneId?: string;
  mediaRefId?: string;
  binding?: EDLClipBinding;

  // Coordenadas temporales deterministas en frames enteros
  startFrame: number;
  durationFrames: number;
  sourceInFrame: number;
  sourceOutFrame: number;

  playbackRate: number;
  loopSource: boolean;

  cameraMotion?: Scene['cameraMotion'];
  transform?: EDLClipTransform;
  colorGrade?: EDLColorGrade;
  animations?: ClipAnimation[];
  textPayload?: string;
  textStyle?: EDLClipTextStyle;
  audio?: EDLClipAudioSettings;
  isLocked?: boolean;

  provenance: Provenance;
  rationale: Rationale;
}

export type VideoTrackRole = 'primary' | 'overlay' | 'broll';

export interface VideoTrack {
  id: string;
  name: string;
  role: VideoTrackRole;
  order: number;
  isVisible: boolean;
  isLocked: boolean;
  clips: EDLClip[];
  transitions: Transition[];
}

export type AudioTrackRole = 'narration' | 'music' | 'sfx' | 'embedded-video';

export interface AudioTrack {
  id: string;
  name: string;
  role: AudioTrackRole;
  order: number;
  volume: number;
  isMuted: boolean;
  isSolo: boolean;
  isLocked: boolean;
  clips: EDLClip[];
}

export interface Subtitle {
  id: string;
  sceneId?: string;
  text: string;
  startFrame: number;
  durationFrames: number;
  animation: SubtitleAnimation;
  style?: {
    fontFamily?: string;
    color?: string;
  };
  speaker?: string;
  source: 'manual' | 'script-sync' | 'local-asr';
  provenance: Provenance;
  rationale?: Rationale;
}

export interface EDLAudioMixConfig {
  masterVolume: number;
  duckingEnabled: boolean;
  duckLevel: number;
  muteOriginalVideoAudio: boolean;
  embeddedVideoTrack: {
    volume: number;
    isMuted: boolean;
    isSolo: boolean;
  };
}

export interface Sequence {
  id: string;
  name: string;
  fps: number;
  /** Frecuencia racional exacta (`num / den` fps), p. ej. `{ num: 30000, den: 1001 }`. */
  fpsRational?: RationalRate;
  timebase: Timebase;
  canvas: {
    width: number;
    height: number;
    aspectRatio: '16:9' | '9:16' | '1:1' | '4:5';
  };
  durationFrames: number;
  videoTracks: VideoTrack[];
  audioTracks: AudioTrack[];
  subtitles: Subtitle[];
  audioMix: EDLAudioMixConfig;
}

export interface RenderProfile {
  id: string;
  name: string;
  container: 'webm' | 'mp4';
  width: number;
  height: number;
  fps: number;
  fpsRational?: RationalRate;
  videoCodecPriority: Array<'avc1.42E01E' | 'vp09.00.10.08' | 'vp8'>;
  audioCodecPriority: Array<'mp4a.40.2' | 'opus'>;
  videoBitrateBps: number;
  audioBitrateBps: number;
  keyframeIntervalFrames: number;
  rendererBackend: 'auto' | 'canvas2d' | 'webgpu-canvas2d';
  ioBackend: 'auto' | 'mediabunny' | 'legacy-muxer';
  mobileSafeCap: boolean;
}

export interface EDLDocument {
  schemaVersion: EDLSchemaVersion;
  edlId: string;
  projectId: string;
  revision: number;
  deterministicHash: string;
  metadata: {
    title: string;
    description: string;
    createdAtIso: string;
    updatedAtIso: string;
    introHookEnabled?: boolean;
    introHookText?: string;
    subtitleFontFamily?: string;
    subtitleColor?: string;
  };
  mediaRegistry: Record<string, MediaReference>;
  sequence: Sequence;
  defaultRenderProfile: RenderProfile;
}
