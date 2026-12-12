// Pruebas de conexión reales para las 4 APIs configurables en Ajustes del proyecto.
import { DEFAULT_GEMINI_MODEL, GEMINI_API_BASE } from './gemini';
import { PEXELS_SEARCH_ENDPOINT } from './pexels';

export type ApiProviderId = 'gemini' | 'elevenlabs' | 'tts' | 'pexels';

export interface ConnectionTestResult {
  ok: boolean;
  message: string;
}

export async function testGeminiConnection(
  apiKey: string,
  model: string = DEFAULT_GEMINI_MODEL,
  fetchImpl: typeof fetch = fetch
): Promise<ConnectionTestResult> {
  const trimmedKey = apiKey.trim();
  if (!trimmedKey) {
    return { ok: false, message: 'Falta la clave de API de Gemini.' };
  }
  const targetModel = (model || DEFAULT_GEMINI_MODEL).trim();
  try {
    const response = await fetchImpl(
      `${GEMINI_API_BASE}/models/${encodeURIComponent(targetModel)}`,
      {
        method: 'GET',
        headers: { 'x-goog-api-key': trimmedKey },
      }
    );
    if (response.ok) {
      return { ok: true, message: `Conexión correcta con Gemini (${targetModel}).` };
    }
    return { ok: false, message: `Error de Gemini (HTTP ${response.status}).` };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : 'No se pudo conectar con Gemini.',
    };
  }
}

export async function testElevenLabsConnection(
  apiKey: string,
  fetchImpl: typeof fetch = fetch
): Promise<ConnectionTestResult> {
  const trimmedKey = apiKey.trim();
  if (!trimmedKey) {
    return { ok: false, message: 'Falta la clave de API de ElevenLabs.' };
  }
  try {
    const response = await fetchImpl('https://api.elevenlabs.io/v1/user', {
      method: 'GET',
      headers: { 'xi-api-key': trimmedKey },
    });
    if (response.ok) {
      return { ok: true, message: 'Conexión correcta con ElevenLabs.' };
    }
    return { ok: false, message: `Error de ElevenLabs (HTTP ${response.status}).` };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : 'No se pudo conectar con ElevenLabs.',
    };
  }
}

export async function testGoogleTtsConnection(
  apiKey: string,
  fetchImpl: typeof fetch = fetch
): Promise<ConnectionTestResult> {
  const trimmedKey = apiKey.trim();
  if (!trimmedKey) {
    return { ok: false, message: 'Falta la clave de Google Cloud TTS.' };
  }
  try {
    const response = await fetchImpl(
      `https://texttospeech.googleapis.com/v1/voices?key=${encodeURIComponent(trimmedKey)}&languageCode=es-US`,
      { method: 'GET' }
    );
    if (response.ok) {
      return { ok: true, message: 'Conexión correcta con Google Cloud TTS.' };
    }
    return { ok: false, message: `Error de Google Cloud TTS (HTTP ${response.status}).` };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : 'No se pudo conectar con Google Cloud TTS.',
    };
  }
}

export async function testPexelsConnection(
  apiKey: string,
  fetchImpl: typeof fetch = fetch
): Promise<ConnectionTestResult> {
  const trimmedKey = apiKey.trim();
  if (!trimmedKey) {
    return { ok: false, message: 'Falta la clave de API de Pexels.' };
  }
  try {
    const response = await fetchImpl(`${PEXELS_SEARCH_ENDPOINT}?query=nature&per_page=1`, {
      method: 'GET',
      headers: { Authorization: trimmedKey },
    });
    if (response.ok) {
      return { ok: true, message: 'Conexión correcta con Pexels.' };
    }
    return { ok: false, message: `Error de Pexels (HTTP ${response.status}).` };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : 'No se pudo conectar con Pexels.',
    };
  }
}
