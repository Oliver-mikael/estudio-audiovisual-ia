// Suite completa de verificación — Fase D: Integración segura EDL → Project.
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { createEmptyProject } from '../data/newProject';
import { DecodedAudioLike, prepareProjectAudioStems } from '../engine/audioTrack';
import { buildAutoDirectorProposal } from '../engine/edl/autoDirector';
import { evaluateEdlFrameAt } from '../engine/edl/edlPreview';
import {
  analyzeEdlToProjectCompatibility,
  edlToProject,
  verifyApprovedEdlProposal,
} from '../engine/edl/edlToProject';
import { edlToAudioProjectBridge, projectToEdl } from '../engine/edl/projectAdapter';
import {
  computeDeterministicHash,
  createTimebase,
  framesToMs,
  framesToSeconds,
  resolveSequenceTimebase,
} from '../engine/edl/timebase';
import { resolveSceneMediaUrls } from '../engine/mediaResolver';
import { buildTimeline, subtitleCues, transitionSecondsFor } from '../engine/renderEngine';
import {
  applyApprovedEdlToProject,
  applyApprovedEdlWithPersistence,
  approveEdlProposal,
  createGuidedProject,
  generateGuidedAutoDirectorProposal,
  rollbackAppliedEdlWithPersistence,
  savePendingEdlProposal,
} from '../services/guided/guidedProduction';
import {
  deleteHistoryFromStorage,
  deleteMediaAssetBlob,
  deleteProjectFromStorage,
  deleteProjectVersions,
  getAllProjectsFromStorage,
  getHistoryFromStorage,
  getProjectFromStorage,
  getProjectVersions,
  saveMediaAssetBlob,
} from '../services/storage/db';
import { TimelineEngine, UndoRedoManager } from '../services/timeline/timelineEngine';
import type { MediaAsset, Project } from '../types';
import type { EDLDocument } from '../types/edl';

function makeSyntheticTone(freqHz: number, length = 48000): DecodedAudioLike {
  const ch0 = new Float32Array(length);
  const ch1 = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const sample = 0.25 * Math.sin((2 * Math.PI * freqHz * i) / 48000);
    ch0[i] = sample;
    ch1[i] = sample * 0.9;
  }
  return {
    numberOfChannels: 2,
    length,
    sampleRate: 48000,
    getChannelData: (c) => (c === 0 ? ch0 : ch1),
  };
}

function makeRichTestProject(): {
  project: Project;
  videoFile: File;
  imageBlob: Blob;
  brollFile: File;
  narrationFile: File;
  musicBlob: Blob;
  sfxBlob: Blob;
} {
  const base = createEmptyProject('Proyecto Maestro Fase D');
  base.id = 'proj-phase-d-master';

  const videoFile = new File([new Uint8Array([1, 2, 3, 4])], 'apertura_campo.mp4', {
    type: 'video/mp4',
  });
  const imageBlob = new Blob([new Uint8Array([5, 6, 7, 8])], { type: 'image/png' });
  const brollFile = new File([new Uint8Array([9, 10, 11, 12])], 'detalle_hojas.png', {
    type: 'image/png',
  });
  const narrationFile = new File([new Uint8Array([13, 14, 15, 16])], 'locucion_maestra.wav', {
    type: 'audio/wav',
  });
  const musicBlob = new Blob([new Uint8Array([17, 18, 19, 20])], { type: 'audio/mp3' });
  const sfxBlob = new Blob([new Uint8Array([21, 22, 23, 24])], { type: 'audio/wav' });

  const mediaAssets: MediaAsset[] = [
    {
      id: 'asset-v1',
      name: 'apertura_campo.mp4',
      type: 'video',
      url: 'blob:http://localhost:3000/ephemeral-video-1',
      fileBlob: videoFile,
      mimeType: 'video/mp4',
      sizeBytes: 4,
      width: 1280,
      height: 720,
      durationSeconds: 12,
      license: 'Owned',
      provenance: 'Camera',
      createdAt: 1700000000000,
    },
    {
      id: 'asset-img2',
      name: 'grafica_datos.png',
      type: 'image',
      url: 'blob:http://localhost:3000/ephemeral-img-2',
      fileBlob: imageBlob,
      mimeType: 'image/png',
      sizeBytes: 4,
      width: 1280,
      height: 720,
      license: 'Owned',
      provenance: 'Design',
      createdAt: 1700000000001,
    },
    {
      id: 'asset-broll',
      name: 'detalle_hojas.png',
      type: 'image',
      url: 'blob:http://localhost:3000/ephemeral-broll',
      fileBlob: brollFile,
      mimeType: 'image/png',
      sizeBytes: 4,
      width: 1280,
      height: 720,
      license: 'Owned',
      provenance: 'Camera',
      createdAt: 1700000000002,
    },
    {
      id: 'asset-narr',
      name: 'locucion_maestra.wav',
      type: 'audio',
      url: 'blob:http://localhost:3000/ephemeral-narr',
      fileBlob: narrationFile,
      mimeType: 'audio/wav',
      sizeBytes: 4,
      durationSeconds: 8,
      license: 'Owned',
      provenance: 'Studio',
      createdAt: 1700000000003,
    },
    {
      id: 'asset-music',
      name: 'fondo_documental.mp3',
      type: 'audio',
      url: 'blob:http://localhost:3000/ephemeral-music',
      fileBlob: musicBlob,
      mimeType: 'audio/mp3',
      sizeBytes: 4,
      durationSeconds: 15,
      license: 'CC-BY',
      provenance: 'Library',
      createdAt: 1700000000004,
    },
    {
      id: 'asset-sfx',
      name: 'transicion_suave.wav',
      type: 'audio',
      url: 'blob:http://localhost:3000/ephemeral-sfx',
      fileBlob: sfxBlob,
      mimeType: 'audio/wav',
      sizeBytes: 4,
      durationSeconds: 1,
      license: 'Owned',
      provenance: 'Foley',
      createdAt: 1700000000005,
    },
  ];

  const fpsRational = { num: 30000, den: 1001 };
  const tb = createTimebase(fpsRational);
  // Duraciones exactas en frames para 29.97fps (30000/1001): 60f (2.002s) y 90f (3.003s)
  const scene1Dur = framesToSeconds(60, tb);
  const scene2Dur = framesToSeconds(90, tb);

  const project: Project = {
    ...base,
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
    mediaAssets,
    musicAssetId: 'asset-music',
    script: {
      ...base.script,
      scenes: [
        {
          id: 'sc-1',
          title: 'Apertura en campo',
          narrationText: 'El bosque respira al amanecer.',
          visualIntent: 'Plano amplio de naturaleza',
          cameraMotion: 'Zoom In',
          transition: 'Cut',
          durationSeconds: scene1Dur,
          videoAssetId: 'asset-v1',
          videoUrl: 'blob:http://localhost:3000/ephemeral-video-1',
          narrationAssetId: 'asset-narr',
          videoVolume: 1,
          muteOriginalAudio: false,
          colorGrade: { brightness: 1.05, contrast: 1.1, saturation: 1.0 },
          subtitles: [
            {
              text: 'El bosque respira',
              startSeconds: framesToSeconds(6, tb),
              durationSeconds: framesToSeconds(36, tb),
              animation: 'Fade',
            },
          ],
        },
        {
          id: 'sc-2',
          title: 'Análisis visual',
          narrationText: 'Datos clave del ecosistema.',
          visualIntent: 'Gráfico con cifras reales',
          cameraMotion: 'Pan Right',
          transition: 'Fade',
          transitionDurationSeconds: framesToSeconds(15, tb),
          durationSeconds: scene2Dur,
          imageAssetId: 'asset-img2',
          imageUrl: 'blob:http://localhost:3000/ephemeral-img-2',
          sfxAssetId: 'asset-sfx',
          colorGrade: { brightness: 1.0, contrast: 1.0, saturation: 0.95 },
          subtitles: [
            {
              text: 'Datos del ecosistema',
              startSeconds: framesToSeconds(10, tb),
              durationSeconds: framesToSeconds(45, tb),
              animation: 'SlideUp',
            },
          ],
        },
      ],
    },
    settings: {
      ...base.settings,
      fps: 29.97,
      fpsRational,
      musicVolume: 0.55,
      subtitleFontFamily: 'Inter',
      subtitleColor: '#F8FAFC',
      audioMixer: {
        masterVolume: 0.92,
        duckingEnabled: true,
        duckLevel: 0.28,
        muteOriginalVideoAudio: false,
        trackVolumes: {
          'track-a1': 1.1,
          'track-a2': 0.55,
          'track-a3': 0.75,
          'track-video': 0.8,
        },
        trackMutes: {
          'track-a1': false,
          'track-a2': false,
          'track-a3': false,
          'track-video': false,
        },
        trackSolos: {
          'track-a1': false,
          'track-a2': false,
          'track-a3': false,
          'track-video': false,
        },
      },
    },
    timeline: {
      activeTrackId: 'track-v1',
      tracks: [
        {
          id: 'track-v1',
          name: 'Video 1 (Base)',
          type: 'video',
          order: 0,
          isMuted: false,
          isLocked: false,
          isVisible: true,
          clips: [
            {
              id: 'clip-v1-sc-1',
              name: 'Apertura en campo',
              trackId: 'track-v1',
              sceneId: 'sc-1',
              assetId: 'asset-v1',
              type: 'video',
              startMs: 0,
              durationMs: framesToMs(60, tb),
              offsetMs: framesToMs(12, tb),
              volume: 0.7,
              speed: 1.25,
              opacity: 0.95,
              fadeInSeconds: framesToSeconds(6, tb),
              fadeOutSeconds: 0,
              jCutMs: framesToMs(3, tb),
              lCutMs: framesToMs(6, tb),
              transform: { x: 12, y: -8, scale: 1.15, rotation: 2.5 },
              colorAdjustments: {
                brightness: 0.05,
                contrast: 1.1,
                saturation: 1.0,
                temperature: 8,
                vignette: 0.15,
              },
              filterPreset: 'cinematic',
              animations: [
                {
                  property: 'scale',
                  keyframes: [
                    { id: 'kf1', timeOffsetMs: 0, value: 1.05, easing: 'linear' },
                    { id: 'kf2', timeOffsetMs: 1000, value: 1.2, easing: 'ease-out' },
                  ],
                },
              ],
            },
            {
              id: 'clip-v1-sc-2',
              name: 'Análisis visual',
              trackId: 'track-v1',
              sceneId: 'sc-2',
              assetId: 'asset-img2',
              type: 'image',
              startMs: framesToMs(60, tb),
              durationMs: framesToMs(90, tb),
              offsetMs: 0,
              volume: 1.0,
              speed: 1.0,
              opacity: 1.0,
              transform: { x: 0, y: 0, scale: 1.0, rotation: 0 },
              transition: {
                id: 'tr-1-2',
                type: 'crossfade',
                durationMs: framesToMs(15, tb),
                easing: 'ease-in-out',
                fromClipId: 'clip-v1-sc-1',
                toClipId: 'clip-v1-sc-2',
              },
            },
          ],
          transitions: [
            {
              id: 'tr-1-2',
              type: 'crossfade',
              durationMs: framesToMs(15, tb),
              easing: 'ease-in-out',
              fromClipId: 'clip-v1-sc-1',
              toClipId: 'clip-v1-sc-2',
            },
          ],
        },
        {
          id: 'track-v2',
          name: 'Video 2 (Capas / Overlays)',
          type: 'video',
          order: 1,
          isMuted: false,
          isLocked: false,
          isVisible: true,
          clips: [
            {
              id: 'clip-v2-broll',
              name: 'Detalle Hojas (B-roll)',
              trackId: 'track-v2',
              sceneId: 'sc-2',
              assetId: 'asset-broll',
              type: 'image',
              startMs: framesToMs(75, tb),
              durationMs: framesToMs(45, tb),
              offsetMs: 0,
              opacity: 0.85,
              speed: 1.0,
              transform: { x: 40, y: -20, scale: 0.55, rotation: -3 },
            },
          ],
        },
        {
          id: 'track-a1',
          name: 'Audio 1 (Locución)',
          type: 'audio',
          order: 2,
          isMuted: false,
          isLocked: false,
          isVisible: true,
          clips: [
            {
              id: 'clip-a1-sc1',
              name: 'Locución Escena 1',
              trackId: 'track-a1',
              sceneId: 'sc-1',
              assetId: 'asset-narr',
              type: 'audio',
              startMs: 0,
              durationMs: framesToMs(60, tb),
              offsetMs: framesToMs(3, tb),
              volume: 1.15,
              speed: 1.0,
              fadeInSeconds: framesToSeconds(6, tb),
              fadeOutSeconds: framesToSeconds(6, tb),
              jCutMs: 0,
              lCutMs: framesToMs(6, tb),
            },
          ],
        },
        {
          id: 'track-a2',
          name: 'Audio 2 (Música)',
          type: 'audio',
          order: 3,
          isMuted: false,
          isLocked: false,
          isVisible: true,
          clips: [],
        },
        {
          id: 'track-a3',
          name: 'Audio 3 (Efectos)',
          type: 'audio',
          order: 4,
          isMuted: false,
          isLocked: false,
          isVisible: true,
          clips: [
            {
              id: 'clip-a3-sfx',
              name: 'SFX Transición',
              trackId: 'track-a3',
              sceneId: 'sc-2',
              assetId: 'asset-sfx',
              type: 'audio',
              startMs: framesToMs(60, tb),
              durationMs: framesToMs(30, tb),
              offsetMs: 0,
              volume: 0.85,
              speed: 1.0,
              fadeInSeconds: 0,
              fadeOutSeconds: framesToSeconds(3, tb),
            },
          ],
        },
      ],
    },
  };

  return {
    project,
    videoFile,
    imageBlob,
    brollFile,
    narrationFile,
    musicBlob,
    sfxBlob,
  };
}

describe('FASE D — Integración segura EDL → Project', () => {
  beforeEach(async () => {
    const projects = await getAllProjectsFromStorage();
    for (const p of projects) {
      await deleteHistoryFromStorage(p.id);
      await deleteProjectVersions(p.id);
      await deleteProjectFromStorage(p.id);
      for (const a of p.mediaAssets ?? []) {
        await deleteMediaAssetBlob(a.id);
      }
    }
  });

  it('1. aplica una propuesta EDL aprobada generando un Project editable válido', () => {
    const { project } = makeRichTestProject();
    const initialEdl = projectToEdl(project);
    const proposal = buildAutoDirectorProposal({
      initialEdl,
      scenes: project.script.scenes,
      mediaAssets: project.mediaAssets,
      profile: 'narrative',
    });

    const approved = approveEdlProposal(project, proposal.proposedEdl, {
      profile: 'narrative',
      nowMs: 1700000100000,
    });
    expect(approved.valid).toBe(true);

    const result = edlToProject(proposal.proposedEdl, approved.project, {
      nowMs: 1700000105000,
    });
    expect(result.success).toBe(true);
    expect(result.errors).toHaveLength(0);
    expect(result.project.script.scenes).toHaveLength(2);
    expect(result.project.guidedProduction?.lastAppliedEdl?.edlId).toBe(
      proposal.proposedEdl.edlId
    );
    expect(result.project.guidedProduction?.lastAppliedEdl?.deterministicHash).toBe(
      proposal.proposedEdl.deterministicHash
    );
  });

  it('2. rechaza aplicar una propuesta NO aprobada sin alterar el Project original', () => {
    const { project } = makeRichTestProject();
    const initialEdl = projectToEdl(project);
    const beforeTitle = project.title;

    const result = edlToProject(initialEdl, project);
    expect(result.success).toBe(false);
    expect(result.issues.some((i) => i.code === 'UNAPPROVED_PROPOSAL')).toBe(true);
    expect(result.project).toBe(project);
    expect(result.project.title).toBe(beforeTitle);
  });

  it('3. rechaza propuestas con deterministicHash erróneo, caducado o EDL alterado post-aprobación', () => {
    const { project } = makeRichTestProject();
    const edl = projectToEdl(project);
    const approved = approveEdlProposal(project, edl, { nowMs: 1700000200000 });
    expect(approved.valid).toBe(true);

    // Caso A: EDL mutado con el mismo hash viejo (hash corrupto / manipulado)
    const tamperedSameHash: EDLDocument = {
      ...edl,
      metadata: { ...edl.metadata, title: 'Título Manipulado' },
    };
    const tamperResult = edlToProject(tamperedSameHash, approved.project);
    expect(tamperResult.success).toBe(false);
    expect(
      tamperResult.issues.some(
        (i) => i.code === 'APPROVAL_CONTENT_MISMATCH' || i.code === 'HASH_VERIFICATION_FAILED'
      )
    ).toBe(true);

    // Caso B: Propuesta regenerada (caducada respecto a approvedProposal)
    const proposal2 = buildAutoDirectorProposal({
      initialEdl: edl,
      scenes: project.script.scenes,
      mediaAssets: project.mediaAssets,
      profile: 'dynamic',
    });
    const staleResult = edlToProject(proposal2.proposedEdl, approved.project);
    expect(staleResult.success).toBe(false);
    expect(
      staleResult.issues.some(
        (i) => i.code === 'APPROVAL_ID_MISMATCH' || i.code === 'APPROVAL_HASH_MISMATCH'
      )
    ).toBe(true);

    // Caso C: verifyApprovedEdlProposal detecta hash manipulado incluso con edlId igual
    const fakeHashEdl: EDLDocument = { ...edl, deterministicHash: '0000deadbeef0000' };
    const approvalIssues = verifyApprovedEdlProposal(approved.project, fakeHashEdl);
    expect(approvalIssues.some((i) => i.code === 'APPROVAL_HASH_MISMATCH')).toBe(true);
  });

  it('4. rechaza aplicar un EDL inválido según validateEdlDocument()', () => {
    const { project } = makeRichTestProject();
    const edl = projectToEdl(project);
    const approved = approveEdlProposal(project, edl, { nowMs: 1700000300000 });

    const invalidEdl: EDLDocument = {
      ...edl,
      sequence: {
        ...edl.sequence,
        videoTracks: edl.sequence.videoTracks.map((t) =>
          t.id === 'track-v1'
            ? {
                ...t,
                clips: t.clips.map((c, idx) =>
                  idx === 0 ? { ...c, durationFrames: 0 } : c
                ),
              }
            : t
        ),
      },
    };
    const result = edlToProject(invalidEdl, approved.project, {
      requireApproved: false,
      verifyHash: false,
    });
    expect(result.success).toBe(false);
    expect(result.issues.some((i) => i.code === 'INVALID_EDL')).toBe(true);
  });

  it('5. mantiene roundtrip reversible Project → EDL → Project → EDL y equivalencia con Preview EDL', () => {
    const { project } = makeRichTestProject();
    const edl1 = projectToEdl(project);
    const approved = approveEdlProposal(project, edl1, { nowMs: 1700000350000 });

    const converted = edlToProject(edl1, approved.project);
    expect(converted.success).toBe(true);

    const edl2 = projectToEdl(converted.project);

    expect(edl2.sequence.fps).toBe(edl1.sequence.fps);
    expect(edl2.sequence.fpsRational).toEqual(edl1.sequence.fpsRational);
    expect(edl2.sequence.timebase).toEqual(edl1.sequence.timebase);
    expect(edl2.sequence.durationFrames).toBe(edl1.sequence.durationFrames);
    expect(edl2.sequence.videoTracks.map((t) => t.clips.length)).toEqual(
      edl1.sequence.videoTracks.map((t) => t.clips.length)
    );
    expect(edl2.sequence.subtitles.map((s) => ({
      text: s.text,
      startFrame: s.startFrame,
      durationFrames: s.durationFrames,
      animation: s.animation,
    }))).toEqual(
      edl1.sequence.subtitles.map((s) => ({
        text: s.text,
        startFrame: s.startFrame,
        durationFrames: s.durationFrames,
        animation: s.animation,
      }))
    );

    // Comparación semántica del primer plano respecto a evaluateEdlFrameAt
    const frameAt0 = evaluateEdlFrameAt(edl1, 0);
    const convertedTimeline = buildTimeline(converted.project);
    expect(frameAt0.baseLayer?.clip.sceneId).toBe(convertedTimeline[0].scene.id);
    expect(transitionSecondsFor(convertedTimeline[1].scene)).toBeCloseTo(
      framesToSeconds(15, resolveSequenceTimebase(edl1.sequence)),
      4
    );
  });

  it('6. conserva File y Blob reales intactos y elimina URLs blob: efímeras persistentes', () => {
    const { project } = makeRichTestProject();
    const edl = projectToEdl(project);
    const approved = approveEdlProposal(project, edl);

    const converted = edlToProject(edl, approved.project);
    expect(converted.success).toBe(true);

    // No deben persistir URLs blob: en mediaAssets ni en scenes
    for (const asset of converted.project.mediaAssets) {
      expect(asset.url.startsWith('blob:')).toBe(false);
    }
    for (const scene of converted.project.script.scenes) {
      expect(scene.imageUrl?.startsWith('blob:') ?? false).toBe(false);
      expect(scene.videoUrl?.startsWith('blob:') ?? false).toBe(false);
      expect(scene.secondaryImageUrl?.startsWith('blob:') ?? false).toBe(false);
      expect(scene.audioUrl?.startsWith('blob:') ?? false).toBe(false);
    }

    // File (con .name) y Blob siguen siendo instancias reales e intactas
    const convertedVideo = converted.project.mediaAssets.find((a) => a.id === 'asset-v1');
    const convertedImage = converted.project.mediaAssets.find((a) => a.id === 'asset-img2');
    expect(convertedVideo?.fileBlob).toBeInstanceOf(File);
    expect((convertedVideo?.fileBlob as File).name).toBe('apertura_campo.mp4');
    expect(convertedImage?.fileBlob).toBeInstanceOf(Blob);
  });

  it.each([
    { fps: 23.976, rational: { num: 24000, den: 1001 } },
    { fps: 29.97, rational: { num: 30000, den: 1001 } },
    { fps: 59.94, rational: { num: 60000, den: 1001 } },
  ])('7. preserva precisión racional exacta para $fps fps ($rational.num/$rational.den)', ({ fps, rational }) => {
    const base = makeRichTestProject().project;
    const tb = createTimebase(rational);
    const proj: Project = {
      ...base,
      settings: {
        ...base.settings,
        fps,
        fpsRational: rational,
      },
      script: {
        ...base.script,
        scenes: [
          {
            ...base.script.scenes[0],
            durationSeconds: framesToSeconds(48, tb),
            subtitles: [{ text: 'NTSC exacto', startSeconds: 0, durationSeconds: framesToSeconds(24, tb) }],
          },
        ],
      },
      timeline: undefined,
    };

    const edl = projectToEdl(proj);
    const approved = approveEdlProposal(proj, edl);
    const converted = edlToProject(edl, approved.project);

    expect(converted.success).toBe(true);
    expect(converted.project.settings.fps).toBe(fps);
    expect(converted.project.settings.fpsRational).toEqual(rational);

    const reEdl = projectToEdl(converted.project);
    expect(reEdl.sequence.fpsRational).toEqual(rational);
    expect(reEdl.sequence.timebase).toEqual(tb);
    expect(reEdl.sequence.durationFrames).toBe(48);
  });

  it('8. preserva clips y recortes sub-segundo (< 1s) sin redondearlos a segundos enteros', () => {
    const base = makeRichTestProject().project;
    const subSecondProj: Project = {
      ...base,
      settings: {
        ...base.settings,
        fps: 24,
        fpsRational: { num: 24, den: 1 },
      },
      script: {
        ...base.script,
        scenes: [
          {
            ...base.script.scenes[0],
            durationSeconds: 0.5, // 12 frames a 24fps
            subtitles: [{ text: 'Medio segundo', startSeconds: 0, durationSeconds: 0.25 }],
          },
          {
            ...base.script.scenes[1],
            durationSeconds: 0.75, // 18 frames a 24fps
            transition: 'Cut',
            subtitles: [],
          },
        ],
      },
      timeline: {
        activeTrackId: 'track-v1',
        tracks: [
          {
            id: 'track-v1',
            name: 'Video 1',
            type: 'video',
            order: 0,
            isMuted: false,
            isLocked: false,
            isVisible: true,
            clips: [
              {
                id: 'subsec-1',
                name: 'Ráfaga 0.5s',
                trackId: 'track-v1',
                sceneId: 'sc-1',
                assetId: 'asset-v1',
                type: 'video',
                startMs: 0,
                durationMs: 500,
                offsetMs: 250, // 6 frames trim-in sub-segundo
              },
              {
                id: 'subsec-2',
                name: 'Ráfaga 0.75s',
                trackId: 'track-v1',
                sceneId: 'sc-2',
                assetId: 'asset-img2',
                type: 'image',
                startMs: 500,
                durationMs: 750,
                offsetMs: 0,
              },
            ],
          },
        ],
      },
    };

    const edl = projectToEdl(subSecondProj);
    expect(edl.sequence.durationFrames).toBe(30);
    expect(edl.sequence.videoTracks[0].clips[0].durationFrames).toBe(12);
    expect(edl.sequence.videoTracks[0].clips[0].sourceInFrame).toBe(6);

    const approved = approveEdlProposal(subSecondProj, edl);
    const converted = edlToProject(edl, approved.project);

    expect(converted.success).toBe(true);
    expect(converted.project.script.scenes[0].durationSeconds).toBeCloseTo(0.5, 5);
    expect(converted.project.script.scenes[1].durationSeconds).toBeCloseTo(0.75, 5);
    const v1 = converted.project.timeline?.tracks.find((t) => t.id === 'track-v1');
    expect(v1?.clips[0].durationMs).toBe(500);
    expect(v1?.clips[0].offsetMs).toBe(250);
    expect(subtitleCues(converted.project.script.scenes[0])[0].end).toBeCloseTo(0.25, 5);
  });

  it('9. preserva pistas V1 y V2 (B-roll / overlays)', () => {
    const { project } = makeRichTestProject();
    const edl = projectToEdl(project);
    const approved = approveEdlProposal(project, edl);

    const converted = edlToProject(edl, approved.project);
    expect(converted.success).toBe(true);

    const v1 = converted.project.timeline?.tracks.find((t) => t.id === 'track-v1');
    const v2 = converted.project.timeline?.tracks.find((t) => t.id === 'track-v2');
    expect(v1?.clips).toHaveLength(2);
    expect(v2?.clips).toHaveLength(1);
    expect(v2?.clips[0].assetId).toBe('asset-broll');
    expect(v2?.clips[0].sceneId).toBe('sc-2');
  });

  it('10. preserva subtítulos (Scene.subtitles + track-t1) y transiciones (V1)', () => {
    const { project } = makeRichTestProject();
    const edl = projectToEdl(project);
    const approved = approveEdlProposal(project, edl);

    const converted = edlToProject(edl, approved.project);
    expect(converted.success).toBe(true);

    expect(converted.project.script.scenes[0].subtitles).toHaveLength(1);
    expect(converted.project.script.scenes[1].subtitles).toHaveLength(1);
    expect(converted.project.settings.subtitleFontFamily).toBe('Inter');
    expect(converted.project.settings.subtitleColor).toBe('#F8FAFC');

    const t1 = converted.project.timeline?.tracks.find((t) => t.id === 'track-t1');
    expect(t1?.clips).toHaveLength(2);

    const v1 = converted.project.timeline?.tracks.find((t) => t.id === 'track-v1');
    expect(v1?.transitions).toHaveLength(1);
    expect(v1?.transitions?.[0].type).toBe('crossfade');
    expect(v1?.clips[1].transition?.type).toBe('crossfade');
    expect(converted.project.script.scenes[1].transition).toBe('Fade');
  });

  it('11. preserva transformaciones (x, y, scale, rotation, opacity), keyframes y speed', () => {
    const { project } = makeRichTestProject();
    const edl = projectToEdl(project);
    const approved = approveEdlProposal(project, edl);

    const converted = edlToProject(edl, approved.project);
    expect(converted.success).toBe(true);

    const v1Clip0 = converted.project.timeline?.tracks
      .find((t) => t.id === 'track-v1')
      ?.clips[0];
    expect(v1Clip0?.speed).toBe(1.25);
    expect(v1Clip0?.opacity).toBeCloseTo(0.95, 4);
    expect(v1Clip0?.transform).toEqual({ x: 12, y: -8, scale: 1.15, rotation: 2.5 });
    expect(v1Clip0?.animations?.[0].keyframes).toHaveLength(2);
    expect(v1Clip0?.filterPreset).toBe('cinematic');

    const v2Clip0 = converted.project.timeline?.tracks
      .find((t) => t.id === 'track-v2')
      ?.clips[0];
    expect(v2Clip0?.transform).toEqual({ x: 40, y: -20, scale: 0.55, rotation: -3 });
    expect(v2Clip0?.opacity).toBeCloseTo(0.85, 4);
  });

  it('12. preserva equivalencia real del motor de audio P0 (prepareProjectAudioStems)', async () => {
    const { project } = makeRichTestProject();
    const edl = projectToEdl(project);
    const approved = approveEdlProposal(project, edl);

    const converted = edlToProject(edl, approved.project);
    expect(converted.success).toBe(true);

    const tb = resolveSequenceTimebase(edl.sequence);
    const durationSec = framesToSeconds(edl.sequence.durationFrames, tb);

    const decodeByAsset = async (asset: MediaAsset): Promise<DecodedAudioLike | null> => {
      if (asset.id === 'asset-narr') return makeSyntheticTone(220);
      if (asset.id === 'asset-music') return makeSyntheticTone(440);
      if (asset.id === 'asset-sfx') return makeSyntheticTone(880);
      if (asset.id === 'asset-v1') return makeSyntheticTone(110);
      return null;
    };

    const bridgeProject = edlToAudioProjectBridge(edl, project.mediaAssets);
    const stemsBefore = await prepareProjectAudioStems(bridgeProject, durationSec, {
      decodeAsset: decodeByAsset,
    });
    const stemsAfter = await prepareProjectAudioStems(converted.project, durationSec, {
      decodeAsset: decodeByAsset,
    });

    expect(stemsAfter.mixerState).toEqual(stemsBefore.mixerState);
    expect(stemsAfter.musicAsset?.id).toBe(stemsBefore.musicAsset?.id);
    expect(stemsAfter.hasAnyAudio).toBe(true);

    for (const busKey of ['track-a1', 'track-a2', 'track-a3', 'track-video'] as const) {
      const beforeCh = stemsBefore.buses[busKey][0];
      const afterCh = stemsAfter.buses[busKey][0];
      let maxDiff = 0;
      for (let i = 0; i < Math.min(beforeCh.length, afterCh.length); i++) {
        maxDiff = Math.max(maxDiff, Math.abs(beforeCh[i] - afterCh[i]));
      }
      expect(maxDiff).toBeLessThan(1e-4);
    }
  });

  it('13. bloquea explícitamente incompatibilidades sin pérdida silenciosa y mantiene Project intacto', () => {
    const { project } = makeRichTestProject();
    const baseEdl = projectToEdl(project);

    // 13a. Hueco en V1 (startFrame > 0)
    const gapEdl: EDLDocument = {
      ...baseEdl,
      sequence: {
        ...baseEdl.sequence,
        videoTracks: baseEdl.sequence.videoTracks.map((t) =>
          t.id === 'track-v1'
            ? {
                ...t,
                clips: t.clips.map((c, idx) =>
                  idx === 0 ? { ...c, startFrame: 5, durationFrames: c.durationFrames - 5 } : c
                ),
              }
            : t
        ),
      },
    };
    const gapReport = analyzeEdlToProjectCompatibility(gapEdl, project, {
      requireApproved: false,
      verifyHash: false,
    });
    expect(gapReport.compatible).toBe(false);
    expect(gapReport.errors.some((e) => e.code === 'V1_NON_CONTIGUOUS_OR_GAPS')).toBe(true);

    // 13b. Pista V3 extra y transición en V2
    const extraTrackEdl: EDLDocument = {
      ...baseEdl,
      sequence: {
        ...baseEdl.sequence,
        videoTracks: [
          baseEdl.sequence.videoTracks[0],
          {
            ...baseEdl.sequence.videoTracks[1],
            transitions: [
              {
                id: 'tr-v2-illegal',
                type: 'fade',
                durationFrames: 10,
                easing: 'linear',
                fromClipId: 'clip-v2-broll',
                toClipId: 'clip-v2-broll',
                provenance: baseEdl.sequence.videoTracks[0].clips[0].provenance,
              },
            ],
          },
          {
            id: 'track-v3',
            name: 'Video 3',
            role: 'broll',
            order: 2,
            isVisible: true,
            isLocked: false,
            clips: [{ ...baseEdl.sequence.videoTracks[1].clips[0], id: 'c-v3', trackId: 'track-v3' }],
            transitions: [],
          },
        ],
      },
    };
    const extraReport = analyzeEdlToProjectCompatibility(extraTrackEdl, project, {
      requireApproved: false,
      verifyHash: false,
    });
    expect(extraReport.compatible).toBe(false);
    expect(extraReport.errors.some((e) => e.code === 'UNSUPPORTED_EXTRA_VIDEO_TRACKS')).toBe(true);
    expect(extraReport.errors.some((e) => e.code === 'UNSUPPORTED_V2_TRANSITIONS')).toBe(true);

    // 13c. Subtítulos con estilos heterogéneos y speaker + pista de audio A4
    const heterogEdl: EDLDocument = {
      ...baseEdl,
      sequence: {
        ...baseEdl.sequence,
        subtitles: [
          {
            ...baseEdl.sequence.subtitles[0],
            speaker: 'Narrador',
            style: { fontFamily: 'Inter', color: '#ffffff' },
          },
          {
            ...baseEdl.sequence.subtitles[1],
            style: { fontFamily: 'Serif', color: '#ffcc00' },
          },
        ],
        audioTracks: [
          ...baseEdl.sequence.audioTracks,
          {
            id: 'track-a4',
            name: 'Audio 4 Extra',
            role: 'sfx',
            order: 3,
            volume: 1,
            isMuted: false,
            isSolo: false,
            isLocked: false,
            clips: [{ ...baseEdl.sequence.audioTracks[0].clips[0], id: 'c-a4', trackId: 'track-a4' }],
          },
        ],
      },
    };
    const approvedHeterog = approveEdlProposal(project, baseEdl);
    const blocked = edlToProject(heterogEdl, approvedHeterog.project, {
      requireApproved: false,
      verifyHash: false,
    });
    expect(blocked.success).toBe(false);
    expect(blocked.project).toBe(approvedHeterog.project);
    expect(blocked.project.guidedProduction?.approvedProposal?.edlId).toBe(baseEdl.edlId);
    expect(blocked.issues.some((i) => i.code === 'HETEROGENEOUS_SUBTITLE_STYLE')).toBe(true);
    expect(blocked.issues.some((i) => i.code === 'UNREPRESENTABLE_SUBTITLE_SPEAKER')).toBe(true);
    expect(blocked.issues.some((i) => i.code === 'UNSUPPORTED_EXTRA_AUDIO_TRACKS')).toBe(true);
  });

  it('14. crea backup previo y ejecuta rollback automático si falla la persistencia y rollback manual posterior', async () => {
    const { project } = makeRichTestProject();
    const edl = projectToEdl(project);
    const approved = approveEdlProposal(project, edl, { nowMs: 1700000400000 });
    expect(approved.valid).toBe(true);

    // Simular fallo al persistir el proyecto convertido después de guardar versión e historial
    let savedProjectBackup: Project | null = null;
    let savedVersionsCount = 0;
    let savedHistoryDeleted = false;

    const failOnSaveProject = await applyApprovedEdlWithPersistence(approved.project, {
      nowMs: 1700000405000,
      storage: {
        getProjectVersions: async () => [],
        saveProjectVersions: async (_id, snaps) => {
          savedVersionsCount = snaps.length;
        },
        getHistoryFromStorage: async () => null,
        saveHistoryToStorage: async () => undefined,
        deleteHistoryFromStorage: async () => {
          savedHistoryDeleted = true;
        },
        saveProjectToStorage: async (p) => {
          if (p.guidedProduction?.lastAppliedEdl) {
            throw new Error('QuotaExceededError simulado');
          }
          savedProjectBackup = p;
        },
      },
    });

    expect(failOnSaveProject.success).toBe(false);
    expect(failOnSaveProject.rolledBack).toBe(true);
    expect(failOnSaveProject.project).toBe(approved.project);
    expect(savedVersionsCount).toBe(0); // Revertido de 1 a 0
    expect(savedHistoryDeleted).toBe(true);
    expect(savedProjectBackup).not.toBeNull();
    expect(savedProjectBackup!.id).toBe(approved.project.id);

    // Aplicación real en IndexedDB y rollback posterior
    const applied = await applyApprovedEdlWithPersistence(approved.project, {
      nowMs: 1700000410000,
    });
    expect(applied.success).toBe(true);
    expect(applied.rolledBack).toBe(false);

    const rolledBack = await rollbackAppliedEdlWithPersistence(applied.project);
    expect(rolledBack.success).toBe(true);
    expect(rolledBack.project.guidedProduction?.lastAppliedEdl).toBeUndefined();
    expect(rolledBack.project.guidedProduction?.approvedProposal?.edlId).toBe(edl.edlId);
    expect(rolledBack.project.mediaAssets.find((a) => a.id === 'asset-v1')?.fileBlob).toBeInstanceOf(
      File
    );
  });

  it('15. integra correctamente UndoRedoManager y HistoryState para deshacer y rehacer la integración', () => {
    const { project } = makeRichTestProject();
    // Usar AutoDirector para que el proyecto convertido cambie respecto al inicial
    const initialEdl = projectToEdl(project);
    const proposal = buildAutoDirectorProposal({
      initialEdl,
      scenes: project.script.scenes,
      mediaAssets: project.mediaAssets,
      profile: 'dynamic',
    });
    const approved = approveEdlProposal(project, proposal.proposedEdl);
    const manager = new UndoRedoManager(20);

    const applied = applyApprovedEdlToProject(approved.project, {
      undoRedoManager: manager,
      nowMs: 1700000500000,
    });
    expect(applied.success).toBe(true);
    expect(manager.canUndo()).toBe(true);
    expect(applied.historyState?.past).toHaveLength(1);

    const undone = manager.undo(applied.project);
    expect(undone).not.toBeNull();
    expect(undone!.guidedProduction?.lastAppliedEdl).toBeUndefined();
    expect(undone!.mediaAssets.find((a) => a.id === 'asset-v1')?.fileBlob).toBeInstanceOf(File);

    expect(manager.canRedo()).toBe(true);
    const redone = manager.redo(undone!);
    expect(redone).not.toBeNull();
    expect(redone!.guidedProduction?.lastAppliedEdl?.edlId).toBe(proposal.proposedEdl.edlId);
  });

  it('16. persiste proyecto convertido en IndexedDB, sobrevive recarga, reconstruye media y es compatible con VideoExporter', async () => {
    const guided = createGuidedProject({
      title: 'Documental Persistente D',
      ideaPrompt: 'Salto de agua natural. Bosque templado al atardecer.',
      targetDurationSeconds: 10,
      directorProfile: 'narrative',
      fps: 29.97,
      populateInitialScenes: true,
    });

    const videoFile = new File([new Uint8Array([31, 32, 33])], 'salto_agua.mp4', {
      type: 'video/mp4',
    });
    const imgFile = new File([new Uint8Array([41, 42, 43])], 'bosque_templado.png', {
      type: 'image/png',
    });

    const assetVideo: MediaAsset = {
      id: 'asset-salto',
      name: 'salto_agua.mp4',
      type: 'video',
      url: 'blob:http://localhost:3000/dead-blob-1',
      fileBlob: videoFile,
      mimeType: 'video/mp4',
      sizeBytes: 3,
      durationSeconds: 8,
      license: 'Owned',
      provenance: 'Camera',
      createdAt: 1700000600000,
      tags: ['salto', 'agua', 'natural'],
    };
    const assetImg: MediaAsset = {
      id: 'asset-bosque',
      name: 'bosque_templado.png',
      type: 'image',
      url: 'blob:http://localhost:3000/dead-blob-2',
      fileBlob: imgFile,
      mimeType: 'image/png',
      sizeBytes: 3,
      width: 1280,
      height: 720,
      license: 'Owned',
      provenance: 'Camera',
      createdAt: 1700000600001,
      tags: ['bosque', 'templado', 'atardecer'],
    };

    await saveMediaAssetBlob(assetVideo);
    await saveMediaAssetBlob(assetImg);

    const sourceProject: Project = {
      ...guided,
      mediaAssets: [assetVideo, assetImg],
    };

    const run = generateGuidedAutoDirectorProposal(sourceProject, { nowMs: 1700000601000 });
    const withPending = savePendingEdlProposal(sourceProject, run);
    const approved = approveEdlProposal(withPending, run.proposal.proposedEdl, {
      nowMs: 1700000602000,
    });
    expect(approved.valid).toBe(true);

    const applied = await applyApprovedEdlWithPersistence(approved.project, {
      nowMs: 1700000603000,
    });
    expect(applied.success).toBe(true);

    // Simular recarga completa desde IndexedDB
    const reloaded = await getProjectFromStorage(applied.project.id);
    const reloadedHistory = await getHistoryFromStorage(applied.project.id);
    const reloadedVersions = await getProjectVersions(applied.project.id);

    expect(reloaded).not.toBeNull();
    expect(reloadedHistory?.past.length).toBeGreaterThanOrEqual(1);
    expect(reloadedVersions.length).toBeGreaterThanOrEqual(1);
    expect(reloaded!.settings.fpsRational).toEqual({ num: 30000, den: 1001 });
    expect(
      computeDeterministicHash({
        edlId: reloaded!.guidedProduction?.lastAppliedEdl?.edlId,
        hash: reloaded!.guidedProduction?.lastAppliedEdl?.deterministicHash,
      })
    ).toBeDefined();

    // Resolver URLs vivas (como hace VideoExporter.exportProjectVideo) sin URLs blob: muertas previas
    const origCreateObjectUrl = URL.createObjectURL;
    let createdCounter = 0;
    URL.createObjectURL = () => `blob:resolved-test/${++createdCounter}`;
    try {
      const resolvedForExport = await resolveSceneMediaUrls(reloaded!);
      const timelineReady = TimelineEngine.ensureTimeline(resolvedForExport);
      const exportableTimeline = buildTimeline(timelineReady);
      const totalSeconds = exportableTimeline.reduce((s, e) => s + e.duration, 0);
      expect(totalSeconds).toBeGreaterThan(0);
      expect(
        resolvedForExport.script.scenes.some(
          (sc) => Boolean(sc.videoUrl) || Boolean(sc.imageUrl)
        )
      ).toBe(true);
    } finally {
      URL.createObjectURL = origCreateObjectUrl;
    }
  });
});
