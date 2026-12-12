import { describe, expect, it } from 'vitest';
import {
  AUDIO_BITRATE,
  KEYFRAME_INTERVAL_SECONDS,
  videoBitrateForResolution,
} from '../engine/exporter';
import {
  THUMBNAIL_CAPTURE_SECONDS,
  THUMBNAIL_HEIGHT,
  THUMBNAIL_WIDTH,
  buildThumbnailFileName,
} from '../engine/thumbnail';
import { createEmptyProject } from '../data/newProject';

describe('Calidad de exportación (Fase 50) y Miniatura automática (Fase 51)', () => {
  it('asigna el bitrate de video según la resolución (2500 / 1500 / 800 kbps)', () => {
    expect(videoBitrateForResolution(1920, 1080)).toBe(2_500_000);
    expect(videoBitrateForResolution(1080, 1920)).toBe(2_500_000);
    expect(videoBitrateForResolution(1280, 720)).toBe(1_500_000);
    expect(videoBitrateForResolution(720, 720)).toBe(1_500_000);
    expect(videoBitrateForResolution(854, 480)).toBe(800_000);
  });

  it('usa Opus a 192 kbps y keyframe cada 2 segundos', () => {
    expect(AUDIO_BITRATE).toBe(192_000);
    expect(KEYFRAME_INTERVAL_SECONDS).toBe(2);
  });

  it('define miniatura 1280x720 en el segundo 1 y nombre {titulo}-miniatura.jpg', () => {
    expect(THUMBNAIL_WIDTH).toBe(1280);
    expect(THUMBNAIL_HEIGHT).toBe(720);
    expect(THUMBNAIL_CAPTURE_SECONDS).toBe(1);

    const p = createEmptyProject('Historia del Láser: Parte 1');
    p.title = 'Historia del Láser: Parte 1';
    expect(buildThumbnailFileName(p)).toBe('historia-del-laser-parte-1-miniatura.jpg');
  });
});
