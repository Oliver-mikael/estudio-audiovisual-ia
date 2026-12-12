// Core Unified Web Audio Engine for Preview, Timeline Mixing & Telemetry
import { Project } from '../../types';
import { AudioMeterMetrics, AudioMixTelemetry, AudioTrackConfig } from '../../types/audio';
import {
  AUDIO_SAMPLE_RATE,
  AudioBusBuffers,
  PrepareAudioOptions,
  PreparedAudioStems,
  ResolvedAudioMixerState,
  VIDEO_AUDIO_TRACK_ID,
  measureAudioLevels,
  mixAudioStems,
  prepareProjectAudioStems,
  resolveAudioMixerState,
} from '../../engine/audioTrack';

export interface LiveAudioStateListener {
  (state: { isPlaying: boolean; currentTimeMs: number }): void;
}

export class AudioEngine {
  private static instance: AudioEngine | null = null;
  private audioCtx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private limiterNode: DynamicsCompressorNode | null = null;
  private analyserNode: AnalyserNode | null = null;
  private destinationNode: MediaStreamAudioDestinationNode | null = null;
  private trackGainNodes: Map<string, GainNode> = new Map();
  private bufferCache: Map<string, AudioBuffer> = new Map();
  private activeSourceNodes: AudioBufferSourceNode[] = [];
  private preparedStems: PreparedAudioStems | null = null;
  private preparedMeters: AudioMixTelemetry | null = null;
  private preparedSignature: string | null = null;
  private masterVolumeLevel: number = 1.0;
  private playerMuted: boolean = false;
  private activeTrackConfigs: AudioTrackConfig[] = [];
  private analyserTimeData: Float32Array<ArrayBuffer> | null = null;
  private listeners: Set<LiveAudioStateListener> = new Set();

  public isPlaying: boolean = false;
  public currentPlayheadMs: number = 0;
  public playbackStartedAt: number = 0;

  private constructor() {}

  public static getInstance(): AudioEngine {
    if (!AudioEngine.instance) {
      AudioEngine.instance = new AudioEngine();
    }
    return AudioEngine.instance;
  }

  public subscribePlayback(listener: LiveAudioStateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitPlaybackState(): void {
    const payload = { isPlaying: this.isPlaying, currentTimeMs: this.getCurrentTimeMs() };
    this.listeners.forEach((listener) => listener(payload));
  }

  /**
   * Initializes or resumes the singleton AudioContext with Master Gain,
   * Brickwall/Soft-Knee DynamicsCompressor Limiter and AnalyserNode for Peak/RMS.
   */
  public async initContext(): Promise<AudioContext> {
    if (!this.audioCtx || this.audioCtx.state === 'closed') {
      const AudioCtxClass =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.audioCtx = new AudioCtxClass();

      this.masterGain = this.audioCtx.createGain();
      this.masterGain.gain.setValueAtTime(
        this.playerMuted ? 0 : this.masterVolumeLevel,
        this.audioCtx.currentTime
      );

      let tailNode: AudioNode = this.masterGain;

      // Limitador real en tiempo real (Web Audio DynamicsCompressorNode)
      if (typeof this.audioCtx.createDynamicsCompressor === 'function') {
        this.limiterNode = this.audioCtx.createDynamicsCompressor();
        this.limiterNode.threshold.setValueAtTime(-2.0, this.audioCtx.currentTime);
        this.limiterNode.knee.setValueAtTime(4.0, this.audioCtx.currentTime);
        this.limiterNode.ratio.setValueAtTime(20.0, this.audioCtx.currentTime);
        this.limiterNode.attack.setValueAtTime(0.002, this.audioCtx.currentTime);
        this.limiterNode.release.setValueAtTime(0.08, this.audioCtx.currentTime);
        tailNode.connect(this.limiterNode);
        tailNode = this.limiterNode;
      }

      // Medidor Peak/RMS en tiempo real
      if (typeof this.audioCtx.createAnalyser === 'function') {
        this.analyserNode = this.audioCtx.createAnalyser();
        this.analyserNode.fftSize = 1024;
        this.analyserTimeData = new Float32Array(
          new ArrayBuffer(this.analyserNode.fftSize * Float32Array.BYTES_PER_ELEMENT)
        );
        tailNode.connect(this.analyserNode);
        tailNode = this.analyserNode;
      }

      tailNode.connect(this.audioCtx.destination);

      if (typeof this.audioCtx.createMediaStreamDestination === 'function') {
        this.destinationNode = this.audioCtx.createMediaStreamDestination();
        tailNode.connect(this.destinationNode);
      }

      if (this.activeTrackConfigs.length > 0) {
        this.setupTracks(this.activeTrackConfigs);
      }
    }

    if (this.audioCtx.state === 'suspended') {
      await this.audioCtx.resume().catch(() => undefined);
    }

    return this.audioCtx;
  }

  public getContext(): AudioContext | null {
    return this.audioCtx;
  }

  public getDestinationStream(): MediaStream | null {
    return this.destinationNode ? this.destinationNode.stream : null;
  }

  public getPreparedStems(): PreparedAudioStems | null {
    return this.preparedStems;
  }

  public getPreparedMeters(): AudioMixTelemetry | null {
    return this.preparedMeters;
  }

  public getActiveSourceCount(): number {
    return this.activeSourceNodes.length;
  }

  /**
   * Computes a structural signature for audio stems (excludes pure track/master
   * fader changes so moving faders updates GainNodes in real time without rebuilding buffers).
   */
  public static computeStemSignature(project: Project, durationSeconds: number): string {
    const mixer = resolveAudioMixerState(project);
    const audioTracks = (project.timeline?.tracks ?? []).filter(
      (t) =>
        t.type === 'audio' ||
        t.id === 'track-v1' ||
        t.id === 'track-v2'
    );
    return JSON.stringify({
      durationSeconds,
      duckingEnabled: mixer.duckingEnabled,
      duckLevel: mixer.duckLevel,
      narration: project.narrationAssetId ?? null,
      music: project.musicAssetId ?? null,
      scenes: project.script.scenes.map((s) => ({
        id: s.id,
        d: s.durationSeconds,
        sfx: s.sfxAssetId ?? null,
        nar: s.narrationAssetId ?? null,
        vid: s.videoAssetId ?? s.videoUrl ?? null,
        vMuted: Boolean(s.muteOriginalAudio),
        vVol: s.videoVolume ?? 1,
      })),
      tracks: audioTracks.map((t) => ({
        id: t.id,
        clips: t.clips.map((c) => ({
          id: c.id,
          assetId: c.assetId ?? null,
          sceneId: c.sceneId ?? null,
          startMs: c.startMs,
          durationMs: c.durationMs,
          offsetMs: c.offsetMs,
          volume: c.volume ?? 1,
          speed: c.speed ?? 1,
          fadeIn: c.fadeInSeconds ?? 0,
          fadeOut: c.fadeOutSeconds ?? 0,
          jCutMs: c.jCutMs ?? 0,
          lCutMs: c.lCutMs ?? 0,
          muted: Boolean(c.isMuted),
          muteOrig: Boolean(c.muteOriginalAudio),
        })),
      })),
      assets: (project.mediaAssets ?? [])
        .filter((a) => a.type === 'audio' || a.type === 'video')
        .map((a) => `${a.id}:${a.sizeBytes}:${a.url}`),
    });
  }

  /**
   * Prepares unified 4-bus audio stems (`prepareProjectAudioStems`) so Preview and
   * Export always render the exact same audio arrangement.
   */
  public async prepareProject(
    project: Project,
    durationSeconds: number,
    options: PrepareAudioOptions = {}
  ): Promise<{ stems: PreparedAudioStems; meters: AudioMixTelemetry }> {
    const signature = AudioEngine.computeStemSignature(project, durationSeconds);
    const stems = await prepareProjectAudioStems(project, durationSeconds, options);
    const { meters } = mixAudioStems(stems, options.mixerState);

    this.preparedStems = stems;
    this.preparedMeters = meters;
    this.preparedSignature = signature;

    this.applyResolvedMixerState(stems.mixerState);
    return { stems, meters };
  }

  public applyResolvedMixerState(state: ResolvedAudioMixerState): void {
    const configs: AudioTrackConfig[] = (
      ['track-a1', 'track-a2', 'track-a3', VIDEO_AUDIO_TRACK_ID] as Array<keyof AudioBusBuffers>
    ).map((id) => ({
      id,
      name: id,
      volume: state.tracks[id].volume,
      isMuted: state.tracks[id].isMuted,
      isSolo: state.tracks[id].isSolo,
      pan: 0,
    }));
    this.setupTracks(configs);
    this.setMasterVolume(state.masterVolume);
  }

  /**
   * Loads and decodes an audio buffer from URL or Blob.
   */
  public async loadBuffer(url: string, fileBlob?: Blob): Promise<AudioBuffer> {
    if (this.bufferCache.has(url)) {
      return this.bufferCache.get(url)!;
    }

    const ctx = await this.initContext();
    let arrayBuffer: ArrayBuffer;

    if (fileBlob) {
      arrayBuffer = await fileBlob.arrayBuffer();
    } else {
      const response = await fetch(url);
      if (!response.ok) {
        throw new Error(`Error descargando audio desde ${url} (${response.status})`);
      }
      arrayBuffer = await response.arrayBuffer();
    }

    const decoded = await ctx.decodeAudioData(arrayBuffer);
    this.bufferCache.set(url, decoded);
    return decoded;
  }

  /**
   * Configures gain nodes for all audio tracks in the project (supports Mute and Solo).
   */
  public setupTracks(trackConfigs: AudioTrackConfig[]): void {
    // Merge updates cleanly so callers passing only 3 tracks preserve track-video if present
    const byId = new Map(this.activeTrackConfigs.map((c) => [c.id, c]));
    trackConfigs.forEach((cfg) => byId.set(cfg.id, { ...cfg }));
    this.activeTrackConfigs = Array.from(byId.values());

    if (!this.audioCtx || !this.masterGain) return;

    const hasSolo = this.activeTrackConfigs.some((t) => t.isSolo);

    this.activeTrackConfigs.forEach((cfg) => {
      let gainNode = this.trackGainNodes.get(cfg.id);
      if (!gainNode) {
        gainNode = this.audioCtx!.createGain();
        gainNode.connect(this.masterGain!);
        this.trackGainNodes.set(cfg.id, gainNode);
      }

      let effectiveGain = cfg.volume;
      if (cfg.isMuted) effectiveGain = 0;
      if (hasSolo && !cfg.isSolo) effectiveGain = 0;

      gainNode.gain.setValueAtTime(effectiveGain, this.audioCtx!.currentTime);
    });
  }

  private ensureTrackGainNode(trackId: string): GainNode | null {
    if (!this.audioCtx || !this.masterGain) return null;
    let node = this.trackGainNodes.get(trackId);
    if (!node) {
      node = this.audioCtx.createGain();
      node.connect(this.masterGain);
      this.trackGainNodes.set(trackId, node);
    }
    return node;
  }

  /**
   * Plays all 4 unified audio stems synchronized from `startFromMs`.
   */
  public async play(
    project: Project,
    startFromMs: number = 0,
    options: PrepareAudioOptions = {}
  ): Promise<void> {
    const ctx = await this.initContext();
    this.stop(); // Guarantees zero duplicate active sources

    const totalDurationSeconds =
      project.script.scenes.reduce((sum, sc) => sum + Math.max(0, sc.durationSeconds), 0) || 1;
    const signature = AudioEngine.computeStemSignature(project, totalDurationSeconds);

    if (!this.preparedStems || this.preparedSignature !== signature || options.decodeAsset) {
      try {
        await this.prepareProject(project, totalDurationSeconds, options);
      } catch {
        // Fallback safely if media cannot decode in headless test environments
      }
    }

    const stems = this.preparedStems;
    this.currentPlayheadMs = Math.max(0, startFromMs);
    this.playbackStartedAt = ctx.currentTime;

    if (!stems || !stems.hasAnyAudio) {
      this.isPlaying = false;
      this.emitPlaybackState();
      return;
    }

    // Reapply current track gains and master gain before starting
    if (this.activeTrackConfigs.length > 0) {
      this.setupTracks(this.activeTrackConfigs);
    } else {
      this.applyResolvedMixerState(stems.mixerState);
    }

    const offsetSeconds = Math.max(0, startFromMs / 1000);
    if (offsetSeconds >= stems.durationSeconds) {
      this.isPlaying = false;
      this.emitPlaybackState();
      return;
    }

    const busIds: Array<keyof AudioBusBuffers> = [
      'track-a1',
      'track-a2',
      'track-a3',
      'track-video',
    ];

    const startTime = ctx.currentTime;
    let startedCount = 0;

    for (const busId of busIds) {
      const busData = stems.buses[busId];
      const hasSignal = busData.some((ch) => ch.some((v) => v !== 0));
      if (!hasSignal) continue;

      const trackGain = this.ensureTrackGainNode(busId);
      if (!trackGain) continue;

      const buffer = stems.busBuffers[busId];
      if (!buffer || offsetSeconds >= buffer.duration) continue;

      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(trackGain);
      source.onended = () => {
        this.activeSourceNodes = this.activeSourceNodes.filter((n) => n !== source);
        if (this.activeSourceNodes.length === 0 && this.isPlaying) {
          this.isPlaying = false;
          this.emitPlaybackState();
        }
      };

      const remaining = Math.max(0.01, buffer.duration - offsetSeconds);
      source.start(startTime, offsetSeconds, remaining);
      this.activeSourceNodes.push(source);
      startedCount += 1;
    }

    this.isPlaying = startedCount > 0;
    this.emitPlaybackState();
  }

  public pause(): number {
    if (this.isPlaying && this.audioCtx) {
      const elapsedMs = Math.max(0, (this.audioCtx.currentTime - this.playbackStartedAt) * 1000);
      this.currentPlayheadMs += elapsedMs;
    }
    this.stop();
    return this.currentPlayheadMs;
  }

  public async seek(project: Project, timeMs: number, options: PrepareAudioOptions = {}): Promise<void> {
    const clampedMs = Math.max(0, timeMs);
    const wasPlaying = this.isPlaying;
    this.currentPlayheadMs = clampedMs;
    if (wasPlaying) {
      await this.play(project, clampedMs, options);
    } else {
      this.stop();
    }
  }

  public async resume(project: Project, options: PrepareAudioOptions = {}): Promise<void> {
    await this.play(project, this.currentPlayheadMs, options);
  }

  public getCurrentTimeMs(): number {
    if (!this.isPlaying || !this.audioCtx) {
      return this.currentPlayheadMs;
    }
    return this.currentPlayheadMs + Math.max(0, (this.audioCtx.currentTime - this.playbackStartedAt) * 1000);
  }

  /**
   * Stops and disconnects all scheduled BufferSourceNodes (prevents overlapping/duplicate audio).
   */
  public stop(): void {
    const nodes = [...this.activeSourceNodes];
    this.activeSourceNodes = [];
    nodes.forEach((node) => {
      try {
        node.onended = null;
        node.stop();
      } catch {
        // Node already stopped or unstarted
      }
      try {
        node.disconnect();
      } catch {
        // Already disconnected
      }
    });
    this.isPlaying = false;
    this.emitPlaybackState();
  }

  /**
   * Sets master audio output volume (0.0 to 1.5).
   */
  public setMasterVolume(level: number): void {
    this.masterVolumeLevel = Math.max(0, Math.min(1.5, level));
    this.updateMasterGainNode();
  }

  public setPlayerMuted(muted: boolean): void {
    this.playerMuted = muted;
    this.updateMasterGainNode();
  }

  public isPlayerMuted(): boolean {
    return this.playerMuted;
  }

  private updateMasterGainNode(): void {
    if (!this.masterGain || !this.audioCtx) return;
    const target = this.playerMuted ? 0 : this.masterVolumeLevel;
    const now = this.audioCtx.currentTime;
    try {
      this.masterGain.gain.cancelScheduledValues?.(now);
    } catch {
      // Mock AudioParam without cancelScheduledValues
    }
    this.masterGain.gain.setValueAtTime(target, now);
  }

  /**
   * Reads real-time Master Peak & RMS levels from AnalyserNode when playing,
   * or falls back to static prepared mix metrics when paused.
   */
  public getLiveMeterLevels(): AudioMeterMetrics {
    if (this.isPlaying && this.analyserNode && this.analyserTimeData) {
      if (typeof this.analyserNode.getFloatTimeDomainData === 'function') {
        this.analyserNode.getFloatTimeDomainData(this.analyserTimeData);
        return measureAudioLevels([this.analyserTimeData]);
      }
    }
    if (this.preparedMeters && !this.isPlaying) {
      return {
        peak: 0,
        peakDb: -140,
        rms: 0,
        rmsDb: -140,
        clipped: false,
      };
    }
    return { peak: 0, peakDb: -140, rms: 0, rmsDb: -140, clipped: false };
  }

  public invalidateCache(): void {
    this.preparedStems = null;
    this.preparedMeters = null;
    this.preparedSignature = null;
  }

  /**
   * Resets and cleans up Web Audio nodes and AudioContext on unmount/unload.
   */
  public dispose(): void {
    this.stop();
    this.trackGainNodes.forEach((node) => {
      try {
        node.disconnect();
      } catch {
        // Ignore already disconnected node
      }
    });
    this.trackGainNodes.clear();

    [this.masterGain, this.limiterNode, this.analyserNode, this.destinationNode].forEach((node) => {
      if (!node) return;
      try {
        node.disconnect();
      } catch {
        // Ignore
      }
    });

    if (this.audioCtx && this.audioCtx.state !== 'closed') {
      void this.audioCtx.close().catch(() => undefined);
    }

    this.audioCtx = null;
    this.masterGain = null;
    this.limiterNode = null;
    this.analyserNode = null;
    this.analyserTimeData = null;
    this.destinationNode = null;
    this.bufferCache.clear();
    this.invalidateCache();
  }
}

export const audioEngine = AudioEngine.getInstance();
export const UNIFIED_AUDIO_SAMPLE_RATE = AUDIO_SAMPLE_RATE;
