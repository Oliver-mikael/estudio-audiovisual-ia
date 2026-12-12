// Generación de miniatura automática al exportar (Fase 51).
import { Project } from '../types';

export interface ThumbnailFrameRenderer {
  prepareFrame(project: Project, timeSeconds: number): Promise<void>;
  renderFrame(project: Project, timeSeconds: number): void;
}

export const THUMBNAIL_WIDTH = 1280;
export const THUMBNAIL_HEIGHT = 720;
export const THUMBNAIL_CAPTURE_SECONDS = 1;

export function slugifyProjectTitle(title: string): string {
  return (
    title
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 80) || 'video'
  );
}

export function buildThumbnailFileName(project: Project): string {
  return `${slugifyProjectTitle(project.title)}-miniatura.jpg`;
}

function wrapCenteredLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number
): string[] {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return ['Video'];
  const lines: string[] = [];
  let current = words[0];

  for (let i = 1; i < words.length; i++) {
    const candidate = `${current} ${words[i]}`;
    if (ctx.measureText(candidate).width <= maxWidth) {
      current = candidate;
    } else {
      lines.push(current);
      current = words[i];
    }
  }
  lines.push(current);
  return lines.slice(0, 3);
}

export function drawThumbnailFrame(
  targetCanvas: HTMLCanvasElement,
  sourceCanvas: HTMLCanvasElement,
  title: string
): void {
  targetCanvas.width = THUMBNAIL_WIDTH;
  targetCanvas.height = THUMBNAIL_HEIGHT;

  const ctx = targetCanvas.getContext('2d');
  if (!ctx) {
    throw new Error('No se pudo crear el contexto 2D para la miniatura.');
  }

  ctx.fillStyle = '#0f172a';
  ctx.fillRect(0, 0, THUMBNAIL_WIDTH, THUMBNAIL_HEIGHT);

  if (sourceCanvas.width > 0 && sourceCanvas.height > 0) {
    const scale = Math.max(
      THUMBNAIL_WIDTH / sourceCanvas.width,
      THUMBNAIL_HEIGHT / sourceCanvas.height
    );
    const drawW = sourceCanvas.width * scale;
    const drawH = sourceCanvas.height * scale;
    const drawX = (THUMBNAIL_WIDTH - drawW) / 2;
    const drawY = (THUMBNAIL_HEIGHT - drawH) / 2;
    ctx.drawImage(sourceCanvas, drawX, drawY, drawW, drawH);
  }

  // Velo sutil para que el título grande centrado sea siempre legible.
  const scrim = ctx.createLinearGradient(0, 0, 0, THUMBNAIL_HEIGHT);
  scrim.addColorStop(0, 'rgba(2, 6, 23, 0.25)');
  scrim.addColorStop(0.5, 'rgba(2, 6, 23, 0.55)');
  scrim.addColorStop(1, 'rgba(2, 6, 23, 0.35)');
  ctx.fillStyle = scrim;
  ctx.fillRect(0, 0, THUMBNAIL_WIDTH, THUMBNAIL_HEIGHT);

  const fontSize = 68;
  const lineHeight = 82;
  ctx.save();
  ctx.font = `800 ${fontSize}px system-ui, -apple-system, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#ffffff';
  ctx.shadowColor = 'rgba(0, 0, 0, 0.85)';
  ctx.shadowBlur = 24;
  ctx.shadowOffsetY = 4;

  const lines = wrapCenteredLines(ctx, title || 'Estudio Audiovisual', THUMBNAIL_WIDTH * 0.84);
  const startY = THUMBNAIL_HEIGHT / 2 - ((lines.length - 1) * lineHeight) / 2;
  lines.forEach((line, index) => {
    ctx.fillText(line, THUMBNAIL_WIDTH / 2, startY + index * lineHeight);
  });
  ctx.restore();
}

export async function generateExportThumbnail(
  project: Project,
  renderEngine: ThumbnailFrameRenderer,
  sourceCanvas: HTMLCanvasElement,
  durationSeconds: number
): Promise<{ blob: Blob; fileName: string; width: number; height: number }> {
  const captureTime =
    durationSeconds >= THUMBNAIL_CAPTURE_SECONDS
      ? THUMBNAIL_CAPTURE_SECONDS
      : Math.max(0, durationSeconds * 0.5);

  await renderEngine.prepareFrame(project, captureTime);
  renderEngine.renderFrame(project, captureTime);

  const thumbCanvas = document.createElement('canvas');
  drawThumbnailFrame(thumbCanvas, sourceCanvas, project.title);

  const blob = await new Promise<Blob>((resolve, reject) => {
    thumbCanvas.toBlob(
      (result) => {
        if (result) resolve(result);
        else reject(new Error('No se pudo generar el archivo JPEG de la miniatura.'));
      },
      'image/jpeg',
      0.92
    );
  });

  return {
    blob,
    fileName: buildThumbnailFileName(project),
    width: THUMBNAIL_WIDTH,
    height: THUMBNAIL_HEIGHT,
  };
}
