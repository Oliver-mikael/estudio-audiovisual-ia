import 'fake-indexeddb/auto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockState = vi.hoisted(() => ({
  isNative: true,
  platform: 'android',
  files: new Map<string, string>(),
  publicStoragePermission: 'granted' as 'granted' | 'denied' | 'prompt',
  failDocumentsWrite: false,
  failDataWrite: false,
  shareError: null as Error | null,
  shareCalls: [] as Array<{ title?: string; files?: string[]; dialogTitle?: string }>,
  writeCalls: [] as Array<{ path: string; directory: string; length: number }>,
  appendCalls: [] as Array<{ path: string; directory: string; length: number }>,
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => mockState.isNative,
    getPlatform: () => mockState.platform,
  },
}));

vi.mock('@capacitor/filesystem', () => {
  const Directory = {
    Documents: 'DOCUMENTS',
    Data: 'DATA',
    Cache: 'CACHE',
    External: 'EXTERNAL',
    ExternalStorage: 'EXTERNAL_STORAGE',
    Library: 'LIBRARY',
    LibraryNoBackup: 'LIBRARY_NO_BACKUP',
    Temporary: 'TEMPORARY',
  };

  return {
    Directory,
    Filesystem: {
      checkPermissions: vi.fn(async () => ({
        publicStorage: mockState.publicStoragePermission,
      })),
      requestPermissions: vi.fn(async () => ({
        publicStorage: mockState.publicStoragePermission,
      })),
      writeFile: vi.fn(async (opts: { path: string; data: string; directory: string }) => {
        if (opts.directory === Directory.Documents && mockState.failDocumentsWrite) {
          throw new Error('Permission denied for Documents');
        }
        if (opts.directory === Directory.Data && mockState.failDataWrite) {
          throw new Error('Disk full in Data directory');
        }
        const key = `${opts.directory}:${opts.path}`;
        mockState.files.set(key, opts.data);
        mockState.writeCalls.push({
          path: opts.path,
          directory: opts.directory,
          length: opts.data.length,
        });
        return { uri: `file:///android_storage/${opts.directory}/${opts.path}` };
      }),
      appendFile: vi.fn(async (opts: { path: string; data: string; directory: string }) => {
        const key = `${opts.directory}:${opts.path}`;
        const prev = mockState.files.get(key) ?? '';
        mockState.files.set(key, prev + opts.data);
        mockState.appendCalls.push({
          path: opts.path,
          directory: opts.directory,
          length: opts.data.length,
        });
      }),
      getUri: vi.fn(async (opts: { path: string; directory: string }) => ({
        uri: `file:///android_storage/${opts.directory}/${opts.path}`,
      })),
      readdir: vi.fn(async (opts: { path: string; directory: string }) => {
        const prefix = `${opts.directory}:${opts.path}/`;
        const files = Array.from(mockState.files.keys())
          .filter((k) => k.startsWith(prefix))
          .map((k) => ({ name: k.slice(prefix.length) }));
        return { files };
      }),
      deleteFile: vi.fn(async (opts: { path: string; directory: string }) => {
        mockState.files.delete(`${opts.directory}:${opts.path}`);
      }),
    },
  };
});

vi.mock('@capacitor/share', () => ({
  Share: {
    share: vi.fn(async (opts: { title?: string; files?: string[]; dialogTitle?: string }) => {
      mockState.shareCalls.push(opts);
      if (mockState.shareError) {
        throw mockState.shareError;
      }
      return { activityType: 'com.android.intentresolver' };
    }),
  },
}));

import { Directory, Filesystem } from '@capacitor/filesystem';
import {
  NATIVE_WRITE_CHUNK_BYTES,
  isNativeAndroidPlatform,
  isNativeCapacitorPlatform,
  isValidNativeFileUri,
  saveExportedVideoNatively,
  shareExportedFileNatively,
  writeBlobToNativeFile,
} from '../services/native/capacitorStorage';
import { AudioRecorder } from '../services/audio/AudioRecorder';
import { downloadProjectEAI } from '../services/storage/projectBackup';
import { DEMO_PROJECT } from '../data/demoProject';

describe('Fase F: Integración nativa Capacitor Android', () => {
  beforeEach(() => {
    mockState.isNative = true;
    mockState.platform = 'android';
    mockState.files.clear();
    mockState.publicStoragePermission = 'granted';
    mockState.failDocumentsWrite = false;
    mockState.failDataWrite = false;
    mockState.shareError = null;
    mockState.shareCalls = [];
    mockState.writeCalls = [];
    mockState.appendCalls = [];
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('detecta plataforma nativa Capacitor Android vs navegador web', () => {
    expect(isNativeCapacitorPlatform()).toBe(true);
    expect(isNativeAndroidPlatform()).toBe(true);

    mockState.isNative = false;
    mockState.platform = 'web';
    expect(isNativeCapacitorPlatform()).toBe(false);
    expect(isNativeAndroidPlatform()).toBe(false);
  });

  it('escribe archivos grandes por bloques (writeFile + appendFile) conservando integridad byte a byte', async () => {
    // 909,888 bytes > 2 chunks of NATIVE_WRITE_CHUNK_BYTES (393,216) with non-multiple remainder
    const totalSize = NATIVE_WRITE_CHUNK_BYTES * 2 + 123_456;
    const raw = new Uint8Array(totalSize);
    for (let i = 0; i < totalSize; i++) {
      raw[i] = (i * 31 + 7) & 0xff;
    }
    const videoBlob = new Blob([raw], { type: 'video/mp4' });

    const written = await writeBlobToNativeFile(
      videoBlob,
      'EstudioAudiovisual/export-test.mp4',
      Directory.Documents
    );

    expect(written.uri).toBe(
      'file:///android_storage/DOCUMENTS/EstudioAudiovisual/export-test.mp4'
    );
    expect(mockState.writeCalls).toHaveLength(1);
    expect(mockState.appendCalls).toHaveLength(2);

    const storedBase64 = mockState.files.get('DOCUMENTS:EstudioAudiovisual/export-test.mp4');
    expect(storedBase64).toBeTruthy();

    // Base64 decoded result must match original bytes identically (no '=' padding inside stream)
    const reconstructed = Buffer.from(storedBase64!, 'base64');
    expect(reconstructed.length).toBe(totalSize);
    expect(Buffer.compare(reconstructed, Buffer.from(raw))).toBe(0);
  });

  it('guarda video en Documents y cae con seguridad a almacenamiento interno Data si Documents falla', async () => {
    const mp4Blob = new Blob([new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112])], {
      type: 'video/mp4',
    });

    const primarySave = await saveExportedVideoNatively(mp4Blob, '../video final?.mp4');
    expect(primarySave.saved).toBe(true);
    expect(primarySave.directory).toBe(Directory.Documents);
    expect(primarySave.usedFallbackDirectory).toBe(false);
    expect(primarySave.locationLabel).toBe('Documentos/EstudioAudiovisual/video final_.mp4');

    // Simulate legacy Android <13 denying public Documents write
    mockState.failDocumentsWrite = true;
    const fallbackSave = await saveExportedVideoNatively(mp4Blob, 'video-respaldo.mp4');
    expect(fallbackSave.saved).toBe(true);
    expect(fallbackSave.directory).toBe(Directory.Data);
    expect(fallbackSave.usedFallbackDirectory).toBe(true);
    expect(fallbackSave.uri).toContain('DATA/EstudioAudiovisual/video-respaldo.mp4');

    // Simulate total storage failure -> descriptive Spanish error
    mockState.failDataWrite = true;
    await expect(saveExportedVideoNatively(mp4Blob, 'fallo.mp4')).rejects.toThrow(
      /No se pudo guardar el archivo en el dispositivo/i
    );
  });

  it('comparte archivo mediante Share nativo reutilizando URI existente o cache, y maneja cancelación sin error', async () => {
    const blob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'video/mp4' });

    // Reuses existing native file:// URI without duplicating into Cache
    const sharedDirect = await shareExportedFileNatively({
      blob,
      fileName: 'documental.mp4',
      existingUri: 'file:///android_storage/DOCUMENTS/EstudioAudiovisual/documental.mp4',
      dialogTitle: 'Compartir video',
    });
    expect(sharedDirect.shared).toBe(true);
    expect(mockState.writeCalls).toHaveLength(0);
    expect(mockState.shareCalls[0].files).toEqual([
      'file:///android_storage/DOCUMENTS/EstudioAudiovisual/documental.mp4',
    ]);

    // Stages into Cache only when no file:// URI exists
    const sharedCached = await shareExportedFileNatively({
      blob,
      fileName: 'sin-guardar.webm',
    });
    expect(sharedCached.shared).toBe(true);
    expect(Filesystem.writeFile).toHaveBeenCalledWith(
      expect.objectContaining({
        path: 'share/sin-guardar.webm',
        directory: Directory.Cache,
      })
    );

    // User cancels Android Share sheet -> returns canceled: true without throwing
    mockState.shareError = new Error('Share canceled');
    const canceled = await shareExportedFileNatively({
      blob,
      fileName: 'sin-guardar.webm',
      existingUri: sharedCached.uri,
    });
    expect(canceled).toEqual({
      shared: false,
      canceled: true,
      uri: sharedCached.uri,
    });
  });

  it('AudioRecorder no pide micrófono al instanciarse y maneja denegación, revocación y cancelación', async () => {
    const getUserMediaMock = vi.fn();
    const queryMock = vi.fn();

    vi.stubGlobal('navigator', {
      mediaDevices: { getUserMedia: getUserMediaMock },
      permissions: { query: queryMock },
    });

    const recorder = new AudioRecorder();
    expect(getUserMediaMock).not.toHaveBeenCalled();

    // Case 1: Permission revoked permanently in Android Settings
    queryMock.mockResolvedValueOnce({ state: 'denied' });
    await expect(recorder.startRecording()).rejects.toThrow(/revocado o bloqueado/i);
    expect(getUserMediaMock).not.toHaveBeenCalled();

    // Case 2: Prompt shown on user action, user denies
    queryMock.mockResolvedValue({ state: 'prompt' });
    const deniedErr = new Error('Permission dismissed');
    deniedErr.name = 'NotAllowedError';
    getUserMediaMock.mockRejectedValueOnce(deniedErr);
    await expect(recorder.startRecording()).rejects.toThrow(/denegado o cancelado/i);
    expect(getUserMediaMock).toHaveBeenCalledTimes(1);

    // Case 3: Request aborted by WebView/activity pause
    const abortErr = new Error('Aborted');
    abortErr.name = 'AbortError';
    getUserMediaMock.mockRejectedValueOnce(abortErr);
    await expect(recorder.startRecording()).rejects.toThrow(/cancelada/i);
  });

  it('conserva configuración nativa válida en android/ (permisos, FileProvider y exclusión de APK obsoleto)', () => {
    const rootDir = path.resolve(__dirname, '../..');
    const manifestPath = path.join(rootDir, 'android/app/src/main/AndroidManifest.xml');
    const filePathsXml = path.join(rootDir, 'android/app/src/main/res/xml/file_paths.xml');
    const appBuildGradle = path.join(rootDir, 'android/app/build.gradle');
    const capConfig = JSON.parse(
      fs.readFileSync(path.join(rootDir, 'capacitor.config.json'), 'utf8')
    ) as { appId: string; webDir: string };

    expect(capConfig.appId).toBe('com.estudioaudiovisual.app');
    expect(capConfig.webDir).toBe('dist');

    const manifest = fs.readFileSync(manifestPath, 'utf8');
    expect(manifest).toContain('android:allowBackup="false"');
    expect(manifest).toContain('android.permission.INTERNET');
    expect(manifest).toContain('android.permission.RECORD_AUDIO');
    expect(manifest).toContain('android.permission.MODIFY_AUDIO_SETTINGS');
    expect(manifest).toContain('androidx.core.content.FileProvider');

    const filePaths = fs.readFileSync(filePathsXml, 'utf8');
    expect(filePaths).toContain('path="EstudioAudiovisual/"');
    expect(filePaths).toContain('path="share/"');
    expect(filePaths).toContain('path="Documents/EstudioAudiovisual/"');
    expect(filePaths).not.toContain('path="."');

    const gradle = fs.readFileSync(appBuildGradle, 'utf8');
    expect(gradle).toContain('!*app-debug.apk');

    const ciWorkflowPath = path.join(rootDir, '.github/workflows/android-debug-apk.yml');
    expect(fs.existsSync(ciWorkflowPath)).toBe(true);
    const ciWorkflow = fs.readFileSync(ciWorkflowPath, 'utf8');
    expect(ciWorkflow).toContain("java-version: '21'");
    expect(ciWorkflow).toContain('platforms;android-36');
    expect(ciWorkflow).toContain('apt-get install -y ffmpeg');
    expect(ciWorkflow).toContain('ffmpeg -version');
    expect(ciWorkflow).toContain('ffprobe -version');
    expect(ciWorkflow).toContain('npx cap sync android');
    expect(ciWorkflow).toContain('./gradlew assembleDebug');
    expect(ciWorkflow).toContain('android/app/build/outputs/apk/debug/app-debug.apk');
  });

  it('bloquea path traversal, limpia archivos parciales y depura caché antigua de compartición', async () => {
    const tinyBlob = new Blob([new Uint8Array([1, 2, 3, 4, 5, 6])], { type: 'video/mp4' });

    await expect(
      writeBlobToNativeFile(tinyBlob, '../escape.mp4', Directory.Documents)
    ).rejects.toThrow(/Ruta relativa nativa inválida/i);

    expect(isValidNativeFileUri('file:///android_storage/DOCUMENTS/EstudioAudiovisual/ok.mp4')).toBe(
      true
    );
    expect(isValidNativeFileUri('file:///android_storage/../../etc/passwd')).toBe(false);
    expect(isValidNativeFileUri('content://other/file')).toBe(false);

    // Partial write cleanup when appendFile fails mid-stream
    const twoChunkBlob = new Blob([new Uint8Array([1, 2, 3, 4, 5, 6])], { type: 'video/mp4' });
    vi.mocked(Filesystem.appendFile).mockRejectedValueOnce(new Error('Disk I/O failure'));
    await expect(
      writeBlobToNativeFile(twoChunkBlob, 'EstudioAudiovisual/broken.mp4', Directory.Data, {
        chunkSize: 3,
      })
    ).rejects.toThrow('Disk I/O failure');
    expect(Filesystem.deleteFile).toHaveBeenCalledWith({
      path: 'EstudioAudiovisual/broken.mp4',
      directory: Directory.Data,
    });

    // Stale share cache cleanup before staging a new share file
    mockState.files.set('CACHE:share/old-export.mp4', 'AAAA');
    await shareExportedFileNatively({
      blob: tinyBlob,
      fileName: 'fresh-export.mp4',
    });
    expect(mockState.files.has('CACHE:share/old-export.mp4')).toBe(false);
    expect(mockState.files.has('CACHE:share/fresh-export.mp4')).toBe(true);
  });

  it('downloadProjectEAI usa almacenamiento nativo en Android y fallback <a download> en web', async () => {
    // Native Capacitor mode
    mockState.isNative = true;
    mockState.platform = 'android';
    const nativeRes = await downloadProjectEAI(DEMO_PROJECT);
    expect(nativeRes).toBeTruthy();
    expect(nativeRes && 'saved' in nativeRes && nativeRes.saved).toBe(true);
    expect(mockState.writeCalls.length).toBeGreaterThanOrEqual(1);

    // Web browser fallback mode
    mockState.isNative = false;
    mockState.platform = 'web';
    mockState.writeCalls = [];

    const clickedAnchors: Array<{ href: string; download: string }> = [];
    const anchorMock = {
      href: '',
      download: '',
      click: vi.fn(() => {
        clickedAnchors.push({ href: anchorMock.href, download: anchorMock.download });
      }),
    };
    vi.stubGlobal('document', {
      createElement: vi.fn(() => anchorMock),
      body: {
        appendChild: vi.fn(),
        removeChild: vi.fn(),
      },
    });
    vi.stubGlobal('URL', {
      createObjectURL: vi.fn(() => 'blob:mock-eai-url'),
      revokeObjectURL: vi.fn(),
    });

    const webRes = await downloadProjectEAI(DEMO_PROJECT);
    expect(webRes).toBeUndefined();
    expect(mockState.writeCalls).toHaveLength(0);
    expect(clickedAnchors).toHaveLength(1);
    expect(clickedAnchors[0].href).toBe('blob:mock-eai-url');
    expect(clickedAnchors[0].download).toMatch(/-backup\.eai$/);
  });
});
