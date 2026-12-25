import { LIVING_WINDOW } from '../../../src/core/home/room';
import { mirrorImages } from '../../../src/renderers/interactiveObjects/bedroomObjects';
import { resolveLimbPose } from '../../../src/renderers/actor/limbs';
import { renderCharacterSVG } from '../../../src/renderers/actor/character';
import { setDiagnosticIsolationAllowed, withPerformanceIsolation } from '../../../src/ui/scene/platform/performanceIsolation';
import { it, expect } from 'vitest';
import { EMPTY_SLOT_IDS, resolveVisibleOutfit } from '../../../../shared/actor/clothing';
import { freshSave, loadContent } from '../../helpers';
import { renderRoomSVG, renderHomeFridgeInnerSVG, renderHomePlayerAnimInnerSVG } from '../../../src/renderers/home/roomScene';
import { buildWardrobeOrVanityMenu } from '../../../src/activities/home/homeMenus';
import { PerformanceRecorder } from '../../../src/ui/scene/platform/performanceRecorder';
import { SceneRenderStatsCollector, isRenderDiagnosticsEnabled, setRenderDiagnosticsEnabled } from '../../../src/ui/scene/rendering/renderDiagnostics';

const content = loadContent();
const save = freshSave(content);

it('empty layers stay empty above the white base', () => {
  const { dress, top, bottom } = EMPTY_SLOT_IDS;
  expect(resolveVisibleOutfit({ dress, top, bottom })).toMatchObject({ dress, top, bottom });
});

it('opening the fridge changes its drawing with the same inventory', () => {
  const render: (n: number, open: boolean) => string = renderHomeFridgeInnerSVG;
  const open = render(3, true);
  expect(open.includes('data-fridge-door="open"')).toBe(true);
  expect(open.split('data-fridge-door="open"')[1].split('</g>')[0].match(/Q/g)?.length).toBeGreaterThanOrEqual(4);
  expect(render(3, false).includes('data-fridge-door')).toBe(false);
});

it('vanity menu has a portable vector icon', () => {
  const host = { game: { s: save } } as Parameters<typeof buildWardrobeOrVanityMenu>[0];
  const menu = buildWardrobeOrVanityMenu(host, 'table', content.furniture.get('vanity')!, true, false, 20, 30);
  expect(menu.icon).toMatchObject({ svg: expect.stringContaining('<') });
});

it('singing shows a handheld microphone and a disco ball', () => {
  const svg = renderHomePlayerAnimInnerSVG(content, { character: save.profile, action: 'sing', sittingOnSofa: false });
  expect([svg.includes('data-microphone'), svg.includes('data-disco-ball')]).toEqual([true, true]);
});

it('stopping a recording releases temporary diagnostics', () => {
  const recorder = new PerformanceRecorder();
  setRenderDiagnosticsEnabled(false);
  try {
    recorder.start(30, { collector: new SceneRenderStatsCollector('home', 'record-1') });
    recorder.stop();
    expect(isRenderDiagnosticsEnabled()).toBe(false);
  } finally {
    recorder.dispose();
    setRenderDiagnosticsEnabled(false);
  }
});

it('both bodies keep the chosen shorts, with no skirt or second waist over the legs', () => {
  const { dress, top, outerwear } = EMPTY_SLOT_IDS;
  for (const bodyType of ['boy', 'girl'] as const) {
    for (const facing of ['down', 'up', 'right', 'left'] as const) {
      for (const pose of ['stand', 'jump', 'sit'] as const) {
        for (const bottom of [EMPTY_SLOT_IDS.bottom, 'bottom_denim_shorts', 'bottom_denim_shorts_p02']) {
          const look = {
            appearance: { ...save.profile.appearance, bodyType },
            outfit: { ...save.profile.outfit, dress, top, bottom, outerwear },
          };
          const svg = renderCharacterSVG(look, content, { facing, pose, floorSit: pose === 'sit' });
          const shorts = bottom === EMPTY_SLOT_IDS.bottom ? 'base-shorts' : bottom;
          expect(svg.includes('data-base-tank')).toBe(true);
          expect(svg.includes('rig-skirt')).toBe(false);
          if (pose === 'sit') {
            expect(svg.includes('data-seiza=')).toBe(true);
            expect(svg.match(/data-seated-leg=/g)).toHaveLength(2);
          }
          expect(svg.match(/class="layer-garment-hip"/g)).toHaveLength(1);
          expect(svg.includes(`class="layer-garment-hip" data-garment="${shorts}"`)).toBe(true);
          const tubeClass = pose === 'sit' ? 'class="rig-tube"' : 'class="rig-pants"';
          const legs = svg.match(/<[^>]*class="rig-(?:tube|pants)"[^>]*>/g) ?? [];
          expect(legs.filter(el => el.includes(tubeClass) && el.includes(`data-garment="${shorts}"`))).toHaveLength(2);
          if (shorts !== 'base-shorts') expect(svg.includes('base-shorts')).toBe(false);
        }
      }
    }
  }
});

it('retains isolation from earlier frames and releases on replacement of the same map', async () => {
  const recorder = new PerformanceRecorder();
  const collector = new SceneRenderStatsCollector('town', 'session-original');
  setRenderDiagnosticsEnabled(false);
  setDiagnosticIsolationAllowed(true);
  const feed = (i: number) => collector.recordFrameTimed({
    rawIntervalMs: 20, simulationDtMs: 20, frameTimestamp: i * 20, boundary: null,
  }, 1, 1, 1);
  try {
    recorder.start(30, { collector });
    await withPerformanceIsolation({ bus: false }, () => { for (let i = 0; i < 250; i++) feed(i); });
    for (let i = 250; i < 1500; i++) feed(i);
    expect(recorder.getReports()[0]).toMatchObject({ diagnosticOnly: true, sampleCount: 1500 });
    expect(isRenderDiagnosticsEnabled()).toBe(false);
    setRenderDiagnosticsEnabled(true);
    recorder.start(30, { collector });
    recorder.onSessionDisposed('other-session');
    expect(recorder.isRecording).toBe(true);
    recorder.onSessionDisposed(collector.sessionId);
    expect(recorder.isRecording).toBe(false);
    expect(isRenderDiagnosticsEnabled()).toBe(true);
  } finally {
    recorder.dispose();
    setRenderDiagnosticsEnabled(false);
    setDiagnosticIsolationAllowed(false);
  }
});

it('floor sitting folds both feet back, while chair sitting still reaches forward', () => {
  for (const bodyType of ['girl', 'boy'] as const) {
    for (const facing of ['left', 'right'] as const) {
      const pose = { bodyType, facing, pose: 'sit' as const };
      const floor = resolveLimbPose({ ...pose, floorSit: true });
      const chair = resolveLimbPose(pose);
      for (const side of ['left', 'right'] as const) {
        expect(floor.feet[side].sole.x).toBeLessThan(150);
        expect(chair.feet[side].sole.x).toBeGreaterThan(185);
      }
    }
  }
  const input = { content, look: save.profile, playerPose: { x: 50, y: 184 }, mirrorX: 50, mirrorY: 170 };
  expect(mirrorImages({ ...input, floorSit: true }).playerMarkup.match(/data-seiza=/g)).toHaveLength(4);
  expect(mirrorImages(input).playerMarkup.includes('data-seiza')).toBe(false);
});

it('starter TV aligns with sofa, curtain clears bookcase and custom positions stay on the grid', () => {
  const home = save.rooms.find(r => r.roomId.endsWith(':home'))!;
  const tv = home.furniture.find(f => f.instanceId === 'starter_tv_console')!;
  const anchor = (svg: string, id: string) => {
    const left = svg.split('data-id="' + id + '"')[1].match(/transform="translate\(([-.\d]+)/)![1];
    return Number(left);
  };
  const svg = renderRoomSVG(content, home, { liveSim: true });
  const width = (id: string) => content.furniture.get(id)!.artW;
  expect(anchor(svg, 'starter_tv_console') + width('tv_console') / 2).toBe(anchor(svg, 'welcome_sofa') + width('sofa') / 2);
  expect(LIVING_WINDOW.x + LIVING_WINDOW.w + 14).toBeLessThan(anchor(svg, 'welcome_bookshelf'));
  expect(tv.x).toBe(1);
  const custom = { ...home, furniture: home.furniture.map(p => p === tv ? { ...tv, x: 9 } : p) };
  expect(anchor(renderRoomSVG(content, custom, { liveSim: true }), tv.instanceId)).toBe(400 - width('tv_console') / 2);
});
