// Unified Multitrack Audio Mixer Service
// Single controller for A1 (Narration), A2 (Music), A3 (SFX), Video Original Audio,
// Master gain, Mute, Solo, configurable Auto-Ducking and Project Persistence.
import { Project } from '../../types';
import { AudioTrackConfig } from '../../types/audio';
import {
  DEFAULT_MUSIC_VOLUME,
  DEFAULT_VIDEO_AUDIO_VOLUME,
  MUSIC_DUCK_LEVEL,
  ResolvedAudioMixerState,
  VIDEO_AUDIO_TRACK_ID,
  resolveAudioMixerState,
} from '../../engine/audioTrack';
import { audioEngine } from './AudioEngine';

export class AudioMixer {
  private trackConfigs: Map<string, AudioTrackConfig> = new Map();
  private videoTrackConfig: AudioTrackConfig;
  private masterVolume: number = 1.0;
  private duckingEnabled: boolean = true;
  private duckLevel: number = MUSIC_DUCK_LEVEL;
  private listeners: Set<() => void> = new Set();

  constructor() {
    this.videoTrackConfig = {
      id: VIDEO_AUDIO_TRACK_ID,
      name: 'V: Audio Original de Vídeos',
      volume: DEFAULT_VIDEO_AUDIO_VOLUME,
      isMuted: false,
      isSolo: false,
      pan: 0,
      duckingAmount: 0,
    };
    this.initDefaultTracks();
  }

  private initDefaultTracks(): void {
    const defaults: AudioTrackConfig[] = [
      {
        id: 'track-a1',
        name: 'A1: Locución Principal',
        volume: 1.0,
        isMuted: false,
        isSolo: false,
        pan: 0,
        duckingAmount: 0,
      },
      {
        id: 'track-a2',
        name: 'A2: Música de Fondo',
        volume: DEFAULT_MUSIC_VOLUME,
        isMuted: false,
        isSolo: false,
        pan: 0,
        duckingAmount: 1 - MUSIC_DUCK_LEVEL,
      },
      {
        id: 'track-a3',
        name: 'A3: Efectos Sonoros (SFX)',
        volume: 1.0,
        isMuted: false,
        isSolo: false,
        pan: 0,
        duckingAmount: 0,
      },
    ];

    defaults.forEach((t) => this.trackConfigs.set(t.id, t));
  }

  public subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    this.listeners.forEach((cb) => cb());
  }

  /** Returns the 3 dedicated audio tracks (A1, A2, A3). */
  public getTrackConfigs(): AudioTrackConfig[] {
    return Array.from(this.trackConfigs.values()).map((c) => ({ ...c }));
  }

  public getVideoTrackConfig(): AudioTrackConfig {
    return { ...this.videoTrackConfig };
  }

  /** Returns all 4 audio buses including original video audio. */
  public getAllTrackConfigs(): AudioTrackConfig[] {
    return [...this.getTrackConfigs(), this.getVideoTrackConfig()];
  }

  public getTrackConfig(trackId: string): AudioTrackConfig | undefined {
    if (trackId === VIDEO_AUDIO_TRACK_ID) return this.getVideoTrackConfig();
    const found = this.trackConfigs.get(trackId);
    return found ? { ...found } : undefined;
  }

  private targetConfig(trackId: string): AudioTrackConfig | undefined {
    if (trackId === VIDEO_AUDIO_TRACK_ID) return this.videoTrackConfig;
    return this.trackConfigs.get(trackId);
  }

  public setTrackVolume(trackId: string, volume: number): void {
    const cfg = this.targetConfig(trackId);
    if (!cfg) return;

    cfg.volume = Math.max(0, Math.min(1.5, volume));
    this.syncWithEngine();
  }

  public toggleMute(trackId: string): void {
    const cfg = this.targetConfig(trackId);
    if (!cfg) return;

    cfg.isMuted = !cfg.isMuted;
    this.syncWithEngine();
  }

  public setTrackMute(trackId: string, muted: boolean): void {
    const cfg = this.targetConfig(trackId);
    if (!cfg) return;

    cfg.isMuted = muted;
    this.syncWithEngine();
  }

  public toggleSolo(trackId: string): void {
    const cfg = this.targetConfig(trackId);
    if (!cfg) return;

    cfg.isSolo = !cfg.isSolo;
    this.syncWithEngine();
  }

  public setTrackSolo(trackId: string, solo: boolean): void {
    const cfg = this.targetConfig(trackId);
    if (!cfg) return;

    cfg.isSolo = solo;
    this.syncWithEngine();
  }

  public setMasterVolume(level: number): void {
    this.masterVolume = Math.max(0, Math.min(1.5, level));
    audioEngine.setMasterVolume(this.masterVolume);
    this.emit();
  }

  public getMasterVolume(): number {
    return this.masterVolume;
  }

  public setDuckingEnabled(enabled: boolean): void {
    this.duckingEnabled = enabled;
    this.emit();
  }

  public isDuckingEnabled(): boolean {
    return this.duckingEnabled;
  }

  public setDuckLevel(level: number): void {
    this.duckLevel = Math.max(0.05, Math.min(1.0, level));
    this.emit();
  }

  public getDuckLevel(): number {
    return this.duckLevel;
  }

  public setVideoAudioMuted(muted: boolean): void {
    this.videoTrackConfig.isMuted = muted;
    this.syncWithEngine();
  }

  public isVideoAudioMuted(): boolean {
    return this.videoTrackConfig.isMuted;
  }

  /** Synchronizes mixer state from a persisted Project into live AudioEngine. */
  public syncFromProject(project: Project): void {
    const resolved = resolveAudioMixerState(project);
    this.masterVolume = resolved.masterVolume;
    this.duckingEnabled = resolved.duckingEnabled;
    this.duckLevel = resolved.duckLevel;

    (['track-a1', 'track-a2', 'track-a3'] as const).forEach((id) => {
      const cfg = this.trackConfigs.get(id);
      if (cfg) {
        cfg.volume = resolved.tracks[id].volume;
        cfg.isMuted = resolved.tracks[id].isMuted;
        cfg.isSolo = resolved.tracks[id].isSolo;
      }
    });

    this.videoTrackConfig.volume = resolved.tracks[VIDEO_AUDIO_TRACK_ID].volume;
    this.videoTrackConfig.isMuted = resolved.tracks[VIDEO_AUDIO_TRACK_ID].isMuted;
    this.videoTrackConfig.isSolo = resolved.tracks[VIDEO_AUDIO_TRACK_ID].isSolo;

    audioEngine.setMasterVolume(this.masterVolume);
    audioEngine.setupTracks(this.getAllTrackConfigs());
    this.emit();
  }

  public toResolvedState(): ResolvedAudioMixerState {
    const a1 = this.trackConfigs.get('track-a1')!;
    const a2 = this.trackConfigs.get('track-a2')!;
    const a3 = this.trackConfigs.get('track-a3')!;
    return {
      masterVolume: this.masterVolume,
      duckingEnabled: this.duckingEnabled,
      duckLevel: this.duckLevel,
      muteOriginalVideoAudio: this.videoTrackConfig.isMuted,
      tracks: {
        'track-a1': { volume: a1.volume, isMuted: a1.isMuted, isSolo: a1.isSolo },
        'track-a2': { volume: a2.volume, isMuted: a2.isMuted, isSolo: a2.isSolo },
        'track-a3': { volume: a3.volume, isMuted: a3.isMuted, isSolo: a3.isSolo },
        'track-video': {
          volume: this.videoTrackConfig.volume,
          isMuted: this.videoTrackConfig.isMuted,
          isSolo: this.videoTrackConfig.isSolo,
        },
      },
    };
  }

  /** Writes the current mixer state back to the Project so Preview & Export match. */
  public applyToProject(project: Project): Project {
    const resolved = this.toResolvedState();
    const updatedTracks = project.timeline?.tracks.map((track) => {
      if (track.id === 'track-a1' || track.id === 'track-a2' || track.id === 'track-a3') {
        return { ...track, isMuted: resolved.tracks[track.id].isMuted };
      }
      return track;
    });

    return {
      ...project,
      settings: {
        ...project.settings,
        musicVolume: Math.max(0, Math.min(1, resolved.tracks['track-a2'].volume)),
        audioMixer: {
          masterVolume: resolved.masterVolume,
          duckingEnabled: resolved.duckingEnabled,
          duckLevel: resolved.duckLevel,
          muteOriginalVideoAudio: resolved.muteOriginalVideoAudio,
          trackVolumes: {
            'track-a1': resolved.tracks['track-a1'].volume,
            'track-a2': resolved.tracks['track-a2'].volume,
            'track-a3': resolved.tracks['track-a3'].volume,
            [VIDEO_AUDIO_TRACK_ID]: resolved.tracks[VIDEO_AUDIO_TRACK_ID].volume,
          },
          trackMutes: {
            'track-a1': resolved.tracks['track-a1'].isMuted,
            'track-a2': resolved.tracks['track-a2'].isMuted,
            'track-a3': resolved.tracks['track-a3'].isMuted,
            [VIDEO_AUDIO_TRACK_ID]: resolved.tracks[VIDEO_AUDIO_TRACK_ID].isMuted,
          },
          trackSolos: {
            'track-a1': resolved.tracks['track-a1'].isSolo,
            'track-a2': resolved.tracks['track-a2'].isSolo,
            'track-a3': resolved.tracks['track-a3'].isSolo,
            [VIDEO_AUDIO_TRACK_ID]: resolved.tracks[VIDEO_AUDIO_TRACK_ID].isSolo,
          },
        },
      },
      ...(updatedTracks && project.timeline
        ? { timeline: { ...project.timeline, tracks: updatedTracks } }
        : {}),
    };
  }

  private syncWithEngine(): void {
    audioEngine.setupTracks(this.getAllTrackConfigs());
    this.emit();
  }
}

export const audioMixer = new AudioMixer();
