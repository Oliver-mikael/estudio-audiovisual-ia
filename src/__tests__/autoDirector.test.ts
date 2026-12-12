import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { createEmptyProject } from '../data/newProject';
import {
  AUDIO_SAMPLE_RATE,
  DecodedAudioLike,
  prepareProjectAudio,
} from '../engine/audioTrack';
import {
  AUTO_DIRECTOR_RULES_VERSION,
  buildAutoDirectorProposal,
} from '../engine/edl/autoDirector';
import {
  edlToAudioProjectBridge,
  projectToEdl,
} from '../engine/edl/projectAdapter';
import type { MediaAsset, Scene } from '../types';

function makeMedia(
  id: string,
  name: string,
  type: MediaAsset['type'],
  opts: Partial<MediaAsset> = {}
): MediaAsset {
  return {
    id,
    name,
    type,
    url: `blob:${type}/${id}`,
    mimeType:
      type === 'audio' ? 'audio/wav' : type === 'video' ? 'video/mp4' : 'image/png',
    sizeBytes: 32000,
    durationSeconds: type === 'image' ? undefined : 6,
    ...(type !== 'audio' ? { width: 1280, height: 720, aspectRatio: '16:9' } : {}),
    license: 'Propio',
    provenance: 'Biblioteca Test',
    createdAt: 1710000000000,
    ...opts,
  };
}

function makeTone(amplitude: number, freqHz: number, durationSeconds: number): DecodedAudioLike {
  const length = Math.round(durationSeconds * AUDIO_SAMPLE_RATE);
  const ch0 = new Float32Array(length);
  const ch1 = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const val = amplitude * Math.sin((2 * Math.PI * freqHz * i) / AUDIO_SAMPLE_RATE);
    ch0[i] = val;
    ch1[i] = val;
  }
  return {
    numberOfChannels: 2,
    length,
    sampleRate: AUDIO_SAMPLE_RATE,
    getChannelData: (ch: number) => (ch === 0 ? ch0 : ch1),
  };
}

function buildScenarioFixture() {
  const oceanVid = makeMedia('asset-ocean-vid', 'Dron Oceano Profundo.mp4', 'video', {
    tags: ['oceano', 'mar', 'corriente', 'dron'],
    durationSeconds: 8,
  });
  const labImg = makeMedia('asset-lab-img', 'Laboratorio Sensor Submarino.png', 'image', {
    tags: ['laboratorio', 'sensor', 'datos'],
  });
  const reefVid = makeMedia('asset-reef-vid', 'Arrecife Coral Producto.mp4', 'video', {
    tags: ['arrecife', 'coral', 'ecosistema'],
    durationSeconds: 7,
  });
  const ctaImg = makeMedia('asset-cta-img', 'Cierre Contacto Web.png', 'image', {
    tags: ['cierre', 'contacto', 'web'],
  });
  const voice1 = makeMedia('asset-voice-1', 'Locucion Beat 1.wav', 'audio', {
    durationSeconds: 5,
  });
  const music = makeMedia('asset-music', 'Musica Ambiental.wav', 'audio', {
    durationSeconds: 3,
  });
  const sfx = makeMedia('asset-sfx', 'Transicion Sub.wav', 'audio', {
    durationSeconds: 1.5,
  });

  const mediaAssets = [oceanVid, labImg, reefVid, ctaImg, voice1, music, sfx];

  const scenes: Scene[] = [
    {
      id: 'beat-1',
      title: 'Apertura Oceánica',
      narrationText: 'Las corrientes del océano profundo regulan el clima del planeta.',
      visualIntent: 'Plano aéreo con dron sobre el océano profundo',
      cameraMotion: 'Zoom In',
      transition: 'Fade',
      durationSeconds: 4,
      narrationAssetId: voice1.id,
      sfxAssetId: sfx.id,
      videoVolume: 0.5,
      subtitles: ['Las corrientes del océano profundo'],
    },
    {
      id: 'beat-2',
      title: 'Medición Científica',
      narrationText: 'Sensores de laboratorio registran temperatura y salinidad con precisión.',
      visualIntent: 'Gráfico y sensor en laboratorio submarino con datos',
      cameraMotion: 'Static',
      transition: 'Slide',
      durationSeconds: 5,
      subtitles: ['Sensores de laboratorio en tiempo real'],
    },
    {
      id: 'beat-3',
      title: 'Impacto en Arrecifes',
      narrationText: 'Cada ecosistema de coral responde al equilibrio térmico marino.',
      visualIntent: 'Arrecife de coral y ecosistema marino vibrante',
      cameraMotion: 'Pan Right',
      transition: 'Fade',
      durationSeconds: 4,
    },
    {
      id: 'beat-4',
      title: 'Llamada final',
      narrationText: 'Descubre el informe completo y contacta con nuestro equipo.',
      visualIntent: 'Pantalla final de contacto y web institucional',
      cameraMotion: 'Static',
      transition: 'Cut',
      durationSeconds: 3,
    },
  ];

  const project = createEmptyProject('Crónica Marina');
  project.id = 'proj-marina-01';
  project.createdAt = 1710000000000;
  project.updatedAt = 1710000500000;
  project.settings.fps = 30;
  project.musicAssetId = music.id;
  project.settings.audioMixer = {
    masterVolume: 0.9,
    duckingEnabled: true,
    duckLevel: 0.25,
    muteOriginalVideoAudio: false,
    trackVolumes: { 'track-a1': 1.0, 'track-a2': 0.55, 'track-a3': 0.8, 'track-video': 0.4 },
    trackMutes: {},
    trackSolos: {},
  };
  project.mediaAssets = mediaAssets;
  project.script.scenes = scenes;

  const initialEdl = projectToEdl(project);

  return { project, initialEdl, scenes, mediaAssets };
}

describe('AutoDirector determinista v1', () => {
  it('1. Garantiza determinismo bit a bit ante entradas idénticas sin Math.random ni Date.now', () => {
    const { initialEdl, scenes, mediaAssets } = buildScenarioFixture();

    const p1 = buildAutoDirectorProposal({
      initialEdl,
      scenes,
      mediaAssets,
      targetDurationSeconds: 16,
      profile: 'narrative',
    });
    const p2 = buildAutoDirectorProposal({
      initialEdl,
      scenes,
      mediaAssets,
      targetDurationSeconds: 16,
      profile: 'narrative',
    });

    expect(p1.rulesVersion).toBe(AUTO_DIRECTOR_RULES_VERSION);
    expect(p1.proposedEdl.deterministicHash).toBe(p2.proposedEdl.deterministicHash);
    expect(JSON.stringify(p1)).toBe(JSON.stringify(p2));
  });

  it('2 y 3. Selecciona recursos coherentes por metadatos reales, conserva orden narrativo y justifica descartes', () => {
    const { initialEdl, scenes, mediaAssets } = buildScenarioFixture();

    const proposal = buildAutoDirectorProposal({
      initialEdl,
      scenes,
      mediaAssets,
      profile: 'narrative',
    });

    expect(proposal.valid).toBe(true);
    const v1Clips = proposal.proposedEdl.sequence.videoTracks[0].clips;
    expect(v1Clips.map((c) => c.sceneId)).toEqual(['beat-1', 'beat-2', 'beat-3', 'beat-4']);
    expect(v1Clips.map((c) => c.mediaRefId)).toEqual([
      'asset-ocean-vid',
      'asset-lab-img',
      'asset-reef-vid',
      'asset-cta-img',
    ]);

    // Orden temporal continuo de principio a fin
    for (let i = 1; i < v1Clips.length; i++) {
      expect(v1Clips[i].startFrame).toBe(v1Clips[i - 1].startFrame + v1Clips[i - 1].durationFrames);
    }

    // Justificaciones incluyen recurso elegido, beat, razón, descartes y limitaciones
    expect(proposal.justifications).toHaveLength(4);
    expect(proposal.justifications[0].matchedTokens).toContain('oceano');
    expect(proposal.justifications[0].discardedAlternatives.length).toBeGreaterThan(0);
    expect(proposal.justifications[0].discardedAlternatives[0].reason.length).toBeGreaterThan(0);
  });

  it('4 y 5. Asigna duraciones en frames enteros respetando exactamente la duración objetivo', () => {
    const { initialEdl, scenes, mediaAssets } = buildScenarioFixture();

    const proposal = buildAutoDirectorProposal({
      initialEdl,
      scenes,
      mediaAssets,
      targetDurationSeconds: 14,
      profile: 'dynamic',
    });

    expect(proposal.valid).toBe(true);
    expect(proposal.proposedEdl.sequence.fps).toBe(30);
    expect(proposal.proposedEdl.sequence.durationFrames).toBe(420); // 14s * 30fps
    expect(proposal.coverage.targetDurationFrames).toBe(420);
    expect(proposal.coverage.proposedDurationFrames).toBe(420);
    expect(proposal.coverage.durationDeltaFrames).toBe(0);

    const sumV1 = proposal.proposedEdl.sequence.videoTracks[0].clips.reduce(
      (sum, c) => sum + c.durationFrames,
      0
    );
    expect(sumV1).toBe(420);

    // Si el target está por debajo del mínimo ideal del perfil, avisa sin romper el EDL ni perder exactitud
    const tight = buildAutoDirectorProposal({
      initialEdl,
      scenes,
      mediaAssets,
      targetDurationFrames: 120,
      profile: 'narrative',
    });
    expect(tight.valid).toBe(true);
    expect(tight.proposedEdl.sequence.durationFrames).toBe(120);
    expect(tight.warnings.some((w) => w.code === 'TARGET_DURATION_CONSTRAINED')).toBe(true);
  });

  it('6 y 7. Declara recursos faltantes, metadatos incompletos e intención narrativa insuficiente sin inventar', () => {
    const { initialEdl, mediaAssets } = buildScenarioFixture();
    const sparseScenes: Scene[] = [
      {
        id: 'sc-missing-explicit',
        title: 'Escena con asset perdido',
        narrationText: 'Texto descriptivo suficientemente largo.',
        visualIntent: 'Plano de laboratorio científico',
        cameraMotion: 'Static',
        transition: 'Cut',
        durationSeconds: 3,
        videoAssetId: 'no-existe-en-biblioteca',
        narrationAssetId: 'audio-perdido',
      },
      {
        id: 'sc-vague',
        title: '',
        narrationText: '',
        visualIntent: 'ok',
        cameraMotion: 'Static',
        transition: 'Cut',
        durationSeconds: 3,
      },
    ];

    // Caso 1: sin ningún recurso visual disponible en biblioteca
    const noVisualProposal = buildAutoDirectorProposal({
      initialEdl: {
        ...initialEdl,
        mediaRegistry: {},
      },
      scenes: sparseScenes,
      mediaAssets: [],
      rules: { preserveAudioTracks: false },
    });

    expect(noVisualProposal.valid).toBe(true);
    expect(noVisualProposal.proposedEdl.sequence.videoTracks[0].clips[0].kind).toBe('generated-bg');
    expect(noVisualProposal.missingResources.length).toBeGreaterThanOrEqual(3);
    expect(
      noVisualProposal.missingResources.some(
        (m) => m.requestedAssetId === 'no-existe-en-biblioteca' && m.expectedKind === 'video'
      )
    ).toBe(true);
    expect(
      noVisualProposal.missingResources.some(
        (m) => m.requestedAssetId === 'audio-perdido' && m.expectedKind === 'audio'
      )
    ).toBe(true);
    expect(
      noVisualProposal.warnings.some((w) => w.code === 'INSUFFICIENT_NARRATIVE_INTENT')
    ).toBe(true);
    expect(
      noVisualProposal.justifications[1].limitations.some((l) =>
        l.includes('Intención narrativa insuficiente')
      )
    ).toBe(true);

    // Caso 2: asset marcado `isMissing: true` en biblioteca no debe usarse como recurso válido
    const missingFlagAssets = mediaAssets.map((a) =>
      a.id === 'asset-ocean-vid' ? { ...a, isMissing: true, width: undefined, height: undefined } : a
    );
    const flaggedProposal = buildAutoDirectorProposal({
      initialEdl,
      scenes: [{ ...sparseScenes[0], videoAssetId: 'asset-ocean-vid', narrationAssetId: undefined }],
      mediaAssets: missingFlagAssets,
    });
    expect(flaggedProposal.proposedEdl.sequence.videoTracks[0].clips[0].mediaRefId).not.toBe(
      'asset-ocean-vid'
    );
    expect(
      flaggedProposal.missingResources.some((m) => m.requestedAssetId === 'asset-ocean-vid')
    ).toBe(true);
  });

  it('8. Registra Provenance, Rationale y versión de reglas en clips, transiciones, subtítulos y decisiones', () => {
    const { initialEdl, scenes, mediaAssets } = buildScenarioFixture();
    const proposal = buildAutoDirectorProposal({
      initialEdl,
      scenes,
      mediaAssets,
      profile: 'narrative',
    });

    expect(proposal.decisions.length).toBeGreaterThan(0);
    for (const dec of proposal.decisions) {
      expect(dec.provenance.actorType).toBe('auto-director');
      expect(dec.provenance.actorId).toBe(AUTO_DIRECTOR_RULES_VERSION);
      expect(dec.rationale.summary.length).toBeGreaterThan(0);
      expect(dec.rationale.ruleOrCriterion.length).toBeGreaterThan(0);
    }

    const v1 = proposal.proposedEdl.sequence.videoTracks[0];
    for (const clip of v1.clips) {
      expect(clip.provenance.actorType).toBe('auto-director');
      expect(clip.provenance.actorId).toBe(AUTO_DIRECTOR_RULES_VERSION);
      expect(clip.rationale.summary.length).toBeGreaterThan(0);
    }
    expect(v1.transitions.length).toBeGreaterThan(0);
    for (const tr of v1.transitions) {
      expect(tr.provenance.actorType).toBe('auto-director');
      expect(tr.rationale?.summary.length).toBeGreaterThan(0);
    }
    expect(proposal.proposedEdl.sequence.subtitles.length).toBeGreaterThan(0);
    for (const sub of proposal.proposedEdl.sequence.subtitles) {
      expect(sub.provenance.actorType).toBe('auto-director');
      expect(sub.rationale?.summary.length).toBeGreaterThan(0);
    }
  });

  it('9. Cambia parámetros explícitos y decisiones coherentes según el perfil de dirección', () => {
    const { initialEdl, scenes, mediaAssets } = buildScenarioFixture();
    const oceanBroll = makeMedia('asset-ocean-broll', 'Oleaje Oceano B-Roll.png', 'image', {
      tags: ['oceano', 'planeta', 'clima'],
    });
    const mediaWithBroll = [...mediaAssets, oceanBroll];

    const narrative = buildAutoDirectorProposal({
      initialEdl,
      scenes,
      mediaAssets: mediaWithBroll,
      profile: 'narrative',
    });
    const dynamic = buildAutoDirectorProposal({
      initialEdl,
      scenes,
      mediaAssets: mediaWithBroll,
      profile: 'dynamic',
    });
    const educational = buildAutoDirectorProposal({
      initialEdl,
      scenes,
      mediaAssets: mediaWithBroll,
      profile: 'educational',
    });
    const promotional = buildAutoDirectorProposal({
      initialEdl,
      scenes,
      mediaAssets: mediaWithBroll,
      profile: 'promotional',
    });

    // Parámetros explícitos distintos
    expect(dynamic.appliedRules.preferredCutSeconds).toBeLessThan(
      educational.appliedRules.preferredCutSeconds
    );
    expect(educational.appliedRules.allowBrollOverlay).toBe(false);
    expect(educational.proposedEdl.sequence.videoTracks[1].clips).toHaveLength(0);
    expect(dynamic.appliedRules.allowBrollOverlay).toBe(true);
    expect(dynamic.proposedEdl.sequence.videoTracks[1].clips.length).toBeGreaterThan(0);
    expect(promotional.valid).toBe(true);
    expect(promotional.appliedRules.defaultTransition).toBe('zoom-in');

    // Educativo da mayor duración total natural que Dinámico para las mismas escenas
    expect(educational.proposedEdl.sequence.durationFrames).toBeGreaterThan(
      dynamic.proposedEdl.sequence.durationFrames
    );

    // Promocional da más peso porcentual al gancho inicial y cierre CTA cuando comparten targetDuration
    const promoScaled = buildAutoDirectorProposal({
      initialEdl,
      scenes,
      mediaAssets,
      targetDurationSeconds: 16,
      profile: 'promotional',
    });
    const eduScaled = buildAutoDirectorProposal({
      initialEdl,
      scenes,
      mediaAssets,
      targetDurationSeconds: 16,
      profile: 'educational',
    });
    const promoCtaDur = promoScaled.proposedEdl.sequence.videoTracks[0].clips[3].durationFrames;
    const eduCtaDur = eduScaled.proposedEdl.sequence.videoTracks[0].clips[3].durationFrames;
    expect(promoCtaDur).toBeGreaterThan(eduCtaDur);

    expect(narrative.proposedEdl.deterministicHash).not.toBe(
      dynamic.proposedEdl.deterministicHash
    );
  });

  it('10. Pasa siempre por validateEdlDocument() y no declara válida una propuesta con errores', () => {
    const { initialEdl, scenes, mediaAssets } = buildScenarioFixture();
    const brokenInput = structuredClone(initialEdl);
    brokenInput.sequence.audioMix.masterVolume = 5.0; // Fuera del rango [0, 1.5]

    const proposal = buildAutoDirectorProposal({
      initialEdl: brokenInput,
      scenes,
      mediaAssets,
      profile: 'narrative',
    });

    expect(proposal.validation.valid).toBe(false);
    expect(proposal.valid).toBe(false);
    expect(proposal.errors.some((e) => e.code === 'INVALID_AUDIO_MIX_CONFIG')).toBe(true);
  });

  it('11. Conserva pistas de audio P0, mezcla, ducking, SFX y audio original compatibles con prepareProjectAudio', async () => {
    const { initialEdl, scenes, mediaAssets } = buildScenarioFixture();

    const proposal = buildAutoDirectorProposal({
      initialEdl,
      scenes,
      mediaAssets,
      targetDurationSeconds: 12,
      profile: 'dynamic',
    });

    expect(proposal.valid).toBe(true);
    expect(proposal.proposedEdl.sequence.audioMix).toEqual(initialEdl.sequence.audioMix);

    const a1 = proposal.proposedEdl.sequence.audioTracks.find((t) => t.id === 'track-a1')!;
    const a2 = proposal.proposedEdl.sequence.audioTracks.find((t) => t.id === 'track-a2')!;
    const a3 = proposal.proposedEdl.sequence.audioTracks.find((t) => t.id === 'track-a3')!;

    expect(a1.clips.some((c) => c.mediaRefId === 'asset-voice-1')).toBe(true);
    expect(a2.clips.some((c) => c.mediaRefId === 'asset-music' && c.loopSource)).toBe(true);
    expect(a3.clips.some((c) => c.mediaRefId === 'asset-sfx')).toBe(true);
    expect(a2.volume).toBe(0.55);

    // Ejecutar puente real hacia motor de audio P0
    const bridged = edlToAudioProjectBridge(proposal.proposedEdl, mediaAssets);
    const signals: Record<string, DecodedAudioLike> = {
      'asset-voice-1': makeTone(0.35, 320, 5),
      'asset-music': makeTone(0.4, 220, 3),
      'asset-sfx': makeTone(0.45, 800, 1.5),
      'asset-ocean-vid': makeTone(0.2, 120, 8),
      'asset-reef-vid': makeTone(0.2, 150, 7),
    };
    const mix = await prepareProjectAudio(bridged, 12, {
      decodeAsset: async (asset) => signals[asset.id] ?? null,
    });

    expect(mix).not.toBeNull();
    expect(mix!.stems?.frames).toBe(12 * AUDIO_SAMPLE_RATE);
    expect(mix!.meters?.master.clipped).toBe(false);
    expect(mix!.meters?.tracks['track-a1'].peak).toBeGreaterThan(0);
    expect(mix!.meters?.tracks['track-a2'].peak).toBeGreaterThan(0);
    expect(mix!.meters?.tracks['track-a3'].peak).toBeGreaterThan(0);
    expect(mix!.meters?.tracks['track-video'].peak).toBeGreaterThan(0);
  });

  it('12. No muta en absoluto el EDL inicial, las escenas ni los recursos de entrada', () => {
    const { initialEdl, scenes, mediaAssets } = buildScenarioFixture();
    const initialSnapshot = JSON.stringify(initialEdl);
    const scenesSnapshot = JSON.stringify(scenes);
    const mediaSnapshot = JSON.stringify(mediaAssets);

    const proposal = buildAutoDirectorProposal({
      initialEdl,
      scenes,
      mediaAssets,
      targetDurationSeconds: 10,
      profile: 'promotional',
    });

    expect(proposal.proposedEdl.revision).toBe(initialEdl.revision + 1);
    expect(JSON.stringify(initialEdl)).toBe(initialSnapshot);
    expect(JSON.stringify(scenes)).toBe(scenesSnapshot);
    expect(JSON.stringify(mediaAssets)).toBe(mediaSnapshot);
  });

  it('13. Opera con precisión exacta en FPS racionales (23.976, 25, 29.97, 50, 59.94), diferencia 30/1 de 30000/1001 y conserva audio P0', async () => {
    const rationalCases: Array<{
      fps: number;
      expectedRational: { num: number; den: number };
      expectedTimebase: { num: number; den: number };
      targetSeconds: number;
      expectedFrames: number;
    }> = [
      {
        fps: 23.976,
        expectedRational: { num: 24000, den: 1001 },
        expectedTimebase: { num: 1001, den: 24000 },
        targetSeconds: 10.01,
        expectedFrames: 240,
      },
      {
        fps: 25,
        expectedRational: { num: 25, den: 1 },
        expectedTimebase: { num: 1, den: 25 },
        targetSeconds: 16,
        expectedFrames: 400,
      },
      {
        fps: 29.97,
        expectedRational: { num: 30000, den: 1001 },
        expectedTimebase: { num: 1001, den: 30000 },
        targetSeconds: 10.01,
        expectedFrames: 300,
      },
      {
        fps: 50,
        expectedRational: { num: 50, den: 1 },
        expectedTimebase: { num: 1, den: 50 },
        targetSeconds: 16,
        expectedFrames: 800,
      },
      {
        fps: 59.94,
        expectedRational: { num: 60000, den: 1001 },
        expectedTimebase: { num: 1001, den: 60000 },
        targetSeconds: 10.01,
        expectedFrames: 600,
      },
    ];

    for (const tc of rationalCases) {
      const { project, scenes, mediaAssets } = buildScenarioFixture();
      project.settings.fps = tc.fps;
      const initialAtFps = projectToEdl(project);

      const propA = buildAutoDirectorProposal({
        initialEdl: initialAtFps,
        scenes,
        mediaAssets,
        targetDurationSeconds: tc.targetSeconds,
        profile: 'narrative',
      });
      const propB = buildAutoDirectorProposal({
        initialEdl: initialAtFps,
        scenes,
        mediaAssets,
        targetDurationSeconds: tc.targetSeconds,
        profile: 'narrative',
      });

      expect(propA.valid).toBe(true);
      expect(propA.proposedEdl.sequence.fps).toBe(tc.fps);
      expect(propA.proposedEdl.sequence.fpsRational).toEqual(tc.expectedRational);
      expect(propA.proposedEdl.sequence.timebase).toEqual(tc.expectedTimebase);
      expect(propA.proposedEdl.sequence.durationFrames).toBe(tc.expectedFrames);
      expect(propA.proposedEdl.deterministicHash).toBe(propB.proposedEdl.deterministicHash);
    }

    // Diferencia estricta entre 30/1 y 30000/1001 en AutoDirector
    const base30 = buildScenarioFixture();
    base30.project.settings.fps = 30;
    const base2997 = buildScenarioFixture();
    base2997.project.settings.fps = 29.97;

    const p30 = buildAutoDirectorProposal({
      initialEdl: projectToEdl(base30.project),
      scenes: base30.scenes,
      mediaAssets: base30.mediaAssets,
      targetDurationSeconds: 100.1,
      profile: 'promotional',
    });
    const p2997 = buildAutoDirectorProposal({
      initialEdl: projectToEdl(base2997.project),
      scenes: base2997.scenes,
      mediaAssets: base2997.mediaAssets,
      targetDurationSeconds: 100.1,
      profile: 'promotional',
    });

    expect(p30.proposedEdl.sequence.durationFrames).toBe(3003);
    expect(p2997.proposedEdl.sequence.durationFrames).toBe(3000);
    expect(p30.proposedEdl.deterministicHash).not.toBe(p2997.proposedEdl.deterministicHash);

    // Puente P0 de audio sigue operativo sobre propuesta a 29.97 fps
    const bridged = edlToAudioProjectBridge(p2997.proposedEdl, base2997.mediaAssets);
    expect(bridged.settings.fps).toBe(29.97);
    const signals: Record<string, DecodedAudioLike> = {
      'asset-voice-1': makeTone(0.35, 320, 5),
      'asset-music': makeTone(0.4, 220, 3),
      'asset-sfx': makeTone(0.45, 800, 1.5),
      'asset-ocean-vid': makeTone(0.2, 120, 8),
      'asset-reef-vid': makeTone(0.2, 150, 7),
    };
    const mix = await prepareProjectAudio(bridged, 10.01, {
      decodeAsset: async (asset) => signals[asset.id] ?? null,
    });
    expect(mix).not.toBeNull();
    expect(mix!.meters?.master.clipped).toBe(false);
  });

  it('14. Rechaza mediante validación un EDL inicial con timebase inválido (denominador cero o negativo)', () => {
    const { initialEdl, scenes, mediaAssets } = buildScenarioFixture();
    const zeroDenInput = structuredClone(initialEdl);
    zeroDenInput.sequence.timebase = { num: 1, den: 0 };

    const proposal = buildAutoDirectorProposal({
      initialEdl: zeroDenInput,
      scenes,
      mediaAssets,
      profile: 'narrative',
    });

    expect(proposal.valid).toBe(false);
    expect(proposal.errors.some((e) => e.code === 'INVALID_TIMEBASE')).toBe(true);
  });
});
