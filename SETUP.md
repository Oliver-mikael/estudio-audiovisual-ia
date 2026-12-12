# Guía rápida de instalación (SETUP)

Requisitos: Node.js 18 o superior y npm.

## 1. Clonar e instalar
```bash
git clone https://github.com/Oliver-mikael/estudio-audiovisual-ia.git
cd estudio-audiovisual-ia
npm install
```

## 2. Arrancar la aplicación
```bash
npm run dev
```
Abre `http://localhost:3000` en tu navegador.

## 3. Configurar las 4 claves de API (opcionales)
Dentro de la app, ve a la pestaña **Ajustes** → **Claves de API del proyecto** y pega tus claves:
1. **Gemini** (guiones con IA): obtén tu clave gratis en `https://aistudio.google.com/app/apikey`.
2. **ElevenLabs** (voz neuronal opcional): créala en `https://elevenlabs.io/app/settings/api-keys`.
3. **Google Cloud Text-to-Speech** (voz en MP3): habilita la API en Google Cloud Console y crea una clave.
4. **Pexels** (imágenes automáticas): obtén tu clave gratis en `https://www.pexels.com/api/`.

Usa **Probar conexión** junto a cada campo para verificar que responde `✅`. Las claves se guardan solo en tu navegador (IndexedDB).
