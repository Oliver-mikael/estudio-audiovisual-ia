import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import {
  approveEdlProposal,
  buildInitialScenesFromIdea,
  createGuidedProject,
  discardEdlProposal,
  extractEdlOverview,
  formatRationalFpsLabel,
  generateGuidedAutoDirectorProposal,
  savePendingEdlProposal,
  setGuidedWorkflowStep,
  updateGuidedProductionState,
} from '../services/guided/guidedProduction';
import { evaluateEdlFrameAt } from '../engine/edl/edlPreview';
import { MediaAsset, Project } from '../types';

function makeImageAsset(id: string, name: string, tags: string[] = []): MediaAsset {
  return {
    id,
    name,
    type: 'image',
    url: `blob:test/${id}`,
    mimeType: 'image/png',
    sizeBytes: 2048,
    width: 1280,
    height: 720,
    aspectRatio: '16:9',
    tags,
    license: 'Propiedad del usuario',
    provenance: 'Prueba',
    createdAt: 1700000000000,
  };
}

describe('Fase B — Flujo de Producción Guiada y Navegación', () => {
  it('crea un proyecto limpio sin datos demo y con beats derivados de la idea', () => {
    const project = createGuidedProject({
      title: 'Energía Solar Doméstica',
      ideaPrompt:
        'Cómo captan luz los paneles solares. Inversores y consumo en casa. Ahorro mensual real.',
      targetDurationSeconds: 30,
      directorProfile: 'educational',
      styleTemplateId: 'youtube-educativo',
      fps: 29.97,
      aspectRatio: '16:9',
    });

    expect(project.title).toBe('Energía Solar Doméstica');
    expect(project.description).toContain('paneles solares');
    expect(project.mediaAssets).toHaveLength(0);
    expect(project.script.scenes).toHaveLength(3);
    const totalSec = project.script.scenes.reduce((sum, s) => sum + s.durationSeconds, 0);
    expect(totalSec).toBe(30);
    expect(project.settings.fps).toBe(29.97);
    expect(project.settings.fpsRational).toEqual({ num: 30000, den: 1001 });
    expect(project.guidedProduction?.lastMode).toBe('guided');
    expect(project.guidedProduction?.currentStep).toBe('media');
    expect(project.guidedProduction?.directorProfile).toBe('educational');
  });

  it('divide una idea de una sola frase en 3 beats estructurales deterministas', () => {
    const scenes = buildInitialScenesFromIdea('Historia de la radio', 24, 'Fade', 100);
    expect(scenes).toHaveLength(3);
    expect(scenes[0].transition).toBe('Cut');
    expect(scenes[1].transition).toBe('Fade');
    expect(scenes.reduce((sum, s) => sum + s.durationSeconds, 0)).toBe(24);
  });

  it('persiste paso activo y modo sin mutar el proyecto previo', () => {
    const base = createGuidedProject({
      title: 'Prueba Navegación',
      ideaPrompt: 'Introducción breve.',
      populateInitialScenes: false,
    });

    const atProposal = setGuidedWorkflowStep(base, 'proposal');
    const switchedToEditor = updateGuidedProductionState(atProposal, { lastMode: 'editor' });

    expect(base.guidedProduction?.currentStep).toBe('media');
    expect(atProposal.guidedProduction?.currentStep).toBe('proposal');
    expect(switchedToEditor.guidedProduction?.lastMode).toBe('editor');
    expect(switchedToEditor.guidedProduction?.currentStep).toBe('proposal');
  });

  it('ejecuta AutoDirector de forma pura sin sobrescribir el proyecto y conservando FPS racional', () => {
    const base = createGuidedProject({
      title: 'Documental Urbano',
      ideaPrompt: 'Amanecer en la ciudad. Tráfico de bicicletas en el centro.',
      targetDurationSeconds: 20,
      directorProfile: 'dynamic',
      fps: 23.976,
      populateInitialScenes: false,
    });

    const projectWithMedia: Project = {
      ...base,
      mediaAssets: [
        makeImageAsset('asset-city', 'amanecer_ciudad.png', ['ciudad', 'amanecer']),
        makeImageAsset('asset-bike', 'trafico_bicicletas.png', ['bicicletas', 'centro']),
      ],
    };

    const snapshotBefore = JSON.stringify(projectWithMedia);

    const run = generateGuidedAutoDirectorProposal(projectWithMedia, {
      profile: 'dynamic',
      targetDurationSeconds: 20,
      revisionTimestampIso: '2026-01-01T00:00:00.000Z',
      nowMs: 1700000123000,
    });

    // Cero mutación sobre el proyecto original
    expect(JSON.stringify(projectWithMedia)).toBe(snapshotBefore);
    expect(projectWithMedia.script.scenes).toHaveLength(0);

    // Derivación transparente para evaluación y validación EDL v1.1
    expect(run.derivedScenesFromIdea).toBe(true);
    expect(run.evaluationScenes).toHaveLength(2);
    expect(run.proposal.valid).toBe(true);
    expect(run.proposal.proposedEdl.sequence.fpsRational).toEqual({ num: 24000, den: 1001 });
    expect(run.proposal.coverage.beatsCoveredByRealMedia).toBe(2);
    expect(run.summary.approved).toBe(false);
    expect(run.summary.fpsRational).toEqual({ num: 24000, den: 1001 });
    expect(formatRationalFpsLabel(23.976, run.summary.fpsRational)).toBe(
      '23.976 fps (24000/1001)'
    );
  });
});

describe('Fase C — Preview EDL no destructivo, aprobación humana y descarte', () => {
  it('guarda propuesta pendiente, aprueba con hash determinista y descarta sin alterar Project original', () => {
    const base = createGuidedProject({
      title: 'Bosque y Agua',
      ideaPrompt: 'Río de montaña. Bosque húmedo al amanecer.',
      targetDurationSeconds: 16,
      directorProfile: 'narrative',
      fps: 29.97,
      populateInitialScenes: true,
    });

    const originalProject: Project = {
      ...base,
      mediaAssets: [
        makeImageAsset('asset-river', 'rio_montana.png', ['rio', 'montana']),
        makeImageAsset('asset-forest', 'bosque_humedo.png', ['bosque', 'amanecer']),
      ],
    };

    const editableSnapshot = JSON.stringify({
      script: originalProject.script,
      timeline: originalProject.timeline ?? null,
      mediaAssets: originalProject.mediaAssets,
      settings: originalProject.settings,
    });

    const run = generateGuidedAutoDirectorProposal(originalProject, {
      nowMs: 1700000200000,
    });
    const withPending = savePendingEdlProposal(originalProject, run);

    expect(withPending.guidedProduction?.pendingEdl?.edlId).toBe(run.proposal.proposedEdl.edlId);
    expect(withPending.guidedProduction?.approvedProposal).toBeUndefined();

    // Aprobación humana
    const approval = approveEdlProposal(withPending, run.proposal.proposedEdl, {
      profile: 'narrative',
      targetDurationSeconds: 16,
      nowMs: 1700000300000,
    });

    expect(approval.valid).toBe(true);
    expect(approval.record?.edlId).toBe(run.proposal.proposedEdl.edlId);
    expect(approval.record?.deterministicHash).toBe(run.proposal.proposedEdl.deterministicHash);
    expect(approval.record?.fpsRational).toEqual({ num: 30000, den: 1001 });
    expect(approval.project.guidedProduction?.lastProposalSummary?.approved).toBe(true);

    // El Project editable original permanece 100% intacto (no EDL -> Project aún)
    expect(
      JSON.stringify({
        script: approval.project.script,
        timeline: approval.project.timeline ?? null,
        mediaAssets: approval.project.mediaAssets,
        settings: approval.project.settings,
      })
    ).toBe(editableSnapshot);

    // Simular recarga desde IndexedDB (roundtrip JSON) y verificar que la propuesta sigue previsualizable
    const reloadedProject = JSON.parse(JSON.stringify(approval.project)) as Project;
    const restoredEdl = reloadedProject.guidedProduction?.approvedProposal?.edl;
    expect(restoredEdl).toBeDefined();
    if (restoredEdl) {
      const overview = extractEdlOverview(restoredEdl, reloadedProject.mediaAssets);
      expect(overview.length).toBeGreaterThanOrEqual(2);
      const frame = evaluateEdlFrameAt(restoredEdl, 0);
      expect(frame.baseLayer).not.toBeNull();
    }

    // Descarte limpio de la propuesta sin alterar Project original
    const afterDiscard = discardEdlProposal(approval.project);
    expect(afterDiscard.guidedProduction?.pendingEdl).toBeUndefined();
    expect(afterDiscard.guidedProduction?.approvedProposal).toBeUndefined();
    expect(afterDiscard.guidedProduction?.lastProposalSummary).toBeUndefined();
    expect(
      JSON.stringify({
        script: afterDiscard.script,
        timeline: afterDiscard.timeline ?? null,
        mediaAssets: afterDiscard.mediaAssets,
        settings: afterDiscard.settings,
      })
    ).toBe(editableSnapshot);
  });

  it('rechaza aprobar un EDL inválido o vacío', () => {
    const project = createGuidedProject({
      title: 'Proyecto Inválido Test',
      ideaPrompt: '',
      populateInitialScenes: false,
    });
    const run = generateGuidedAutoDirectorProposal(project);
    const outcome = approveEdlProposal(project, run.proposal.proposedEdl);

    expect(outcome.valid).toBe(false);
    expect(outcome.errors.length).toBeGreaterThan(0);
    expect(outcome.project.guidedProduction?.approvedProposal).toBeUndefined();
  });
});

describe('Fase D — Aplicación segura al proyecto editable y rollback en Producción Guiada', () => {
  it('aplica una propuesta aprobada con copia previa, persiste y permite deshacer integración conservando File', async () => {
    const {
      applyApprovedEdlWithPersistence,
      rollbackAppliedEdlWithPersistence,
    } = await import('../services/guided/guidedProduction');
    const { getProjectFromStorage, getProjectVersions, getHistoryFromStorage } = await import(
      '../services/storage/db'
    );

    const base = createGuidedProject({
      title: 'Energía Eólica',
      ideaPrompt: 'Molinos de viento en la costa. Generación limpia.',
      targetDurationSeconds: 12,
      directorProfile: 'educational',
      fps: 29.97,
      populateInitialScenes: true,
    });

    const realFile = new File([new Uint8Array([10, 20, 30])], 'molinos.png', {
      type: 'image/png',
    });

    const projectWithMedia: Project = {
      ...base,
      mediaAssets: [
        {
          ...makeImageAsset('asset-molinos', 'molinos.png', ['molinos', 'viento', 'costa']),
          fileBlob: realFile,
          url: 'blob:http://localhost:3000/ephemeral-molinos',
        },
      ],
    };

    const run = generateGuidedAutoDirectorProposal(projectWithMedia, { nowMs: 1700000400000 });
    const pending = savePendingEdlProposal(projectWithMedia, run);
    const approved = approveEdlProposal(pending, run.proposal.proposedEdl, {
      profile: 'educational',
      targetDurationSeconds: 12,
      nowMs: 1700000401000,
    });
    expect(approved.valid).toBe(true);

    const applied = await applyApprovedEdlWithPersistence(approved.project, {
      nowMs: 1700000402000,
    });
    expect(applied.success).toBe(true);
    expect(applied.rolledBack).toBe(false);
    expect(applied.project.guidedProduction?.lastAppliedEdl?.edlId).toBe(
      run.proposal.proposedEdl.edlId
    );
    expect(applied.project.settings.fpsRational).toEqual({ num: 30000, den: 1001 });
    expect(applied.project.mediaAssets[0].url).toBe('');
    expect(applied.project.mediaAssets[0].fileBlob).toBeInstanceOf(File);
    expect((applied.project.mediaAssets[0].fileBlob as File).name).toBe('molinos.png');

    const storedAfterApply = await getProjectFromStorage(applied.project.id);
    const storedVersions = await getProjectVersions(applied.project.id);
    const storedHistory = await getHistoryFromStorage(applied.project.id);
    expect(storedAfterApply?.guidedProduction?.lastAppliedEdl?.edlId).toBe(
      run.proposal.proposedEdl.edlId
    );
    expect(storedVersions.length).toBeGreaterThanOrEqual(1);
    expect(storedHistory?.past.length).toBeGreaterThanOrEqual(1);

    const rolledBack = await rollbackAppliedEdlWithPersistence(applied.project);
    expect(rolledBack.success).toBe(true);
    expect(rolledBack.project.guidedProduction?.lastAppliedEdl).toBeUndefined();
    expect(rolledBack.project.guidedProduction?.approvedProposal?.edlId).toBe(
      run.proposal.proposedEdl.edlId
    );
    expect(rolledBack.project.mediaAssets[0].fileBlob).toBeInstanceOf(File);
  });
});


