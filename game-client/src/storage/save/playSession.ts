import type { KitchenSubmitCommand } from '../kitchenGateway';
import { KitchenPlan, kitchenAccessId } from './kitchenPlan';
import { handSlotsAfterSceneItemTransfer } from '../../../../shared/inventory/inventory';
import { roomKey } from '../../core/home/room';
import { defaultBedroomItems } from '../../core/interaction/location';
import { ApiError, NetworkError, type ApiClient } from '../../auth/api';
import { applyAction } from '../../core/rules';
import { validPieceProjection } from '../../core/interaction/fashionPieces';
import { validStudioDraft } from '../../core/interaction/fashionSteps';
import type { Content } from '../../core/content';
import { RuleError, type Action, type AlbumRecord, type SaveData, type SceneId } from '../../core/types';
import { DEVICE_HEARTBEAT_MS } from '../../../../shared/protocol';
import type { EconomyProjectionDto, GetCharacterChangesResult, OpenCharacterResult, PlayActionEnvelope,
  PlayDomainDeltaDto, PlayViewDto, TransitionResult } from '../../../../shared/protocol';
import { PLAY_MAP_IDS } from '../../../../shared/save/playProtocol';
import { asEquipment, draftFor, policyFor } from './actionPolicy';
import { encodedBytes, PendingActions, type ActionResult, type PendingAction } from './pendingActions';
import { SyncPump, type Connection } from './syncPump';

export type PageState = 'notLoaded' | 'ready' | 'failed';
type Hooks = {
  changed: (model: SaveData, action?: Action['type']) => void;
  status: (state: Connection) => void;
  verify: () => Promise<boolean>;
  rejected: (reason?: string) => void;
};

const object = (input: unknown): input is Record<string, unknown> => !!input && typeof input === 'object' && !Array.isArray(input);
const projectionError = () => new ApiError('PROTOCOL_OUTDATED', 409, '请更新游戏后重新进入小镇。');

/** Receipts carry either the two checkpoint fields together or neither. A plain new character may have no draft yet. */
function validDraftFields(draft: unknown, revision: unknown, receipt = false): boolean {
  if (revision === undefined && draft === undefined) return true;
  if (receipt && (revision === undefined || draft === undefined)) return false;
  if (revision === undefined) return draft === null;
  return typeof revision === 'number' && Number.isSafeInteger(revision) && revision >= 0 &&
    (draft == null || validStudioDraft(draft, revision));
}

/** 只校验当前视图所需的数据，不补旧档默认值或回写未下载的域。 */
export function readModel(view: PlayViewDto, id: string, map: SceneId, version: number): SaveData {
  if (view?.characterId !== id || view.mapId !== map || !PLAY_MAP_IDS.includes(map) ||
      !Number.isSafeInteger(version) || version < 1 ||
      ![view.profile, view.inventory, view.progress, view.pet, view.npcs, view.settings].every(object) ||
      view.profile.characterId !== id || view.inventory.characterId !== id || !Array.isArray(view.quests) ||
      !Array.isArray(view.progress.unlocks) || !object(view.profile.outfit) || !object(view.profile.appearance) ||
      !Array.isArray(view.inventory.ownedItems) || !Array.isArray(view.inventory.furniture) ||
      (view.inventory.fashionPieces !== undefined && !validPieceProjection(view.inventory.fashionPieces, id)) ||
      ((map === 'home' || map === 'bakery') && !view.rooms?.some(room => room.roomId === id + ':' + map)) ||
      (map === 'garden' && !object(view.garden)) || (map === 'english' && !object(view.learning))) throw projectionError();
  if (view.album && (!Array.isArray(view.album.items) || view.album.items.some(photo => photo.characterId !== id))) throw projectionError();
  if (!validDraftFields(view.inventory.fashionDraft, view.inventory.fashionDraftRevision)) throw projectionError();
  const album = view.album?.items.map(photo => ({ ...photo, svg: '' })).sort((a, b) => a.createdAt - b.createdAt) ?? [];
  return {
    profile: { ...view.profile, lastScene: map, revision: version },
    progress: view.progress, inventory: view.inventory, pet: view.pet, npcs: view.npcs,
    settings: view.settings, quests: view.quests, rooms: view.rooms ?? [], album, garden: view.garden,
    // 日常地图只下发学习摘要。给本地预演独立的最近记录列表，保留英语屋的完整投影。
    learning: { characterId: id, skills: {}, levels: {}, streaks: {}, recent: [], ...view.learning },
  } as unknown as SaveData;
}

/** 已有纯规则会原地修改输入。只隔离当前意图及任务结算能触及的分支，图片、其它地图和大件库存保持原引用。 */
function preview(base: SaveData, action: Action, content: Content, now: number): SaveData {
  const policy = policyFor(action);
  const inventory = policy.domain === 'inventory' || action.type === 'setOutfit' || action.type === 'setSceneItems' ||
    action.type === 'applyEconomyProjection' || action.type === 'recommendHome' || action.type === 'undoRecommendedHome' ||
    action.type === 'place' || action.type === 'storeFurniture' || action.type === 'applyLayout';
  const changesRooms = policy.domain === 'rooms' || policy.domain === 'album' || policy.domain === 'pet' ||
    action.type === 'setOutfit' || action.type === 'applyEconomyProjection';
  const next: SaveData = {
    ...base, profile: structuredClone(base.profile), progress: structuredClone(base.progress), quests: structuredClone(base.quests),
    npcs: structuredClone(base.npcs), pet: structuredClone(base.pet), settings: { ...base.settings },
    learning: structuredClone(base.learning), inventory: inventory ? structuredClone(base.inventory) : { ...base.inventory },
    rooms: changesRooms ? structuredClone(base.rooms) : base.rooms, album: policy.domain === 'album' ? [...base.album] : base.album,
    garden: policy.domain === 'garden' ? structuredClone(base.garden) : base.garden,
  };
  if (action.type === 'setSceneItems') {
    const patch = action;
    const room = base.rooms.find(r => r.roomId === roomKey(base.profile.characterId, patch.room));
    const hands = base.inventory.physical?.hands;
    const baseItems = room?.sceneItems?.length
      ? room.sceneItems
      : room?.roomId.endsWith(':home')
        ? defaultBedroomItems()
        : null;
    if (!baseItems || !hands) throw new RuleError('MAP_NOT_READY');
    const updates = new Map(action.items.map(item => [item.instanceId, item]));
    const items = baseItems.map(item => updates.get(item.instanceId) ?? item);
    action = { ...patch, items, hands: handSlotsAfterSceneItemTransfer(hands, items) };
  }
  applyAction(next, action, content, { now, journal: [], preview: true });
  return next;
}

export class PlaySession {
  readonly id: string;
  readonly sessionId: string;
  readonly writerEpoch: number;
  readonly dataEpoch: number;
  readonly queue = new PendingActions();
  readonly kitchen = new KitchenPlan();
  readonly pump: SyncPump;
  private readonly api: ApiClient;
  private readonly hooks: Hooks;
  private readonly content: Content;
  private active = true;
  private projection: PlayViewDto;
  private confirmed: SaveData;
  private visible: SaveData;
  private generation = 0;
  private pageJob?: Promise<void>;
  private albumRequest = 0;
  private readonly subscriptions = new Set<() => void>();
  private protectedExit = false;
  private blockedHint = false;
  private pendingTransition = false;
  private readonly uncertainTransactions = new Set<string>();
  private readonly domainVersions = new Map<string, number>();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatBusy = false;
  albumState: PageState = 'notLoaded';
  albumCursor?: string;

  constructor(id: string, opened: OpenCharacterResult, api: ApiClient, content: Content, hooks: Hooks) {
    this.id = id;
    this.api = api;
    this.hooks = hooks;
    this.content = content;
    this.sessionId = opened.sessionId;
    this.writerEpoch = opened.writerEpoch;
    this.dataEpoch = opened.dataEpoch;
    this.projection = opened.view;
    this.visible = this.confirmed = readModel(opened.view, id, opened.mapId, opened.version);
    if (opened.view.album) {
      this.albumState = 'ready';
      this.albumCursor = opened.view.album.nextCursor ?? undefined;
    }
    this.pump = new SyncPump(this.queue, {
      verify: async () => {
        if (!await this.hooks.verify()) throw new NetworkError();
        if (!this.active) throw new NetworkError();
        const current = await api.changes(id, this.version);
        this.check(current);
      },
      hasTransactions: () => this.uncertainTransactions.size > 0,
      reconcileTransactions: () => this.reconcileTransactions(),
      transactionsRefreshed: () => this.uncertainTransactions.clear(),
      query: async ids => {
        const result = await api.queryReceipts(id, ids);
        this.check(result);
        return result.receipts.map(r => ({
          opId: r.id, reason: r.reason,
          status: r.status === 'not_found' ? 'missing' : r.status === 'cancelled' ? 'rejected' : r.status,
        }));
      },
      refresh: () => this.refresh(),
      send: entries => this.send(entries),
      headerBytes: () => encodedBytes({ ...this.authority(), batchId: '0'.repeat(36), actions: [] }),
      settled: async (removed, results) => {
        for (const entry of removed) {
          if (entry.kitchen && results.some(item => item.opId === entry.wire.opId && item.status === 'applied'))
            this.kitchen.settle(entry, this.confirmed);
        }
        await this.replay();
        this.changed();
        const failure = results.find(result => result.status === 'rejected');
        if (failure && this.active) hooks.rejected(failure.reason);
      },
      changed: state => { this.changed(); hooks.status(state); },
    });
    if (typeof window !== 'undefined') {
      window.addEventListener('online', this.wake);
      window.addEventListener('offline', this.offline);
      window.addEventListener('pagehide', this.onPageHide);
      window.addEventListener('pageshow', this.wake);
      document.addEventListener('visibilitychange', this.visibility);
      this.heartbeatTimer = setInterval(this.heartbeat, DEVICE_HEARTBEAT_MS);
    }
  }

  get model(): SaveData { return this.visible; }
  /** Read only the server projection when presenting a completed story, never a queued preview. */
  get confirmedProgress(): Readonly<SaveData['progress']> { return this.confirmed.progress; }
  get version(): number { return this.confirmed.profile.revision; }
  get mapId(): SceneId { return this.projection.mapId; }
  get writable(): boolean { return this.active && !this.pump.frozen && !this.pendingTransition; }
  get online(): boolean { return this.writable && this.pump.connection === 'online'; }
  get pending(): boolean { return this.pump.busy || this.pendingTransition; }
  get current(): boolean { return this.active; }

  authority() {
    return { sessionId: this.sessionId, writerEpoch: this.writerEpoch, dataEpoch: this.dataEpoch, version: this.version };
  }

  headers(): Record<string, string> {
    return { 'x-play-session': this.sessionId, 'x-writer-epoch': String(this.writerEpoch), 'x-data-epoch': String(this.dataEpoch) };
  }

  subscribe(fn: () => void): () => void {
    this.subscriptions.add(fn);
    return () => this.subscriptions.delete(fn);
  }

  private readonly leave = (event: BeforeUnloadEvent): void => {
    if (this.pending) { event.preventDefault(); event.returnValue = true; }
  };
  private readonly wake = () => this.pump.resume();
  private readonly offline = () => this.pump.offline();
  private readonly suspend = () => this.pump.suspend();
  private readonly onPageHide = (event: PageTransitionEvent): void => {
    this.suspend();
    if (!event.persisted && this.active && !this.pump.frozen && !this.pending) {
      this.api.closeCharacterKeepalive(this.id, { sessionId: this.sessionId, writerEpoch: this.writerEpoch });
    }
  };
  private readonly heartbeat = (): void => {
    if (!this.active || this.heartbeatBusy || this.pump.frozen || this.pump.connection !== 'online' || this.pending) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    this.heartbeatBusy = true;
    void this.api.changes(this.id, this.version)
      .then(result => {
        if (!this.active || this.pump.frozen) return;
        this.check(result);
        if (result.mapId === this.mapId && result.changed.length) {
          this.patch(result.version, result.changed);
          return this.replay();
        }
        return undefined;
      })
      .catch(error => {
        if (!this.active || this.pump.frozen) return;
        if (error instanceof ApiError && ([401, 403].includes(error.status) ||
            ['WRITER_EPOCH_STALE', 'DATA_EPOCH_STALE', 'CHARACTER_KICKED', 'SESSION_REVOKED'].includes(error.code))) {
          this.pump.freeze(error.status === 401 ? 'expired' : 'revoked');
        }
      })
      .finally(() => { this.heartbeatBusy = false; });
  };
  private readonly visibility = () => document.hidden ? this.suspend() : this.wake();
  private changed(): void {
    if (!this.active) return;
    if (this.pending !== this.protectedExit && typeof window !== 'undefined') {
      this.protectedExit = this.pending;
      if (this.pending) window.addEventListener('beforeunload', this.leave);
      else window.removeEventListener('beforeunload', this.leave);
    }
    if (!this.queue.full) this.blockedHint = false;
    for (const notify of [...this.subscriptions]) notify();
  }

  private check(res: { dataEpoch: number; characterId?: string; deleted?: boolean; mapId?: SceneId }): void {
    if (!this.active || res.deleted || (res.characterId !== undefined && res.characterId !== this.id) || res.dataEpoch !== this.dataEpoch)
      throw new ApiError('DATA_EPOCH_STALE', 409, '角色已更新，请重新进入。');
    if (res.mapId && res.mapId !== this.mapId && !this.pendingTransition)
      throw new ApiError('WRITER_EPOCH_STALE', 409, '角色已在其他页面打开。');
  }

  private patch(version: number, domains: PlayDomainDeltaDto[]): void {
    if (!this.active || version < this.version) return;
    let albumChanged = false;
    let next = this.projection;
    const versions = new Map(this.domainVersions);
    for (const part of domains) {
      if (part.version <= (versions.get(part.domainKey) ?? -1)) continue;
      if (part.mapId !== '*' && part.mapId !== this.mapId && part.domainKey !== 'album') continue;
      if (part.domainKey === 'album' && part.view.album) albumChanged = true;
      if (part.view.characterId !== undefined && part.view.characterId !== this.id) throw projectionError();
      if (part.view.mapId !== undefined && part.view.mapId !== this.mapId) throw projectionError();
      versions.set(part.domainKey, part.version);
      next = { ...next, ...part.view };
    }
    if (next === this.projection && version === this.version) return;
    const model = readModel(next, this.id, this.mapId, version);
    if (!albumChanged) model.album = this.confirmed.album;
    else if (next.album) {
      this.albumRequest++;
      this.pageJob = undefined;
      this.albumState = 'ready';
      this.albumCursor = next.album.nextCursor ?? undefined;
    }
    this.confirmed = model;
    this.projection = next;
    for (const [key, revision] of versions) this.domainVersions.set(key, revision);
  }

  /** 已发的扣款、领取、在线意图必须先查原编号。未到达的请求只有被服务端明确取消后才能重新确认。 */
  private async reconcileTransactions(): Promise<void> {
    if (!this.uncertainTransactions.size) return;
    const ids = [...this.uncertainTransactions];
    const state = await this.api.queryReceipts(this.id, ids);
    this.check(state);
    for (const id of ids) {
      const receipt = state.receipts.find(r => r.id === id);
      if (!receipt || receipt.status === 'pending') throw new NetworkError();
      if (receipt.status === 'not_found') {
        const result = await this.api.cancelReceipt(this.id, { id, sessionId: this.sessionId, writerEpoch: this.writerEpoch });
        if (!this.active || result.id !== id || (!result.cancelled && !result.alreadyExecuted)) throw new NetworkError();
        if (result.alreadyExecuted && result.receipt?.status === 'pending') throw new NetworkError();
      }
      // 回执终态与角色变化均已读到才释放离开保护。刷新若失败，下次恢复仍查同一编号。
    }
  }

  transaction<T>(id: string, request: () => Promise<T>): Promise<T> {
    return this.pump.exclusive(async () => {
      if (!this.writable || this.uncertainTransactions.size) throw new NetworkError();
      try { return await request(); }
      catch (error) {
        if (this.active && (!(error instanceof ApiError) || error.status >= 500 || [408, 429].includes(error.status))) {
          this.uncertainTransactions.add(id);
          this.changed();
        }
        throw error;
      }
    });
  }

  private async refresh(): Promise<void> {
    const before = this.version;
    const result: GetCharacterChangesResult = await this.api.changes(this.id, before);
    this.check(result);
    if (result.mapId !== this.mapId) return;
    this.patch(result.version, result.changed);
    if (before !== this.version && !this.queue.actions.some(entry => entry.uncertain)) await this.replay();
  }

  private async send(entries: readonly PendingAction[]): Promise<readonly ActionResult[]> {
    if (!this.active || this.pump.frozen) throw new NetworkError();
    const entry = entries[0];
    const opId = entry.wire.opId;
    if (entry.kitchen && !this.kitchen.accessId) {
      // 离线首次打开厨房时没有票据。恢复后先用独立稳定编号获取，再按原顺序发送托盘操作。
      const commandId = 'access_' + opId;
      const issued = await this.api.postEconomyCommand(this.id, {
        commandId, expectedServerRevision: this.version, operationId: null,
        command: { kind: 'kitchen_access', op: 'enter', mapId: 'home' },
      });
      const accessId = kitchenAccessId(issued.detail);
      if (issued.commandId !== commandId || !accessId || !await this.acceptEconomy(issued.projection, false)) throw new NetworkError();
      this.kitchen.accessId = accessId;
    }
    const command = entry.kitchen ? this.kitchen.command(entry.kitchen, this.kitchen.accessId!) : asEquipment(entry.action);
    if (command) {
      const expectedServerRevision = this.version;
      const result = await this.api.postEconomyCommand(this.id, { commandId: opId, command, expectedServerRevision, operationId: null });
      if (!this.active || result.commandId !== opId) throw new NetworkError();
      if (!await this.acceptEconomy(result.projection, false)) throw new NetworkError();
      return [{ opId, status: 'applied' }];
    }
    const actions = entries.map(item => item.wire) as PlayActionEnvelope[];
    if (entry.blob) {
      const sha = await crypto.subtle.digest('SHA-256', await entry.blob.arrayBuffer());
      const hash = [...new Uint8Array(sha)].map(b => b.toString(16).padStart(2, '0')).join('');
      if (!this.active) throw new NetworkError();
      const ref = await this.api.putPhoto(this.id, hash, entry.blob);
      if (!this.active || hash !== ref.sha256 || ref.bytes !== entry.blob.size) throw new NetworkError();
      const photo = entry.action.photo as Record<string, unknown>;
      actions[0] = { ...actions[0], action: { type: 'savePhoto', photo: { ...photo, pngRef: ref } } } as unknown as PlayActionEnvelope;
    }
    const result = await this.api.sendActions(this.id, { ...this.authority(), batchId: crypto.randomUUID(), actions });
    this.check(result);
    this.check(result.delta);
    if (result.delta.version !== result.version || !Array.isArray(result.results)) throw new NetworkError();
    this.patch(result.version, result.delta.domains);
    return result.results;
  }

  /** 上一代响应绝不写回；尚未确认的意图只重算规则，不播放声音或再次发奖。 */
  private async replay(): Promise<void> {
    const replay = ++this.generation;
    let model = this.confirmed;
    let start = performance.now();
    for (const entry of this.queue.actions) {
      try {
        if (entry.kitchen) model = this.kitchen.preview(model, entry.kitchen, entry.wire.opId, entry.queuedAt);
        else if (entry.preview) model = preview(model, entry.preview, this.content, entry.queuedAt);
      } catch (error) {
        if (!(error instanceof RuleError)) throw error;
        // 已发送请求以服务端回执为准。尚未送达的意图仍由服务端复核，不用本地试算冒充拒绝。
      }
      if (performance.now() - start > 4) {
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        if (!this.active || replay !== this.generation) return;
        start = performance.now();
      }
    }
    if (!this.active || replay !== this.generation) return;
    this.visible = model;
    this.hooks.changed(model);
  }

  get waitingCook(): boolean {
    return this.queue.actions.some(entry => entry.kitchen?.step.kind === 'cook_recipe');
  }

  queueKitchenStep(input: KitchenSubmitCommand): boolean {
    if (!this.writable || this.mapId !== 'home' || this.waitingCook) return false;
    const draft = this.kitchen.draft(input);
    const now = Date.now();
    const entry = this.queue.add(this.mapId, draft, wire => {
      this.visible = this.kitchen.preview(this.visible, draft.kitchen!, wire.opId, now);
    }, now);
    if (!entry) {
      if (!this.blockedHint) this.hooks.rejected('limit_exceeded');
      this.blockedHint = true;
      return false;
    }
    this.hooks.changed(this.visible);
    this.changed();
    this.pump.added();
    return true;
  }

  async submit(input: Action): Promise<boolean> {
    if (!this.writable) return false;
    const policy = policyFor(input);
    const draft = draftFor(input, this.visible);
    if (draft.preview?.type === 'setSceneItems' && !draft.preview.items.length) return true;
    if (policy.mode === 'online') {
      if (!this.online) { this.hooks.rejected('requires_network'); return false; }
      const opId = crypto.randomUUID();
      return this.transaction(opId, async () => {
        if (!this.writable) return false;
        const action = { opId, mapId: this.mapId, sequence: this.queue.reserveSequence(), dependsOn: [], action: draft.action } as PlayActionEnvelope;
        const result = await this.api.sendActions(this.id, { ...this.authority(), batchId: crypto.randomUUID(), actions: [action] });
        this.check(result);
        this.patch(result.version, result.delta.domains);
        await this.replay();
        return result.results.some(r => r.opId === opId && r.status === 'applied');
      });
    }
    const entry = this.queue.add(this.mapId, draft, () => {
      this.visible = preview(this.visible, draft.preview!, this.content, Date.now());
    });
    if (!entry) {
      if (!this.blockedHint) this.hooks.rejected('limit_exceeded');
      this.blockedHint = true;
      return false;
    }
    this.hooks.changed(this.visible, input.type);
    this.changed();
    this.pump.added();
    return true;
  }

  async acceptEconomy(projection: EconomyProjectionDto, notify = true): Promise<boolean> {
    if (!this.active || this.pump.frozen || !Number.isSafeInteger(projection.serverRevision)) return false;
    if (projection.serverRevision < this.version) return true;
    if (projection.fashionPieces !== undefined && !validPieceProjection(projection.fashionPieces, this.id)) return false;
    if (!validDraftFields(projection.fashionDraft, projection.fashionDraftRevision, true)) return false;
    if (projection.fashionDraftRevision !== undefined &&
        projection.fashionDraftRevision < (this.confirmed.inventory.fashionDraftRevision ?? 0)) return false;
    const next = preview(this.confirmed, { type: 'applyEconomyProjection', projection }, this.content, Date.now());
    next.profile.revision = projection.serverRevision;
    this.confirmed = next;
    this.projection = { ...this.projection, profile: next.profile, inventory: next.inventory, npcs: next.npcs } as unknown as PlayViewDto;
    if (notify) await this.replay();
    return this.active;
  }

  async loadAlbum(more = false): Promise<void> {
    if (this.pageJob) return this.pageJob;
    if (!this.active || this.albumState === 'ready' && (!more || !this.albumCursor)) return;
    const request = ++this.albumRequest;
    this.pageJob = (async () => {
      try {
        const page = await this.api.album(this.id, more ? this.albumCursor : undefined);
        if (!this.active || request !== this.albumRequest) return;
        if (page.characterId !== this.id || !Array.isArray(page.items) || page.items.length > 50) throw projectionError();
        const photos = new Map(this.confirmed.album.map(photo => [photo.photoId, photo]));
        for (const photo of page.items) {
          if (photo.characterId !== this.id) throw projectionError();
          photos.set(photo.photoId, { ...photo, svg: '' } as unknown as AlbumRecord);
        }
        this.confirmed = { ...this.confirmed, album: [...photos.values()].sort((a, b) => a.createdAt - b.createdAt) };
        this.albumCursor = page.nextCursor ?? undefined;
        this.albumState = 'ready';
        await this.replay();
      } catch { if (this.active && request === this.albumRequest) this.albumState = 'failed'; }
    })().finally(() => { if (request === this.albumRequest) this.pageJob = undefined; });
    return this.pageJob;
  }

  lockTransition(lock: boolean): void { this.pendingTransition = lock; this.changed(); }
  enter(result: TransitionResult): void {
    if (!this.active || !result.applied || result.fromMapId !== this.mapId || result.dataEpoch !== this.dataEpoch ||
        result.version < this.version || this.queue.size) throw projectionError();
    const next = readModel(result.view, this.id, result.mapId, result.version);
    this.generation++;
    this.visible = this.confirmed = next;
    this.projection = result.view;
    this.domainVersions.clear();
    this.kitchen.clear();
    this.albumRequest++;
    this.pageJob = undefined;
    this.albumState = result.view.album ? 'ready' : 'notLoaded';
    this.albumCursor = result.view.album?.nextCursor ?? undefined;
    this.lockTransition(false);
  }

  dispose(): void {
    this.active = false;
    this.generation++;
    this.pump.dispose();
    this.subscriptions.clear();
    this.kitchen.clear();
    this.uncertainTransactions.clear();
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', this.wake);
      window.removeEventListener('offline', this.offline);
      window.removeEventListener('pagehide', this.onPageHide);
      window.removeEventListener('pageshow', this.wake);
      window.removeEventListener('beforeunload', this.leave);
      document.removeEventListener('visibilitychange', this.visibility);
    }
  }
}
