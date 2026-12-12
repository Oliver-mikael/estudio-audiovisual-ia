// Renderizador Canvas 2D compartido sobre `EDLDocument` (Preview EDL + Exportación D.1).
//
// Reutiliza `TransitionEngine`, `subtitleAnimationFrame` y `colorGradeCss`
// en un único renderizador para vista previa y exportación.

import { TransitionEngine } from '../../services/animation/transitionEngine';
import { EDLClip, EDLColorGrade, EDLDocument } from '../../types/edl';
import { colorGradeCss } from '../colorGrade';
import { subtitleAnimationFrame } from '../textAnimation';
import {
  EvaluatedEdlLayer,
  EvaluatedEdlSubtitle,
  EvaluatedEdlTransform,
  ResolvedEdlMediaEntry,
  evaluateEdlFrameAt,
} from './edlPreview';

function edlColorFilter(grade?: EDLColorGrade): string {
  const parts: string[] = [];
  if (grade) {
    const base = colorGradeCss(grade);
    if (base && base !== 'none') {
      parts.push(base);
    }
    switch (grade.filterPreset) {
      case 'noir':
        parts.push('grayscale(1)');
        break;
      case 'vintage':
        parts.push('sepia(0.45) contrast(1.05)');
        break;
      case 'vivid':
        parts.push('saturate(1.35) contrast(1.06)');
        break;
      case 'cinematic':
        parts.push('contrast(1.12) saturate(1.08)');
        break;
      case 'documentary-warm':
        parts.push('sepia(0.18) saturate(1.08)');
        break;
      default:
        break;
    }
  }
  return parts.length > 0 ? parts.join(' ') : 'none';
}

export type EdlRenderMode = 'preview' | 'export';

export interface EdlRenderOptions {
  /** 'preview' muestra insignias de guía V2/pie EDL; 'export' limpia marcas de interfaz. */
  mode?: EdlRenderMode;
}

export class EdlCanvasRenderer {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private imageCache: Map<string, HTMLImageElement> = new Map();
  private imageFailed: Set<string> = new Set();
  private videoCache: Map<string, HTMLVideoElement> = new Map();
  private videoReady: Map<string, Promise<void>> = new Map();
  private scratchA: HTMLCanvasElement | null = null;
  private scratchB: HTMLCanvasElement | null = null;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const context = canvas.getContext('2d');
    if (!context) {
      throw new Error('Could not get 2D context from canvas');
    }
    this.ctx = context;
  }

  public dispose(): void {
    for (const video of this.videoCache.values()) {
      try {
        video.pause();
        video.removeAttribute('src');
        video.load();
      } catch {
        // Ignorar limpieza en entornos sin media element completo
      }
    }
    this.videoCache.clear();
    this.videoReady.clear();
    this.imageCache.clear();
    this.imageFailed.clear();
    this.scratchA = null;
    this.scratchB = null;
  }

  private getScratchCanvases(width: number, height: number): [HTMLCanvasElement, HTMLCanvasElement] {
    if (!this.scratchA) this.scratchA = document.createElement('canvas');
    if (!this.scratchB) this.scratchB = document.createElement('canvas');
    if (this.scratchA.width !== width || this.scratchA.height !== height) {
      this.scratchA.width = width;
      this.scratchA.height = height;
    }
    if (this.scratchB.width !== width || this.scratchB.height !== height) {
      this.scratchB.width = width;
      this.scratchB.height = height;
    }
    return [this.scratchA, this.scratchB];
  }

  public async preloadMedia(resolvedMedia: Record<string, ResolvedEdlMediaEntry>): Promise<void> {
    const entries = Object.values(resolvedMedia).filter(
      (entry) => entry.status === 'ready' && Boolean(entry.url)
    );

    await Promise.all(
      entries.map(async (entry) => {
        if (!entry.url) return;
        if (entry.kind === 'image') {
          await this.ensureImage(entry.url);
        } else if (entry.kind === 'video') {
          await this.ensureVideo(entry.url);
        }
      })
    );
  }

  private ensureImage(url: string): Promise<void> {
    if (this.imageCache.has(url) || this.imageFailed.has(url)) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => {
        this.imageCache.set(url, img);
        resolve();
      };
      img.onerror = () => {
        this.imageFailed.add(url);
        resolve();
      };
      img.src = url;
    });
  }

  private ensureVideo(url: string): Promise<void> {
    const pending = this.videoReady.get(url);
    if (pending) return pending;

    const video = document.createElement('video');
    video.src = url;
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    video.crossOrigin = 'anonymous';
    this.videoCache.set(url, video);

    const ready = new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      video.addEventListener('loadeddata', done, { once: true });
      video.addEventListener('error', done, { once: true });
      setTimeout(done, 4000);
      video.load();
    });

    this.videoReady.set(url, ready);
    return ready;
  }

  private async seekVideo(
    url: string | undefined,
    targetSeconds: number,
    loopSource: boolean = false
  ): Promise<void> {
    if (!url) return;
    await this.ensureVideo(url);
    const video = this.videoCache.get(url);
    if (!video || video.readyState < 2) return;

    const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
    const safeTarget = Math.max(0, targetSeconds);
    const wrappedOrClamped =
      duration > 0
        ? loopSource
          ? safeTarget % duration
          : safeTarget
        : 0;
    const clampedTarget =
      duration > 0 ? Math.max(0, Math.min(duration - 0.001, wrappedOrClamped)) : 0;

    if (Math.abs(video.currentTime - clampedTarget) < 0.004) return;

    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        video.removeEventListener('seeked', finish);
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, 300);
      video.addEventListener('seeked', finish, { once: true });
      try {
        video.currentTime = clampedTarget;
      } catch {
        finish();
      }
    });
  }

  public async renderFrameAt(
    edl: EDLDocument,
    timeSeconds: number,
    resolvedMedia: Record<string, ResolvedEdlMediaEntry>,
    options: EdlRenderOptions = {}
  ): Promise<void> {
    const mode: EdlRenderMode = options.mode ?? 'preview';
    const evaluated = evaluateEdlFrameAt(edl, timeSeconds, resolvedMedia);

    const seekTasks: Promise<void>[] = [];
    const scheduleSeekForLayer = (layer: EvaluatedEdlLayer) => {
      if (layer.clip.kind === 'video' && layer.mediaEntry?.status === 'ready') {
        seekTasks.push(
          this.seekVideo(layer.mediaEntry.url, layer.sourceTimeSeconds, layer.clip.loopSource)
        );
      }
      if (
        layer.activeTransition?.fromClip.kind === 'video' &&
        layer.activeTransition.fromMediaEntry?.status === 'ready'
      ) {
        seekTasks.push(
          this.seekVideo(
            layer.activeTransition.fromMediaEntry.url,
            layer.activeTransition.fromSourceTimeSeconds,
            layer.activeTransition.fromClip.loopSource
          )
        );
      }
    };

    if (evaluated.baseLayer) scheduleSeekForLayer(evaluated.baseLayer);
    evaluated.overlayLayers.forEach(scheduleSeekForLayer);

    if (seekTasks.length > 0) {
      await Promise.all(seekTasks);
    }

    this.renderEvaluatedFrame(edl, evaluated, mode);
  }

  private renderEvaluatedFrame(
    edl: EDLDocument,
    evaluated: ReturnType<typeof evaluateEdlFrameAt>,
    mode: EdlRenderMode
  ): void {
    const width = Math.max(2, Math.round(edl.sequence.canvas.width || 1280));
    const height = Math.max(2, Math.round(edl.sequence.canvas.height || 720));

    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }

    if (edl.sequence.durationFrames <= 0 || !evaluated.baseLayer) {
      this.drawEmptySlate(width, height, 'Sin clips en la propuesta EDL');
      return;
    }

    const base = evaluated.baseLayer;

    if (base.activeTransition) {
      const tr = base.activeTransition;
      const [canvasFrom, canvasTo] = this.getScratchCanvases(width, height);
      const ctxFrom = canvasFrom.getContext('2d');
      const ctxTo = canvasTo.getContext('2d');
      if (ctxFrom && ctxTo) {
        ctxFrom.clearRect(0, 0, width, height);
        this.drawClipContent(
          ctxFrom,
          width,
          height,
          tr.fromClip,
          tr.fromMediaStatus,
          tr.fromMediaEntry,
          tr.fromTransform,
          tr.fromColorGrade,
          false,
          mode
        );

        ctxTo.clearRect(0, 0, width, height);
        this.drawClipContent(
          ctxTo,
          width,
          height,
          base.clip,
          base.mediaStatus,
          base.mediaEntry,
          base.transform,
          base.colorGrade,
          false,
          mode
        );

        this.ctx.clearRect(0, 0, width, height);
        TransitionEngine.renderTransition(
          this.ctx,
          width,
          height,
          canvasFrom,
          canvasTo,
          tr.type,
          tr.progress,
          tr.easing
        );
      } else {
        this.drawClipContent(
          this.ctx,
          width,
          height,
          base.clip,
          base.mediaStatus,
          base.mediaEntry,
          base.transform,
          base.colorGrade,
          false,
          mode
        );
      }
    } else {
      this.ctx.clearRect(0, 0, width, height);
      this.drawClipContent(
        this.ctx,
        width,
        height,
        base.clip,
        base.mediaStatus,
        base.mediaEntry,
        base.transform,
        base.colorGrade,
        false,
        mode
      );
    }

    // Dibujar capas overlay / B-roll (track-v2+) encima de V1
    for (const overlay of evaluated.overlayLayers) {
      this.drawClipContent(
        this.ctx,
        width,
        height,
        overlay.clip,
        overlay.mediaStatus,
        overlay.mediaEntry,
        overlay.transform,
        overlay.colorGrade,
        true,
        mode
      );
    }

    // Gancho de intro si está habilitado en los primeros 3 s
    this.drawIntroHook(this.ctx, width, height, edl, evaluated.timeSeconds);

    // Subtítulos sincronizados desde EDL
    for (const sub of evaluated.activeSubtitles) {
      this.drawSubtitle(this.ctx, width, height, edl, sub);
    }

    // Indicador discreto de escena / tiempo solo en modo Preview EDL
    if (mode === 'preview') {
      this.drawFooterInfo(
        this.ctx,
        width,
        height,
        base.clip.name,
        evaluated.timeSeconds,
        evaluated.currentFrame
      );
    }
  }

  private drawClipContent(
    ctx: CanvasRenderingContext2D,
    width: number,
    height: number,
    clip: EDLClip,
    mediaStatus: EvaluatedEdlLayer['mediaStatus'],
    mediaEntry: ResolvedEdlMediaEntry | undefined,
    transform: EvaluatedEdlTransform,
    colorGrade: EDLColorGrade | undefined,
    isOverlay: boolean,
    mode: EdlRenderMode
  ): void {
    if (mediaStatus === 'missing') {
      this.drawMissingMediaSlate(ctx, width, height, clip, mediaEntry, isOverlay);
      return;
    }

    if (mediaStatus === 'generated-bg' || mediaStatus === 'text') {
      if (!isOverlay) {
        this.drawGeneratedBgSlate(ctx, width, height, clip, colorGrade);
      } else if (clip.textPayload) {
        this.drawOverlayTextClip(ctx, width, height, clip.textPayload, transform, clip.textStyle);
      }
      return;
    }

    const url = mediaEntry?.url;
    const video = clip.kind === 'video' && url ? this.videoCache.get(url) : undefined;
    const image = url ? this.imageCache.get(url) : undefined;
    const useVideo = Boolean(
      video && video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0
    );
    const source: CanvasImageSource | null = useVideo ? video! : image ?? null;
    const srcW = useVideo ? video!.videoWidth : image?.naturalWidth || image?.width || 0;
    const srcH = useVideo ? video!.videoHeight : image?.naturalHeight || image?.height || 0;

    if (!source || srcW <= 0 || srcH <= 0) {
      if (url && this.imageFailed.has(url)) {
        this.drawMissingMediaSlate(ctx, width, height, clip, mediaEntry, isOverlay);
      } else if (!isOverlay) {
        this.drawGeneratedBgSlate(ctx, width, height, clip, colorGrade);
      }
      return;
    }

    const isContain = transform.framing === 'contain';
    if (!isOverlay && isContain) {
      ctx.fillStyle = '#020617';
      ctx.fillRect(0, 0, width, height);
    }

    ctx.save();
    ctx.filter = edlColorFilter(colorGrade);
    ctx.globalAlpha = Math.max(0, Math.min(1, transform.opacity));
    ctx.translate(width / 2 + transform.x, height / 2 + transform.y);
    if (transform.rotation !== 0) {
      ctx.rotate((transform.rotation * Math.PI) / 180);
    }
    ctx.scale(transform.scale, transform.scale);

    const sourceRatio = srcW / srcH;
    const canvasRatio = width / height;
    let drawW = width;
    let drawH = height;
    if (isContain) {
      if (sourceRatio > canvasRatio) {
        drawW = width;
        drawH = width / sourceRatio;
      } else {
        drawH = height;
        drawW = height * sourceRatio;
      }
    } else if (sourceRatio > canvasRatio) {
      drawW = height * sourceRatio;
    } else {
      drawH = width / sourceRatio;
    }

    ctx.drawImage(source, -drawW / 2, -drawH / 2, drawW, drawH);
    ctx.restore();

    if (!isOverlay) {
      ctx.fillStyle = 'rgba(15, 23, 42, 0.32)';
      ctx.fillRect(0, 0, width, height);
    } else if (mode === 'preview') {
      // Marca discreta de capa B-roll/overlay en la esquina superior izquierda (solo Preview)
      ctx.save();
      ctx.fillStyle = 'rgba(15, 23, 42, 0.78)';
      ctx.beginPath();
      ctx.roundRect(24, 24, 150, 30, 8);
      ctx.fill();
      ctx.fillStyle = '#a5b4fc';
      ctx.font = '600 12px sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText('B-Roll · Pista V2', 36, 39);
      ctx.restore();
    }
  }

  private drawMissingMediaSlate(
    ctx: CanvasRenderingContext2D,
    width: number,
    height: number,
    clip: EDLClip,
    mediaEntry: ResolvedEdlMediaEntry | undefined,
    isOverlay: boolean
  ): void {
    ctx.save();
    if (isOverlay) {
      const boxW = Math.min(width * 0.65, 520);
      const boxH = 110;
      ctx.fillStyle = 'rgba(127, 29, 29, 0.88)';
      ctx.beginPath();
      ctx.roundRect((width - boxW) / 2, height * 0.16, boxW, boxH, 12);
      ctx.fill();
      ctx.strokeStyle = '#f87171';
      ctx.lineWidth = 2;
      ctx.stroke();

      ctx.fillStyle = '#fecaca';
      ctx.font = '700 18px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Recurso V2 no disponible', width / 2, height * 0.16 + 42);
      ctx.fillStyle = '#fee2e2';
      ctx.font = '400 14px sans-serif';
      ctx.fillText(mediaEntry?.name ?? clip.name, width / 2, height * 0.16 + 72);
    } else {
      ctx.fillStyle = '#1f1215';
      ctx.fillRect(0, 0, width, height);
      ctx.strokeStyle = '#ef4444';
      ctx.lineWidth = 3;
      ctx.strokeRect(24, 24, width - 48, height - 48);

      ctx.fillStyle = '#fca5a5';
      ctx.font = `700 ${Math.max(22, Math.round(width * 0.028))}px sans-serif`;
      ctx.textAlign = 'center';
      ctx.fillText('Recurso no disponible', width / 2, height / 2 - 22);

      ctx.fillStyle = '#fecaca';
      ctx.font = `500 ${Math.max(16, Math.round(width * 0.016))}px sans-serif`;
      ctx.fillText(mediaEntry?.name ?? clip.name, width / 2, height / 2 + 12);

      ctx.fillStyle = '#cbd5e1';
      ctx.font = `400 ${Math.max(13, Math.round(width * 0.012))}px sans-serif`;
      ctx.fillText(
        mediaEntry?.reason ?? 'No se sustituye por contenido ficticio.',
        width / 2,
        height / 2 + 44
      );
    }
    ctx.restore();
  }

  private drawGeneratedBgSlate(
    ctx: CanvasRenderingContext2D,
    width: number,
    height: number,
    clip: EDLClip,
    colorGrade: EDLColorGrade | undefined
  ): void {
    ctx.save();
    ctx.filter = edlColorFilter(colorGrade);
    const grad = ctx.createLinearGradient(0, 0, width, height);
    grad.addColorStop(0, '#090d16');
    grad.addColorStop(0.5, '#1e1b4b');
    grad.addColorStop(1, '#0f172a');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, width, height);

    ctx.fillStyle = '#e2e8f0';
    ctx.font = `600 ${Math.max(20, Math.round(width * 0.025))}px sans-serif`;
    ctx.textAlign = 'center';
    ctx.fillText(clip.name, width / 2, height / 2 - 10);

    ctx.fillStyle = '#94a3b8';
    ctx.font = `400 ${Math.max(14, Math.round(width * 0.013))}px sans-serif`;
    ctx.fillText('Escena sin recurso asignado (fondo base)', width / 2, height / 2 + 24);
    ctx.restore();
  }

  private drawOverlayTextClip(
    ctx: CanvasRenderingContext2D,
    width: number,
    height: number,
    text: string,
    transform: EvaluatedEdlTransform,
    textStyle?: EDLClip['textStyle']
  ): void {
    const fontSize = Math.max(14, Math.min(140, textStyle?.fontSize ?? Math.max(22, Math.round(width * 0.028))));
    const fontFamily = textStyle?.fontFamily ?? 'sans-serif';
    const textColor = textStyle?.color ?? '#ffffff';
    const bgColor = textStyle?.backgroundColor;
    const lines = text.split('\n').filter((line, _i, arr) => line.length > 0 || arr.length === 1);
    const lineHeight = fontSize * 1.25;

    ctx.save();
    ctx.globalAlpha = Math.max(0, Math.min(1, transform.opacity));
    ctx.translate(width / 2 + transform.x, height * 0.25 + transform.y);
    if (transform.rotation !== 0) {
      ctx.rotate((transform.rotation * Math.PI) / 180);
    }
    ctx.scale(transform.scale, transform.scale);
    ctx.font = `700 ${fontSize}px ${fontFamily}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    if (bgColor) {
      const maxWidth = lines.reduce((m, l) => Math.max(m, ctx.measureText(l).width), 0);
      const padX = Math.round(fontSize * 0.55);
      const padY = Math.round(fontSize * 0.35);
      const totalH = lines.length * lineHeight;
      ctx.fillStyle = bgColor;
      ctx.beginPath();
      ctx.roundRect(
        -maxWidth / 2 - padX,
        -totalH / 2 - padY,
        maxWidth + padX * 2,
        totalH + padY * 2,
        12
      );
      ctx.fill();
    }

    ctx.fillStyle = textColor;
    const startY = -((lines.length - 1) * lineHeight) / 2;
    lines.forEach((line, idx) => {
      ctx.fillText(line, 0, startY + idx * lineHeight, width * 0.88);
    });
    ctx.restore();
  }

  private drawIntroHook(
    ctx: CanvasRenderingContext2D,
    width: number,
    height: number,
    edl: EDLDocument,
    timeSeconds: number
  ): void {
    if (!edl.metadata.introHookEnabled || timeSeconds < 0 || timeSeconds >= 3) return;
    const text = (edl.metadata.introHookText || edl.metadata.title || '').trim();
    if (!text) return;

    const fadeOut = timeSeconds > 2.4 ? Math.max(0, (3 - timeSeconds) / 0.6) : 1;
    ctx.save();
    ctx.globalAlpha = fadeOut * 0.4;
    ctx.fillStyle = '#020617';
    ctx.fillRect(0, 0, width, height);

    ctx.globalAlpha = fadeOut;
    ctx.translate(width / 2, height * 0.44);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = `800 ${Math.round(width * 0.05)}px system-ui, -apple-system, sans-serif`;
    ctx.fillStyle = '#ffffff';
    ctx.fillText(text, 0, 0);
    ctx.restore();
  }

  private drawSubtitle(
    ctx: CanvasRenderingContext2D,
    width: number,
    height: number,
    edl: EDLDocument,
    sub: EvaluatedEdlSubtitle
  ): void {
    const frame = subtitleAnimationFrame(
      sub.text,
      sub.localTimeSeconds,
      0,
      sub.durationSeconds,
      sub.animation
    );
    if (frame.opacity <= 0) return;

    ctx.save();
    ctx.globalAlpha = frame.opacity;
    ctx.translate(0, frame.translateY);

    const boxH = 110;
    const boxY = height - boxH - 64;
    ctx.fillStyle = 'rgba(15, 23, 42, 0.85)';
    ctx.beginPath();
    ctx.roundRect(60, boxY, width - 120, boxH, 14);
    ctx.fill();

    ctx.fillStyle = sub.style?.color ?? edl.metadata.subtitleColor ?? '#ffffff';
    ctx.font = `600 24px ${sub.style?.fontFamily ?? edl.metadata.subtitleFontFamily ?? 'sans-serif'}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(frame.visibleText, width / 2, boxY + boxH / 2, width - 180);
    ctx.restore();
  }

  private drawFooterInfo(
    ctx: CanvasRenderingContext2D,
    _width: number,
    height: number,
    title: string,
    timeSeconds: number,
    currentFrame: number
  ): void {
    ctx.save();
    ctx.fillStyle = '#cbd5e1';
    ctx.font = '500 13px monospace';
    ctx.textAlign = 'left';
    ctx.fillText(
      `EDL Preview · ${title} · ${timeSeconds.toFixed(2)}s (f${currentFrame})`,
      36,
      height - 22
    );
    ctx.restore();
  }

  private drawEmptySlate(width: number, height: number, message: string): void {
    this.ctx.fillStyle = '#0f172a';
    this.ctx.fillRect(0, 0, width, height);
    this.ctx.fillStyle = '#94a3b8';
    this.ctx.font = '600 26px sans-serif';
    this.ctx.textAlign = 'center';
    this.ctx.fillText(message, width / 2, height / 2);
  }
}
