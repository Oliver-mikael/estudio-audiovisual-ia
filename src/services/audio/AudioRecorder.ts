// Real Voice Recorder Service via navigator.mediaDevices and MediaRecorder (Phase 7D)
import { MediaAsset } from '../../types';
import { VoiceRecordingSession } from '../../types/audio';

export class AudioRecorder {
  private mediaRecorder: MediaRecorder | null = null;
  private audioStream: MediaStream | null = null;
  private recordedChunks: Blob[] = [];
  private startTime: number = 0;
  private timerInterval: ReturnType<typeof setInterval> | null = null;

  private onUpdateCallback?: (session: VoiceRecordingSession) => void;

  public setOnUpdate(cb: (session: VoiceRecordingSession) => void): void {
    this.onUpdateCallback = cb;
  }

  /**
   * Non-intrusive check of microphone permission state (never triggers a system prompt).
   */
  public async getMicrophonePermissionState(): Promise<'granted' | 'denied' | 'prompt' | 'unknown'> {
    if (typeof navigator === 'undefined' || !navigator.permissions?.query) {
      return 'unknown';
    }
    try {
      const status = await navigator.permissions.query({
        name: 'microphone' as PermissionName,
      });
      if (status.state === 'granted' || status.state === 'denied' || status.state === 'prompt') {
        return status.state;
      }
      return 'unknown';
    } catch {
      return 'unknown';
    }
  }

  private releaseStream(): void {
    if (this.audioStream) {
      this.audioStream.getTracks().forEach((track) => track.stop());
      this.audioStream = null;
    }
  }

  /**
   * Request microphone permission ONLY when user starts recording and initialize MediaRecorder.
   */
  public async startRecording(): Promise<void> {
    if (this.mediaRecorder && this.mediaRecorder.state === 'recording') {
      return;
    }

    try {
      if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
        throw new Error('Este dispositivo o WebView no soporta captura de audio por micrófono.');
      }

      const preCheckState = await this.getMicrophonePermissionState();
      if (preCheckState === 'denied') {
        throw new Error(
          'El permiso de micrófono está revocado o bloqueado. Actívalo en Ajustes de Android > Aplicaciones > Estudio Audiovisual Inteligente > Permisos.'
        );
      }

      this.recordedChunks = [];
      this.audioStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });

      // Detect best supported MIME type
      let mimeType = 'audio/webm;codecs=opus';
      if (typeof MediaRecorder !== 'undefined') {
        if (!MediaRecorder.isTypeSupported(mimeType)) {
          mimeType = 'audio/webm';
        }
        if (!MediaRecorder.isTypeSupported(mimeType)) {
          mimeType = 'audio/mp4';
        }
        if (!MediaRecorder.isTypeSupported(mimeType)) {
          mimeType = '';
        }
      } else {
        this.releaseStream();
        throw new Error('MediaRecorder no está disponible para grabar audio en este entorno.');
      }

      this.mediaRecorder = new MediaRecorder(
        this.audioStream,
        mimeType ? { mimeType } : undefined
      );

      this.mediaRecorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) {
          this.recordedChunks.push(e.data);
        }
      };

      this.mediaRecorder.start(100); // 100ms chunks
      this.startTime = Date.now();

      this.timerInterval = setInterval(() => {
        const durationMs = Date.now() - this.startTime;
        this.emitUpdate({
          isRecording: true,
          isPaused: false,
          durationMs,
          mimeType: this.mediaRecorder?.mimeType || 'audio/webm',
        });
      }, 200);

      this.emitUpdate({
        isRecording: true,
        isPaused: false,
        durationMs: 0,
        mimeType: this.mediaRecorder.mimeType || 'audio/webm',
      });
    } catch (err: unknown) {
      this.releaseStream();
      this.mediaRecorder = null;
      console.error('Error al acceder al micrófono:', err);
      const errorObj = err instanceof Error ? err : null;
      const errName = errorObj?.name || '';
      let errMsg: string;
      if (errName === 'NotAllowedError' || errName === 'PermissionDeniedError') {
        const currentState = await this.getMicrophonePermissionState();
        errMsg =
          currentState === 'denied'
            ? 'Permiso de micrófono revocado o denegado permanentemente. Actívalo manualmente en los Ajustes de Android.'
            : 'Permiso de micrófono denegado o cancelado. Puedes intentarlo de nuevo cuando estés listo para grabar.';
      } else if (errName === 'NotFoundError' || errName === 'DevicesNotFoundError') {
        errMsg = 'No se detectó ningún micrófono disponible en el dispositivo.';
      } else if (errName === 'NotReadableError' || errName === 'TrackStartError') {
        errMsg = 'El micrófono está ocupado por otra aplicación en este momento.';
      } else if (errName === 'AbortError') {
        errMsg = 'La solicitud de acceso al micrófono fue cancelada.';
      } else if (errName === 'SecurityError') {
        errMsg = 'Acceso al micrófono bloqueado por políticas de seguridad del WebView.';
      } else {
        errMsg = errorObj?.message || 'Error inicializando grabador de audio.';
      }
      this.emitUpdate({
        isRecording: false,
        isPaused: false,
        durationMs: 0,
        mimeType: '',
        errorMessage: errMsg,
      });
      throw new Error(errMsg);
    }
  }

  /**
   * Stops recording and produces final audio Blob and MediaAsset.
   */
  public async stopRecording(clipName?: string): Promise<{ blob: Blob; asset: MediaAsset }> {
    if (!this.mediaRecorder || this.mediaRecorder.state === 'inactive') {
      throw new Error('No hay una grabación de audio activa');
    }

    if (this.timerInterval) {
      clearInterval(this.timerInterval);
      this.timerInterval = null;
    }
    const finalDurationMs = Date.now() - this.startTime;

    return new Promise((resolve, reject) => {
      this.mediaRecorder!.onstop = () => {
        try {
          const mimeType = this.mediaRecorder?.mimeType || 'audio/webm';
          const blob = new Blob(this.recordedChunks, { type: mimeType });
          const url = URL.createObjectURL(blob);

          // Clean up stream tracks
          this.releaseStream();

          const asset: MediaAsset = {
            id: `asset-rec-${Date.now()}`,
            name: clipName || `Locución Grabada ${new Date().toLocaleTimeString()}`,
            type: 'audio',
            url,
            fileBlob: blob,
            mimeType,
            sizeBytes: blob.size,
            durationSeconds: Math.max(0.25, Number((finalDurationMs / 1000).toFixed(3))),
            license: 'Grabación de voz original del usuario (Propietario)',
            provenance: 'Micrófono local en cliente',
            createdAt: Date.now(),
          };

          this.emitUpdate({
            isRecording: false,
            isPaused: false,
            durationMs: finalDurationMs,
            audioBlob: blob,
            audioUrl: url,
            mimeType,
          });

          resolve({ blob, asset });
        } catch (err) {
          this.releaseStream();
          reject(err);
        }
      };

      this.mediaRecorder!.onerror = (e) => {
        this.releaseStream();
        reject(e);
      };

      this.mediaRecorder!.stop();
    });
  }

  public isRecordingActive(): boolean {
    return this.mediaRecorder?.state === 'recording';
  }

  private emitUpdate(session: VoiceRecordingSession): void {
    if (this.onUpdateCallback) {
      this.onUpdateCallback(session);
    }
  }
}

export const audioRecorder = new AudioRecorder();
