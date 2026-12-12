# Fase G — Plan de Compilación y Validación Física en Android

Este documento define la vía gratuita de compilación del APK de depuración y el protocolo reproducible de 12 pruebas para validar **Estudio Audiovisual Inteligente (EAI)** en un dispositivo Android real de gama media o baja.

---

## 1. Ruta de compilación gratuita (GitHub Actions)

Workflow configurado en `.github/workflows/android-debug-apk.yml` (sin servicios de pago ni firma de producción):

1. Configura **Node.js 20**, **JDK 21 (Temurin)** y **Android SDK 36** (`platforms;android-36`, `build-tools;36.0.0`, `platform-tools`).
2. Ejecuta `npm install`, `npx tsc --noEmit`, `npx eslint src`, `npm test` y `npm run build`.
3. Sincroniza Capacitor (`npx cap sync android`).
4. Compila el APK de depuración sin firma de producción (`cd android && ./gradlew assembleDebug --no-daemon`).
5. Publica el artefacto descargable **`estudio-audiovisual-debug-apk`** (`android/app/build/outputs/apk/debug/app-debug.apk`).

### Alternativa local (PC con Android Studio o SDK)

```bash
npm install
npm run build
npx cap sync android
cd android && ./gradlew assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

---

## 2. Ficha del dispositivo y entorno de prueba

Completar antes de iniciar el protocolo:

| Campo | Valor registrado |
|---|---|
| Modelo y fabricante | _(ej. Moto G32 / Redmi Note 11 / Galaxy A14)_ |
| RAM total y almacenamiento libre | _(ej. 4 GB RAM / 12 GB libres)_ |
| Versión de Android y WebView (`Android System WebView`) | _(ej. Android 13 / Chrome WebView 128.x)_ |
| Versión del APK instalado (commit / artifact ID) | _(pendiente de ejecución)_ |
| Nivel de batería inicial y temperatura ambiente | _(ej. 85% / 24 °C)_ |

---

## 3. Comandos opcionales de monitoreo por ADB

```bash
# Limpiar logcat previo y registrar errores de WebView / Capacitor
adb logcat -c
adb logcat | grep -E "Capacitor|chromium|AudioRecorder|Filesystem|Share|FATAL"

# Medir memoria del proceso durante exportación larga
adb shell dumpsys meminfo com.estudioaudiovisual.app

# Verificar temperatura de batería/dispositivo antes y después de exportar
adb shell dumpsys battery | grep temperature
```

---

## 4. Protocolo reproducible de 12 pruebas físicas

| # | Prueba | Pasos reproducibles | Resultado esperado | Tiempo | RAM / Temp | Errores / Limitaciones |
|---|---|---|---|---|---|---|
| 1 | **Instalación limpia** | Desinstalar versiones previas (`adb uninstall com.estudioaudiovisual.app` o manual), instalar el APK nuevo desde GitHub Actions y abrir la app. | Arranque sin cierre inesperado; no solicita permiso de micrófono ni almacenamiento al iniciar; no aparece botón de descarga de APK web dentro de la cabecera. | ___ s | ___ MB / ___ °C | |
| 2 | **Apertura y recuperación del proyecto** | Crear o abrir un proyecto en **Producción guiada** o **Modo Editor**, verificar que IndexedDB persiste escenas y estado inicial. | Carga fluida, sin pantalla en blanco ni errores de almacenamiento. | ___ s | ___ MB / ___ °C | |
| 3 | **Importación de vídeo e imágenes** | Importar al menos 1 vídeo MP4 (720p/1080p) y 2 imágenes desde la galería/archivos del teléfono en la Biblioteca o Producción guiada. | Miniaturas visibles, duración detectada y sin OOM al previsualizar en timeline/escenas. | ___ s | ___ MB / ___ °C | |
| 4 | **Grabación de narración** | Ir a grabación de voz y pulsar **Grabar** (1.ª vez: denegar permiso; 2.ª vez: aceptar; opcional: probar permiso revocado desde Ajustes de Android). | Si se deniega/revoca, muestra mensaje claro en español sin crashear; al aceptar, graba audio audible y se añade como clip de narración. | ___ s | ___ MB / ___ °C | |
| 5 | **Exportación MP4 horizontal (16:9)** | Abrir modal de exportación, elegir **MP4 (1280×720 / 16:9)** y esperar fin de render (probar también botón **Cancelar** en un segundo intento). | Barra de progreso avanza hasta 100%; el archivo MP4 final incluye vídeo + audio sincronizados; la cancelación aborta limpio sin dañar el proyecto. | ___ s | ___ MB / ___ °C | |
| 6 | **Exportación MP4 vertical (9:16)** | Elegir perfil vertical **9:16** (limitado en móvil a máx. **720×1280**) y exportar. | Resolución respetada en vertical sin estiramiento ni recortes rotos; sin cierre por falta de memoria. | ___ s | ___ MB / ___ °C | |
| 7 | **Exportación WebM** | Abrir modal de exportación, cambiar contenedor a **WebM** y exportar el mismo montaje corto. | Archivo `.webm` válido generado con audio y pista de vídeo; si algún códec falta, muestra respaldo o error claro. | ___ s | ___ MB / ___ °C | |
| 8 | **Reproducción integrada** | Reproducir el vídeo recién exportado directamente en el `<video controls playsInline>` integrado tras finalizar el render. | Reproducción fluida de imagen y audio dentro del WebView sin depender de descarga externa. | ___ s | ___ MB / ___ °C | |
| 9 | **Guardado en Documentos** | Pulsar **Guardar en dispositivo** tras exportar y verificar en la app **Archivos** / **Documentos/EstudioAudiovisual/** del teléfono. | Muestra confirmación con ruta `Documentos/EstudioAudiovisual/...`; el archivo existe con tamaño completo y se reproduce en galería/reproductor del sistema. | ___ s | ___ MB / ___ °C | |
| 10 | **Compartición con otra aplicación** | Pulsar **Compartir** (probar cancelar con tecla Atrás en 1.er intento; en 2.º intento enviar a WhatsApp, Drive o Files). | Cancelar no muestra falso error; compartir abre selector nativo Android via `FileProvider` y entrega el MP4 real sin errores de URI/permisos. | ___ s | ___ MB / ___ °C | |
| 11 | **Exportación e importación de respaldo `.eai`** | Exportar copia `.eai` desde cabecera/Inicio, verificar guardado en `Documentos/EstudioAudiovisual/`, borrar o cambiar proyecto e importar el `.eai`. | El `.eai` se guarda con firma SHA-256 válida y al reimportarse restaura escenas, guion y binarios multimedia intactos. | ___ s | ___ MB / ___ °C | |
| 12 | **Cierre, reapertura y recuperación** | Forzar cierre de la app (recientes/sistema) tras editar y usar **Deshacer/Rehacer**, reabrirla y comprobar proyecto e historial. | Al reabrir, conserva el proyecto en IndexedDB, resuelve los blobs multimedia (`blob:`) sin imágenes/vídeos rotos y mantiene la app utilizable. | ___ s | ___ MB / ___ °C | |

---

## 5. Criterio de cierre de Fase G

La **Fase G** solo puede darse por cerrada tras:
1. Descargar el APK real compilado (`estudio-audiovisual-debug-apk`) desde GitHub Actions o Gradle local.
2. Ejecutar las **12 pruebas** en un dispositivo Android físico real con registro completo de errores, tiempos, consumo de RAM, temperatura y limitaciones observadas.
