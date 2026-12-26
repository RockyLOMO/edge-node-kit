import { PLAY_ACTION_FIELDS } from '../../../../shared/save/playProtocol';
import { isProgressIntentType, validateProgressIntent } from '../../../../shared/save/progressIntents';
import type { EconomyCommandPayload } from '../../../../shared/protocol';
import { roomKey } from '../../core/home/room';
import { defaultBedroomItems } from '../../core/interaction/location';
import type { Action, SaveData } from '../../core/types';
import { RuleError } from '../../core/types';
import { makeId } from '../../core/rng';
import type { ActionDraft, Intent } from './pendingActions';

interface Policy {
  mode: 'queue' | 'online' | 'server' | 'equipment';
  domain: 'profile' | 'rooms' | 'pet' | 'settings' | 'inventory' | 'progress' | 'garden' | 'album' | 'learning';
  fields: readonly string[];
  merge?: boolean;
  urgent?: boolean;
}
const policy = (domain: Policy['domain'], fields = '', mode: Policy['mode'] = 'queue', merge = false, urgent = false): Policy =>
  ({ mode, domain, fields: fields ? fields.split(' ') : [], merge, urgent });
const absolute = (domain: Policy['domain'], fields: string) => policy(domain, fields, 'queue', true);
const object = (fields = '', merge = false) => policy('rooms', fields, 'queue', merge, true);
const fact = (fields = '') => policy('progress', fields);
const item = (fields: string) => policy('inventory', fields, 'equipment');
const server = policy('inventory', '', 'server');
const online = (fields: string) => policy('inventory', fields, 'online');

/** 可提交字段由意图决定。纯展示不进 Game.do，服务端产生的结果及专用事务不走普通批量接口。 */
export const ACTION_POLICY = {
  setOutfit: absolute('profile', 'subject outfit'), setRoomTheme: absolute('rooms', 'room themeId'),
  setAmbience: absolute('rooms', 'room time weather'), setPetSpot: absolute('rooms', 'spot'),
  renamePet: absolute('pet', 'name'), setSettings: absolute('settings', 'patch'),
  setNickname: absolute('profile', 'nickname'), setCurtains: absolute('rooms', 'room open'),
  setZoneTheme: absolute('rooms', 'room zone themeId'), setZoneState: absolute('rooms', 'room zone patch'),
  setSelectedRecipeKey: absolute('inventory', 'recipeKey'), kitchenWorkPreference: absolute('inventory', 'workId name hidden'),
  place: object('room instanceId x y rotation z', true), storeFurniture: object('room instanceId'),
  setFurnitureState: object('room instanceId state'), saveLayout: object('room name layoutId'),
  recommendHome: object(), undoRecommendedHome: object('previous'), applyLayout: object('room layoutId'),
  deleteLayout: object('room layoutId'), petAccessory: policy('pet', 'itemId'),
  savePreset: policy('inventory', 'name outfit presetId'), deletePreset: policy('inventory', 'presetId'),
  saveFashionDraft: policy('inventory', 'draft expectedRevision'),
  saveCustomRecipe: policy('inventory', 'recipe', 'queue', false, true), deleteCustomRecipe: policy('inventory', 'id'),
  setSceneItems: object('room'), updateSceneItemState: object('room instanceId state'),
  savePhoto: policy('album', 'photo'), deletePhoto: policy('album', 'photoId'), setPhotoFrame: object('room instanceId frame photoId'),
  completeActivity: fact('questId stepIndex mode values'), event: fact('event'), startQuest: fact('templateId seed doneSteps'),
  skipQuest: fact('questId'), skipQuestStep: fact('questId'), rotateWishes: fact(), petAction: policy('pet', 'action practice'),
  learning: policy('learning', 'skillIds outcome label'), activityEvidence: policy('learning', 'evidence'), questHint: fact('questId'),
  englishSet: fact('topic mode independent'), shopHelp: policy('progress', 'round answer outcome', 'online'), setMasteryControl: fact('op dimension maxLevel'),
  finishTutorial: fact(), recordDifficulty: fact('dimension attempt'), markStarPhoneWelcomed: fact(),
  markFirstUseGuideDone: fact('guideId'), gardenPlant: policy('garden', 'plot flower'), gardenCare: policy('garden', 'plot'),
  gardenHarvest: policy('garden', 'plot', 'online'), gardenBouquet: policy('garden', 'orderId tier used outcome skillIds', 'online'),
  cookHomeDish: server, consumeTreat: server,
  equipBag: item('bagId slot allowedSourceLocations'), moveBag: item('bagId location'),
  equipHandheld: item('itemId slot'), unequipHandheld: item('slot itemId'), swapHandItem: item('fromSlot'),
  transferInventory: item('source target expectedRevision items'), consumePhysicalItem: server,
  umbrella: policy('inventory', 'action slot'),
  startWalkInOrder: policy('progress', 'order', 'online'), advanceWalkInOrder: fact('orderId completedSteps phase'),
  serveWalkInOrder: online('orderId items math'), cancelWalkInOrder: fact('orderId'),
  orderServed: online('orderId source recipe toppings math tier'), localOrder: online('orderId tier outcome skillIds'),
  orderBonus: online('key outcome'), checkoutWork: server, claimWelcomeFurniture: online(''), buy: online('kind id'),
  checkoutPurchase: server, claimDailyPocketMoney: server, exchangeWallet: server, piggyDeposit: server,
  piggyWithdraw: server, piggyTransferReceipt: server, bankExchange: server, equipWallet: policy('inventory', 'tier'),
  messageRead: fact('messageId guideStepKey'), visit: server, setAppearance: policy('profile', 'appearance', 'online'), applyBeautyService: server,
  applyNpcBeauty: server, applyEconomyProjection: server,
} satisfies Record<Action['type'], Policy>;

export function policyFor(action: Action): Policy {
  if (!action || !Object.hasOwn(ACTION_POLICY, action.type)) throw new RuleError('UNKNOWN_ACTION');
  return ACTION_POLICY[action.type];
}

const equipmentKind = {
  equipBag: 'equip_bag', moveBag: 'move_bag', equipHandheld: 'equip_handheld', unequipHandheld: 'unequip_handheld',
  swapHandItem: 'swap_hand_slot', transferInventory: 'inventory_transfer',
} satisfies Partial<Record<Action['type'], EconomyCommandPayload['kind']>>;

export function asEquipment(action: Intent): EconomyCommandPayload | undefined {
  if (!Object.hasOwn(equipmentKind, action.type)) return undefined;
  const { type, ...params } = action;
  const kind = equipmentKind[type as keyof typeof equipmentKind];
  return { ...params, kind } as EconomyCommandPayload;
}

function keysFor(action: Action, policy: Policy): string[] {
  switch (action.type) {
    case 'transferInventory': return [action.source, action.target].map(endpoint => endpoint.kind === 'bag'
      ? 'bag:' + endpoint.bagId : 'container:' + JSON.stringify(endpoint)).concat(action.items.map(i => 'stack:' + i.stackId));
    case 'equipBag': case 'moveBag': return ['bag:' + action.bagId, 'hands'];
    case 'equipHandheld': case 'unequipHandheld': case 'swapHandItem': case 'umbrella': return ['hands'];
    case 'savePhoto': return ['photo:' + action.photo.photoId];
    case 'deletePhoto': return ['photo:' + action.photoId];
    case 'setPhotoFrame': return ['frame:' + action.instanceId + ':' + action.frame, ...(action.photoId ? ['photo:' + action.photoId] : [])];
    case 'setSettings': return Object.keys(action.patch).sort().map(k => 'settings:' + k);
    case 'setZoneState': return Object.keys(action.patch).sort().map(k => 'zone:' + action.zone + ':' + k);
    case 'setOutfit': return ['outfit:' + action.subject];
    case 'saveFashionDraft': return ['fashionDraft'];
    case 'setSceneItems': return []; // 由下方变更实例及其来源、目的地决定
    case 'startWalkInOrder': case 'advanceWalkInOrder': case 'serveWalkInOrder': case 'cancelWalkInOrder':
      return ['walkInOrder'];
    default:
      if ('instanceId' in action) return ['object:' + action.instanceId];
      if ('plot' in action) return ['plot:' + action.plot];
      if ('questId' in action) return ['quest:' + action.questId];
      if ('layoutId' in action) return ['layout:' + action.layoutId];
      if ('presetId' in action) return ['preset:' + action.presetId];
      if ('workId' in action) return ['work:' + action.workId];
      if ('room' in action) return [action.type + ':' + action.room + ('zone' in action ? ':' + action.zone : '')];
      return policy.merge ? [action.type] : [];
  }
}

export function draftFor(source: Action, view: SaveData): ActionDraft {
  const policy = policyFor(source);
  if (policy.mode === 'server') throw new RuleError('SERVER_ONLY');
  if (policy.mode !== 'equipment' && !Object.hasOwn(PLAY_ACTION_FIELDS, source.type)) throw new RuleError('UNKNOWN_ACTION');
  const preview = structuredClone(source);
  if (preview.type === 'savePhoto') preview.photo.photoId ??= makeId('p');
  if (preview.type === 'saveLayout') preview.layoutId ??= makeId('layout');
  if (preview.type === 'savePreset') preview.presetId ??= makeId('preset');
  const action: Intent = { type: preview.type };
  for (const name of policy.fields) if (Object.hasOwn(preview, name)) action[name] = Reflect.get(preview, name);
  let blob: Blob | undefined;
  const keys = keysFor(preview, policy);
  if (preview.type === 'savePhoto') {
    const { png, ...photo } = preview.photo;
    blob = png;
    action.photo = photo;
  } else if (preview.type === 'setSceneItems') {
    const room = view.rooms.find(r => r.roomId === roomKey(view.profile.characterId, preview.room));
    if (!room) throw new RuleError('MAP_NOT_READY');
    const baseItems = room.sceneItems?.length
      ? room.sceneItems
      : room.roomId.endsWith(':home')
        ? defaultBedroomItems()
        : [];
    const previous = new Map(baseItems.map(item => [item.instanceId, item]));
    const changed = preview.items.filter(item => JSON.stringify(previous.get(item.instanceId)) !== JSON.stringify(item));
    const touched = new Set<string>();
    for (const item of changed) {
      const before = previous.get(item.instanceId);
      if (!before || before.defId !== item.defId) throw new RuleError('NOT_FOUND');
      touched.add('object:' + item.instanceId);
      for (const location of [before.location, item.location]) {
        if (location.kind === 'hand') touched.add(location.actorId === 'player' ? 'hands' : 'pet-hands');
        else if (location.kind === 'anchor' || location.kind === 'container') {
          touched.add('object:' + location.owner.id);
        }
      }
    }
    keys.push(...touched);
    // 只留实际移动的实例。每次回放用当前确认位置和手槽重新计算，不保存或覆盖其他物件。
    preview.items = changed;
    delete preview.hands;
    action.items = changed;
  }
  if (isProgressIntentType(action.type)) {
    const validation = validateProgressIntent(action);
    if (!validation.ok) throw new RuleError('INVALID_ACTION', validation.message);
  }
  const fields = preview.type === 'setAmbience' || preview.type === 'kitchenWorkPreference' ? Object.keys(action).sort().join(',') : '';
  const mergeKey = policy.merge ? JSON.stringify([preview.type, keys, fields]) : undefined;
  return { action, preview, keys, blob, mergeKey, urgent: policy.urgent };
}
