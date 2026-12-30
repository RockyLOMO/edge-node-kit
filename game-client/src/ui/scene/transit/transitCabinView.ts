import type { Game } from '../../../game';
import type { Vec2 } from '../../../core/home/roomNav';
import type { InteractionVoicePort } from '../../../core/interaction/lifecycle';
import { seatNodeFootY } from '../../../core/interaction/seats';
import type { CharacterEquippedBagsView } from '../../../renderers/inventory/bagArt';
import { HOME_INDOOR_PROFILE as profile } from '../../../core/scene/actor/indoorActorProfile';
import { TransitCabinSession, TransitExit, type TransitCabinMap, type TransitSeatProjection } from '../../../core/scene/transit/transitCabin';
import type { WindowCamera } from '../../../core/scene/transit/windowProjection';
import { humanFootprintKindOf } from '../../../core/scene/movement/footsteps';
import { motionOn } from '../../feedback';
import { svgNode } from '../../dom';
import { computeCameraMetrics, stageClientToLogical } from '../../interaction/sceneCamera';
import { actorPoseSnapshot } from '../actor/npcProjection';
import { bindPetCompanionView } from '../actor/petCompanionView';
import { actorSubparts, createHumanActorNode, createPetActorNode, humanActorArtKey, updateHumanArt, updatePetArt, type HumanActorArt } from '../actor/worldActorNode';
import type { EntityInteractionPanel, LanguageMode } from '../interaction/objectActionMenu';
import { FootprintLayer } from '../movement/footprintLayer';
import { SceneRenderer } from '../rendering/sceneRenderer';
import { panelProjectionOf, type SceneRuntime } from '../sceneRuntime';
import { TransitWindows, type TransitWindowSource } from './transitWindows';

interface CabinViewOptions<Stop extends string> {
  readonly map: TransitCabinMap;
  readonly mapId: string;
  readonly actorId: string;
  readonly game: Game;
  readonly readEquippedBags: () => CharacterEquippedBagsView;
  readonly runtime: SceneRuntime;
  readonly panel: EntityInteractionPanel;
  readonly lang: () => LanguageMode;
  readonly voice?: InteractionVoicePort;
  readonly rotation: () => 0 | 90;
  readonly markup: string;
  readonly windows: TransitWindowSource;
  readonly seats: TransitSeatProjection;
  readonly riderArt: (id: string) => HumanActorArt | null;
  readonly crew?: { readonly point: Vec2; readonly art: HumanActorArt };
  readonly isCurrent: () => boolean;
  readonly openDoor: () => Stop | null;
  readonly nextStop: () => Stop | null;
  readonly leave: (stop: Stop) => void;
  readonly announceRequest: (stop: Stop | null) => void;
  readonly requestChanged: (stop: Stop | null) => void;
  readonly onInspect: () => void;
  readonly hint: (en: string, zh: string) => void;
}

/** One room mounted on the host runtime. Only the transport adapter knows routes, fares and time. */
export class TransitCabinView<Stop extends string> {
  readonly svg: SVGSVGElement;
  readonly session: TransitCabinSession;
  readonly exit: TransitExit<Stop>;
  private readonly renderer: SceneRenderer;
  private readonly footprints: FootprintLayer;
  private readonly detach: () => void;
  private readonly offCommit: () => void;
  private readonly seatNodes: readonly SVGGElement[];
  private readonly shown: (string | null)[];
  private readonly bell: SVGGElement;
  private readonly door: SVGRectElement;
  readonly windows: TransitWindows;
  private readonly camera;
  private readonly paintPet?: () => void;
  private lastReservation: number | null = null;
  private lastPlayerArt = '';
  private closed = false;

  constructor(private readonly o: CabinViewOptions<Stop>) {
    const { game, map, actorId, runtime } = o;
    this.camera = computeCameraMetrics(map.width, map.height, {
      cameraAxes: 'fixed', worldMinX: 0, worldMaxX: map.width, worldMinY: 0, worldMaxY: map.height,
      defaultViewW: map.width, viewH: map.height, minViewW: map.width, maxViewW: map.width,
      minViewH: map.height, maxViewH: map.height,
    });
    this.svg = svgNode(o.markup, { 'data-transit-map': o.mapId });
    this.renderer = new SceneRenderer({ svg: this.svg });
    this.detach = runtime.attachRenderer(this.renderer);
    this.footprints = new FootprintLayer(this.renderer.getLayer('ground-fx')!, profile.human.scale);
    this.offCommit = runtime.onCommit(() => this.footprints.commit(performance.now()));
    this.seatNodes = [...this.svg.querySelectorAll<SVGGElement>('[data-transit-seat]')];
    this.shown = map.seats.map(() => null);
    this.bell = this.svg.querySelector<SVGGElement>('.transit-bell')!;
    this.door = this.svg.querySelector<SVGRectElement>('.transit-exit')!;
    this.windows = new TransitWindows(this.svg, o.windows);
    this.exit = new TransitExit(o.openDoor, o.leave);
    this.session = new TransitCabinSession({
      map, mapId: o.mapId, actorId, seats: o.seats, voice: o.voice,
      occupancy: runtime.occupancy, actions: runtime.actions,
      pet: game.content.petDef(game.s.pet.kind)?.id,
      isCurrent: o.isCurrent, onChange: () => this.refreshPlayer(),
    });
    map.seats.forEach(({ x, surfaceY, id }, i) => {
      const root = this.seatNodes[i];
      this.renderer.add({ id: 'chair:' + id, assetId: 'transit.seat', layer: 'y-sorted', x, y: surfaceY,
        visible: true, sortY: surfaceY + 12, neverCull: true }, { root });
    });
    if (o.crew) this.addHuman('crew', o.crew.point, o.crew.art);
    const art = this.playerLook();
    this.addHuman(actorId, map.entry, art);
    this.lastPlayerArt = humanActorArtKey(art, profile);
    if (this.session.companion) {
      const node = createPetActorNode(game.content, game.s.pet, {
        content: game.content, profile, cls: 'room-pet transit-actor', attrs: { 'data-transit-pet': 'true' }, assetKey: 'transit.pet',
      });
      this.paintPet = bindPetCompanionView(node, this.session.companion, motionOn);
      this.renderer.addActor(actorPoseSnapshot({ id: 'pet', kind: 'pet', ...map.companion, facing: 'down', walking: false, scale: profile.pet.scale }),
        { assetId: 'transit.pet', subparts: actorSubparts(node), neverCull: true });
    }
    this.svg.addEventListener('click', this.tap);
    this.svg.addEventListener('keydown', this.tap);
    this.refreshManifest();
    this.syncDoor();
  }

  private playerLook(): HumanActorArt {
    const save = this.o.game.s;
    return { look: { appearance: save.profile.appearance, outfit: save.profile.outfit },
      equippedBags: this.o.readEquippedBags(), seated: this.session.seating.isSeated,
      seatedFacing: this.session.seating.active?.facing };
  }

  private addHuman(id: string, at: Vec2, art: HumanActorArt): void {
    const { game, actorId } = this.o;
    const node = createHumanActorNode(game.content, art, {
      content: game.content, profile, cls: 'room-character transit-actor',
      attrs: id === actorId ? { 'data-transit-player': 'true' } : { 'data-transit-occupant': id },
      assetKey: 'transit.' + id,
    });
    this.renderer.addActor(actorPoseSnapshot({ id, ...at, facing: art.seatedFacing ?? 'down', scale: profile.human.scale,
      poseLocked: art.seated, walking: false }), { assetId: 'transit.' + id, subparts: actorSubparts(node), neverCull: true });
  }

  private refreshPlayer(): void {
    if (this.closed) return;
    const art = this.playerLook();
    const key = humanActorArtKey(art, profile);
    if (key !== this.lastPlayerArt) {
      this.lastPlayerArt = key;
      updateHumanArt(this.renderer, this.o.actorId, this.o.game.content, art, key);
    }
    this.svg.dataset.seated = this.session.seating.active?.spec.id ?? '';
  }

  refreshArt(): void {
    this.refreshPlayer();
    const { game } = this.o;
    if (this.session.companion) updatePetArt(this.renderer, 'pet', game.content, game.s.pet);
  }

  refreshManifest(): void {
    const { actorId, seats, map } = this.o;
    this.lastReservation = this.session.reservedSeat;
    this.seatNodes.forEach((root, i) => {
      const occupant = seats.places[i];
      const last = this.shown[i];
      if (last !== occupant) {
        this.shown[i] = occupant;
        if (last && last !== actorId) this.renderer.remove(last, true);
        if (occupant && occupant !== actorId) {
          const art = this.o.riderArt(occupant);
          const seat = map.seats[i];
          if (art) this.addHuman(occupant, { x: seat.x, y: seatNodeFootY(seat.surfaceY) }, { ...art, seated: true, seatedFacing: seat.facing });
        }
        root.dataset.occupant = occupant ?? '';
      }
      root.setAttribute('aria-disabled', String(seats.occupiedByOther(i, actorId)));
      root.setAttribute('aria-pressed', String(this.lastReservation === i));
    });
  }

  private readonly tap = (e: MouseEvent | KeyboardEvent): void => {
    if (!this.o.isCurrent() || this.closed) return;
    if (e instanceof KeyboardEvent && (e.repeat || (e.key !== 'Enter' && e.key !== ' '))) return;
    e.stopPropagation();
    e.preventDefault();
    const button = (e.target as Element).closest<SVGGElement>('[role="button"]');
    if (!button) {
      if (!(e instanceof MouseEvent)) return;
      const point = stageClientToLogical(e, this.svg.getBoundingClientRect(), this.camera, this.o.rotation());
      if (point) this.session.walk(point);
      return;
    }
    const i = this.seatNodes.indexOf(button);
    const seat = this.o.map.seats[i];
    const active = seat && this.session.seating.active?.spec.id === seat.id;
    const cancel = !!this.exit.requested;
    const en = seat ? (active ? 'Stand up' : 'Sit down') : button === this.bell ? (cancel ? 'Cancel request' : 'Get off next') : 'Get off';
    const zh = seat ? (active ? '起身' : '坐下') : button === this.bell ? (cancel ? '取消按铃' : '下一站下车') : '下车';
    const worldX = seat?.x ?? this.o.map.exit.x;
    const worldY = seat?.surfaceY ?? this.o.map.exit.y;
    this.o.panel.activate({
      targetId: this.o.mapId + ':' + (seat?.id ?? button.classList[0]),
      titleEn: en, titleZh: zh, languageMode: this.o.lang(), worldX, worldY,
      actions: [{ id: seat ? active ? 'stand' : 'sit' : 'use', icon: '', en, zh, onClick: () => {
        this.o.game.audio.click();
        if (seat) {
          this.o.onInspect();
          if (!this.session.choose(i)) this.o.hint('Try another seat.', '换一个座位试试。');
        } else if (button === this.bell) {
          this.exit.toggle(this.o.nextStop());
          this.o.announceRequest(this.exit.requested);
          this.syncDoor();
        } else if (!this.getOff()) this.o.hint('Wait for the doors to open.', '等车停稳开门再下车。');
      } }],
    }, panelProjectionOf(this.camera, 0, 0, { worldX, worldY }));
  };

  getOff(): boolean {
    return this.exit.approach(this.session, this.o.map.exit, true);
  }

  syncDoor(): void {
    const open = !!this.o.openDoor();
    this.svg.dataset.doorOpen = String(open);
    this.door.setAttribute('aria-disabled', String(!open));
    this.bell.setAttribute('aria-pressed', String(!!this.exit.requested));
    this.bell.setAttribute('aria-label', this.exit.requested
      ? 'Stop requested. Tap to cancel 已按铃，点此取消'
      : 'Ring to get off at the next stop 按铃，下一站下车');
    this.svg.dataset.requestedStop = this.exit.requested ?? '';
    this.o.requestChanged(this.exit.requested);
  }

  tick(dtMs: number, camera: WindowCamera | null): void {
    const { actorId, game } = this.o;
    const { walker, companion, seating } = this.session;
    if (this.exit.requested && this.exit.approach(this.session, this.o.map.exit)) this.syncDoor();
    if (this.closed) return;
    this.session.tick(dtMs);
    if (this.closed) return;
    if (this.lastReservation !== this.session.reservedSeat) this.refreshManifest();
    const now = performance.now();
    const { x, y } = walker.pos;
    this.footprints.track({ key: actorId, kind: humanFootprintKindOf(game.s.profile.outfit, game.content),
      x, y, moving: walker.walking, visible: true, attached: seating.isSeated, surface: 'indoor_tile',
      gait: walker.gait, trace: walker.motion.trace }, now);
    this.renderer.updateActor(actorPoseSnapshot({ id: actorId, x, y, walking: walker.walking, facing: walker.facingDir,
      poseLocked: seating.isSeated, scale: profile.human.scale, sortY: seating.active?.sortY, gait: this.footprints.gaitOf(actorId) }));
    if (companion) {
      this.paintPet?.();
      const pet = companion.motion;
      const moving = (pet.frameTravel?.screen ?? 0) > 0.01;
      this.footprints.track({ key: 'pet', kind: game.s.pet.kind, x: pet.x, y: pet.y, moving, visible: true,
        attached: false, surface: 'indoor_tile', actionAnim: companion.animation, gait: pet.jogging ? 'run' : 'walk', trace: pet.trace }, now);
      this.renderer.updateActor(actorPoseSnapshot({ id: 'pet', kind: 'pet', x: pet.x, y: pet.y, walking: moving,
        facing: pet.facingDir, idleFacing: 'down', scale: profile.pet.scale, gait: this.footprints.gaitOf('pet') }));
    }
    if (camera) this.windows.project(camera);
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    this.svg.removeEventListener('click', this.tap);
    this.svg.removeEventListener('keydown', this.tap);
    this.windows.dispose();
    this.session.dispose();
    this.offCommit();
    this.detach();
    this.footprints.clear();
    this.renderer.dispose();
    this.svg.remove();
  }
}
