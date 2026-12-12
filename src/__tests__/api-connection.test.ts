import { describe, expect, it, vi } from 'vitest';
import {
  testElevenLabsConnection,
  testGeminiConnection,
  testGoogleTtsConnection,
  testPexelsConnection,
} from '../engine/apiConnectionTest';

describe('Pruebas de conexión de APIs (Fase 49)', () => {
  it('fallan inmediatamente sin clave configurada', async () => {
    expect((await testGeminiConnection('')).ok).toBe(false);
    expect((await testElevenLabsConnection('   ')).ok).toBe(false);
    expect((await testGoogleTtsConnection('')).ok).toBe(false);
    expect((await testPexelsConnection('')).ok).toBe(false);
  });

  it('realizan fetch real al endpoint correspondiente y reportan éxito con HTTP 200', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 } as Response);

    const g = await testGeminiConnection('AIza-test', 'gemini-2.5-flash', fetchMock);
    const e = await testElevenLabsConnection('sk-test', fetchMock);
    const t = await testGoogleTtsConnection('AIza-tts', fetchMock);
    const p = await testPexelsConnection('pexels-key', fetchMock);

    expect(g.ok).toBe(true);
    expect(e.ok).toBe(true);
    expect(t.ok).toBe(true);
    expect(p.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls[0][0]).toContain('generativelanguage.googleapis.com');
    expect(fetchMock.mock.calls[1][0]).toContain('api.elevenlabs.io/v1/user');
    expect(fetchMock.mock.calls[2][0]).toContain('texttospeech.googleapis.com');
    expect(fetchMock.mock.calls[3][0]).toContain('api.pexels.com');
  });

  it('reportan error cuando la API responde 401/403', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 401 } as Response);

    const g = await testGeminiConnection('bad', 'gemini-2.5-flash', fetchMock);
    const e = await testElevenLabsConnection('bad', fetchMock);
    const t = await testGoogleTtsConnection('bad', fetchMock);
    const p = await testPexelsConnection('bad', fetchMock);

    expect(g.ok).toBe(false);
    expect(e.ok).toBe(false);
    expect(t.ok).toBe(false);
    expect(p.ok).toBe(false);
  });
});
