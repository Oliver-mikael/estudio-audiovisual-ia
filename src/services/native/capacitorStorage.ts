import { Capacitor } from '@capacitor/core';
import { Directory, Filesystem } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';

/**
 * 384 KiB chunk size: divisible by 3 so each slice encodes cleanly to Base64
 * without intermediate '=' padding and avoids holding entire large MP4/WebM
 * exports as monolithic Base64 strings in JS RAM.
 */
export const NATIVE_WRITE_CHUNK_BYTES = 393_216;
export const APP_NATIVE_FOLDER = 'EstudioAudiovisual';

export interface NativeSaveResult {
  saved: boolean;
  uri: string;
  path: string;
  directory: Directory;
  locationLabel: string;
  usedFallbackDirectory: boolean;
}

export interface NativeShareResult {
  shared: boolean;
  canceled?: boolean;
  uri?: string;
}

export function isNativeCapacitorPlatform(): boolean {
  try {
    return typeof Capacitor !== 'undefined' && Capacitor.isNativePlatform();
  } catch {
    return false;
  }
}

export function isNativeAndroidPlatform(): boolean {
  try {
    return isNativeCapacitorPlatform() && Capacitor.getPlatform() === 'android';
  } catch {
    return false;
  }
}

export function sanitizeNativeFileName(fileName: string): string {
  const base = fileName
    .split(/[\\/]/)
    .pop()
    ?.replace(/[^\w.\-() ]+/g, '_')
    .replace(/^\.+/, '')
    .trim();
  return base && base.length > 0 ? base : `archivo-${Date.now()}.bin`;
}

export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  if (bytes.length === 0) return '';

  if (typeof btoa === 'function') {
    const SLICE = 0x2000; // 8 KiB sub-slices to avoid call stack overflow
    let binary = '';
    for (let i = 0; i < bytes.length; i += SLICE) {
      const sub = bytes.subarray(i, Math.min(i + SLICE, bytes.length));
      binary += String.fromCharCode.apply(null, Array.from(sub));
    }
    return btoa(binary);
  }

  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }

  throw new Error('No hay codificador Base64 disponible en este entorno.');
}

function normalizeSafeRelativePath(relativePath: string): string {
  const cleaned = relativePath.replace(/\\/g, '/').replace(/^\/+/, '').trim();
  const segments = cleaned.split('/').filter(Boolean);
  if (segments.length === 0 || segments.some((seg) => seg === '.' || seg === '..')) {
    throw new Error('Ruta relativa nativa inválida.');
  }
  return segments.join('/');
}

function getValidatedChunkSize(requested?: number): number {
  if (!requested || requested <= 0) return NATIVE_WRITE_CHUNK_BYTES;
  const remainder = requested % 3;
  return remainder === 0 ? requested : requested + (3 - remainder);
}

/**
 * Writes a Blob incrementally using Filesystem.writeFile + Filesystem.appendFile
 * so large video/backup blobs never need a full-file Base64 copy in JS RAM.
 * Cleans up partial output if an intermediate chunk fails.
 */
export async function writeBlobToNativeFile(
  blob: Blob,
  relativePath: string,
  directory: Directory,
  options?: { chunkSize?: number }
): Promise<{ uri: string; path: string; directory: Directory }> {
  const cleanPath = normalizeSafeRelativePath(relativePath);
  const chunkSize = getValidatedChunkSize(options?.chunkSize);

  if (blob.size === 0) {
    const res = await Filesystem.writeFile({
      path: cleanPath,
      data: '',
      directory,
      recursive: true,
    });
    const uri =
      res?.uri ||
      (await Filesystem.getUri({ path: cleanPath, directory }).catch(() => ({ uri: '' }))).uri;
    return { uri, path: cleanPath, directory };
  }

  let firstUri = '';
  let wroteFirstChunk = false;
  try {
    for (let offset = 0; offset < blob.size; offset += chunkSize) {
      const end = Math.min(offset + chunkSize, blob.size);
      const sliceBuffer = await blob.slice(offset, end).arrayBuffer();
      const base64Chunk = arrayBufferToBase64(sliceBuffer);

      if (offset === 0) {
        const res = await Filesystem.writeFile({
          path: cleanPath,
          data: base64Chunk,
          directory,
          recursive: true,
        });
        wroteFirstChunk = true;
        firstUri = res?.uri || '';
      } else {
        await Filesystem.appendFile({
          path: cleanPath,
          data: base64Chunk,
          directory,
        });
      }
    }
  } catch (err) {
    if (wroteFirstChunk && typeof Filesystem.deleteFile === 'function') {
      await Filesystem.deleteFile({ path: cleanPath, directory }).catch(() => undefined);
    }
    throw err;
  }

  const finalUri =
    firstUri ||
    (await Filesystem.getUri({ path: cleanPath, directory }).catch(() => ({ uri: '' }))).uri;

  return {
    uri: finalUri,
    path: cleanPath,
    directory,
  };
}

/**
 * Saves an exported video or thumbnail natively on Android (Documents/EstudioAudiovisual,
 * falling back to app-private Data directory if legacy public storage permission is denied).
 */
export async function saveExportedVideoNatively(
  blob: Blob,
  fileName: string
): Promise<NativeSaveResult> {
  const safeName = sanitizeNativeFileName(fileName);
  const relativePath = `${APP_NATIVE_FOLDER}/${safeName}`;

  try {
    const permStatus = await Filesystem.checkPermissions().catch(() => ({
      publicStorage: 'granted' as const,
    }));
    if (permStatus.publicStorage !== 'granted') {
      await Filesystem.requestPermissions().catch(() => undefined);
    }

    const written = await writeBlobToNativeFile(blob, relativePath, Directory.Documents);
    return {
      saved: true,
      uri: written.uri,
      path: written.path,
      directory: Directory.Documents,
      locationLabel: `Documentos/${APP_NATIVE_FOLDER}/${safeName}`,
      usedFallbackDirectory: false,
    };
  } catch (documentsError) {
    try {
      const fallbackWritten = await writeBlobToNativeFile(blob, relativePath, Directory.Data);
      return {
        saved: true,
        uri: fallbackWritten.uri,
        path: fallbackWritten.path,
        directory: Directory.Data,
        locationLabel: `Almacenamiento de la app (${APP_NATIVE_FOLDER}/${safeName})`,
        usedFallbackDirectory: true,
      };
    } catch (fallbackError) {
      const primaryMsg =
        documentsError instanceof Error ? documentsError.message : 'error en Documentos';
      const secondaryMsg =
        fallbackError instanceof Error ? fallbackError.message : 'error en almacenamiento interno';
      throw new Error(
        `No se pudo guardar el archivo en el dispositivo (${primaryMsg}; respaldo: ${secondaryMsg}).`
      );
    }
  }
}

export async function saveEaiBackupNatively(
  blob: Blob,
  fileName: string
): Promise<NativeSaveResult> {
  return saveExportedVideoNatively(blob, fileName);
}

function isShareCanceledError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const errObj = err as { name?: string; message?: string };
  const msg = (errObj.message || '').toLowerCase();
  return (
    errObj.name === 'AbortError' ||
    msg.includes('share canceled') ||
    msg.includes('cancelled') ||
    msg.includes('canceled')
  );
}

export function isValidNativeFileUri(uri: string | undefined): uri is string {
  if (!uri || !/^file:\/\//i.test(uri)) return false;
  try {
    const rawWithoutScheme = uri.slice('file://'.length);
    if (/[\\?#]/.test(rawWithoutScheme)) return false;
    const rawSegments = decodeURIComponent(rawWithoutScheme).split('/').filter(Boolean);
    if (rawSegments.some((seg) => seg === '.' || seg === '..')) return false;

    const parsed = new URL(uri);
    return parsed.protocol === 'file:' && parsed.pathname.length > 1;
  } catch {
    return false;
  }
}

export async function cleanupStaleShareCache(keepFileName?: string): Promise<void> {
  if (
    typeof Filesystem.readdir !== 'function' ||
    typeof Filesystem.deleteFile !== 'function'
  ) {
    return;
  }
  try {
    const listing = await Filesystem.readdir({ path: 'share', directory: Directory.Cache });
    for (const entry of listing.files || []) {
      const name = typeof entry === 'string' ? entry : entry.name;
      if (!name || (keepFileName && name === keepFileName)) continue;
      await Filesystem.deleteFile({
        path: `share/${name}`,
        directory: Directory.Cache,
      }).catch(() => undefined);
    }
  } catch {
    // Share cache folder may not exist yet on first run
  }
}

/**
 * Shares an exported file using the native Capacitor Share sheet (`file://` + FileProvider),
 * staging into Cache only if no native `file://` URI is already available.
 */
export async function shareExportedFileNatively(params: {
  blob: Blob;
  fileName: string;
  mimeType?: string;
  existingUri?: string;
  dialogTitle?: string;
}): Promise<NativeShareResult> {
  const safeName = sanitizeNativeFileName(params.fileName);
  let shareUri = isValidNativeFileUri(params.existingUri) ? params.existingUri : '';

  if (!shareUri) {
    await cleanupStaleShareCache(safeName);
    const cachePath = `share/${safeName}`;
    const staged = await writeBlobToNativeFile(params.blob, cachePath, Directory.Cache);
    shareUri = isValidNativeFileUri(staged.uri) ? staged.uri : '';
    if (!shareUri) {
      const resolved = await Filesystem.getUri({ path: cachePath, directory: Directory.Cache });
      shareUri = isValidNativeFileUri(resolved.uri) ? resolved.uri : '';
    }
  }

  if (!shareUri) {
    throw new Error('No se pudo preparar la ruta del archivo para compartir en Android.');
  }

  try {
    await Share.share({
      title: params.fileName,
      files: [shareUri],
      dialogTitle: params.dialogTitle ?? 'Compartir archivo',
    });
    return { shared: true, uri: shareUri };
  } catch (err) {
    if (isShareCanceledError(err)) {
      return { shared: false, canceled: true, uri: shareUri };
    }
    const message = err instanceof Error ? err.message : 'Error al abrir la hoja de compartir.';
    throw new Error(`No se pudo compartir el archivo: ${message}`);
  }
}

export function triggerBrowserDownload(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
