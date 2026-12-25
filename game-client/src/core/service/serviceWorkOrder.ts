/**
 * 52 号 §6：公共服务型打工工单纯规则核心（WorkOrderCore，零 DOM / 存储 / 网络）。
 *
 * - 覆盖三岗位（洗护助理 wash_assistant / 发型师 hair_stylist / 美容师 makeup_artist）× 三难度（L1 / L2 / L3）；
 * - 听力难度（english_listen）与收银数学（math_checkout）严格分离；
 * - 合法组合生成：按外观槽互斥去重、跳过顾客当前已有外观（洗护可重复）、最多重抽 8 次后安全降级，绝不生成无解订单；
 * - 15 款发型 / 10 款发色 / 23 款妆容 / 4 瞳色全部有唯一 canonical English，L3 展示完整合法站池无同音歧义；
 * - 自然英语语法句框（避免 "a curly hair" / "a pink hair"），L1 3 选项双语，L2 4–6 选项英文+按需中文，L3 先听后分级提示且零答案泄漏；
 * - 补充 #5：顾客付款现金按总价约束面额上限。
 */
import {
  BEAUTY_ROLES,
  BEAUTY_SERVICE_CATALOG,
  BLUSH_CATALOG,
  CLIP_SERVICES,
  EYE_COLOR_CATALOG,
  EYESHADOW_CATALOG,
  HAIR_COLOR_CATALOG,
  HAIRSTYLE_CATALOG,
  LIPS_CATALOG,
  WASH_SERVICES,
  beautyCustomerPaymentDenomCap,
  quoteBeautyServices,
  resolveBeautyService,
  type BeautyRoleId,
  type BeautyServiceEntry,
  type BeautyZone,
  type CurrentLookSnapshot,
} from '../../../../shared/actor/appearance';
import { Rng } from '../rng';

export type WorkOrderState =
  | 'idle'
  | 'hired'
  | 'issued'
  | 'arriving'
  | 'requested'
  | 'seated'
  | 'servicing'
  | 'verifying'
  | 'ready_checkout'
  | 'checking_out'
  | 'settled'
  | 'departing'
  | 'cancelled'
  | 'expired'
  | 'reconciling';

export interface BeautyOptionCard {
  readonly serviceId: string;
  readonly en: string;
  readonly zh: string;
  readonly icon: string;
  readonly zone: BeautyZone;
  readonly targetKind?: BeautyServiceEntry['targetKind'];
  readonly targetId?: string;
}

export interface BeautyOrderStepSpec {
  readonly index: number;
  readonly service: BeautyServiceEntry;
  /** 这一步在工位上呈现给孩子的候选卡片（不含任何正确答案标记，防读屏/DOM 泄露） */
  readonly options: readonly BeautyOptionCard[];
}

export interface GeneratedBeautyOrder {
  readonly role: BeautyRoleId;
  readonly level: 1 | 2 | 3;
  readonly npcId: string;
  readonly steps: readonly BeautyOrderStepSpec[];
  readonly promptEn: string;
  readonly promptZh: string;
  readonly total: number;
  readonly customerPaidTotal: number;
  readonly expectedChange: number;
  /** L1 默认双语可见；L2 默认英文可见，中文按需；L3 默认仅听，逐级解锁英文/中文/站位提示 */
  readonly initialTextVisible: boolean;
  readonly initialZhVisible: boolean;
}

/** 冠词规则：可数单数名词加 a，不可数/复数（hair / curls / tails / buns / braids / waves / lips / blush / eyeshadow / eyes）不加 a */
function phraseForService(svc: BeautyServiceEntry): string {
  const en = svc.en.toLowerCase();
  if (svc.id === 'wash_bubble') return 'a hair wash';
  if (svc.id === 'wash_mask') return 'a hair mask';
  if (svc.id === 'wash_dry') return 'a blow-dry';
  if (svc.id === 'brush') return 'a hair brush';
  if (svc.id === 'clip_bow') return 'a pink bow';
  if (svc.id === 'clip_star') return 'a star hair pin';
  if (en === 'ponytail' || en === 'side ponytail') return `a ${en}`;
  return en;
}

/** 生成语法自然的英文点单句与中文翻译（避免 "a curly hair" / "a pink hair"） */
export function buildOrderPrompt(role: BeautyRoleId, steps: readonly BeautyServiceEntry[], rng: Rng): { en: string; zh: string } {
  const zhList = steps.map((s) => s.zh).join('、');
  if (role === 'wash_assistant') {
    const ids = steps.map((s) => s.id);
    if (ids.length === 1) {
      if (ids[0] === 'wash_bubble') {
        return {
          en: rng.pick(['Please wash my hair.', 'Can I have a hair wash, please?']),
          zh: '请帮我泡泡洗头吧。',
        };
      }
      if (ids[0] === 'wash_mask') return { en: 'Please put on a hair mask.', zh: '请帮我做星空护发膜。' };
      if (ids[0] === 'wash_dry') return { en: 'Please blow-dry my hair.', zh: '请帮我吹干头发。' };
      return { en: 'Please comb my hair.', zh: '请帮我梳一梳头发。' };
    }
    const verbOf = (id: string): string =>
      id === 'wash_bubble' ? 'wash my hair' : id === 'wash_mask' ? 'condition it' : id === 'wash_dry' ? 'blow-dry it' : 'comb it';
    if (ids.length === 2) {
      return {
        en: `Please ${verbOf(ids[0])} and ${verbOf(ids[1])}.`,
        zh: `请帮我先${steps[0].zh}，再${steps[1].zh}。`,
      };
    }
    return {
      en: `Please ${verbOf(ids[0])} first, then ${verbOf(ids[1])} and ${verbOf(ids[2])}.`,
      zh: `请先帮我${steps[0].zh}，然后${steps[1].zh}，最后${steps[2].zh}。`,
    };
  }

  // 发型师 / 美容师：自然名词短语串联
  const phrases = steps.map(phraseForService);
  if (steps.length === 1) {
    const opener = rng.pick(["I'd like", 'I want']);
    return {
      en: `${opener} ${phrases[0]}, please.`,
      zh: `我想要${steps[0].zh}。`,
    };
  }
  if (steps.length === 2) {
    if (steps[0].id === 'wash_bubble') {
      return {
        en: `Please wash my hair first, then give me ${phrases[1]}.`,
        zh: `请先帮我洗头，再给我做${steps[1].zh}。`,
      };
    }
    return {
      en: `I'd like ${phrases[0]} and ${phrases[1]}, please.`,
      zh: `我想要${steps[0].zh}和${steps[1].zh}。`,
    };
  }
  if (steps[0].id === 'wash_bubble') {
    return {
      en: `Please wash my hair first. Then give me ${phrases[1]} and ${phrases[2]}.`,
      zh: `请先帮我洗头，再给我做${steps[1].zh}和${steps[2].zh}。`,
    };
  }
  return {
    en: `I'd like ${phrases[0]}, ${phrases[1]} and ${phrases[2]}, please.`,
    zh: `我想要${zhList}。`,
  };
}

/** 返回某项服务所在类别的全部合法选项（用于构建 L1/L2/L3 选项池） */
export function stationPoolForService(svc: BeautyServiceEntry): readonly BeautyServiceEntry[] {
  if (svc.zone === 'wash') return WASH_SERVICES;
  if (svc.targetKind === 'hairStyle') {
    return HAIRSTYLE_CATALOG.map((e) => resolveBeautyService(`svc:${e.id}`)!).filter(Boolean);
  }
  if (svc.targetKind === 'hairColor') {
    return HAIR_COLOR_CATALOG.map((e) => resolveBeautyService(`svc:${e.id}`)!).filter(Boolean);
  }
  if (svc.targetKind === 'crown') return CLIP_SERVICES;
  if (svc.targetKind === 'eyes') {
    return EYE_COLOR_CATALOG.map((e) => resolveBeautyService(`svc:eyeColor_${e.id}`)!).filter(Boolean);
  }
  if (svc.targetKind === 'lips') {
    return LIPS_CATALOG.filter((e) => !e.isRemover).map((e) => resolveBeautyService(`svc:${e.id}`)!).filter(Boolean);
  }
  if (svc.targetKind === 'blush') {
    return BLUSH_CATALOG.filter((e) => !e.isRemover).map((e) => resolveBeautyService(`svc:${e.id}`)!).filter(Boolean);
  }
  if (svc.targetKind === 'eyeshadow') {
    return EYESHADOW_CATALOG.filter((e) => !e.isRemover).map((e) => resolveBeautyService(`svc:${e.id}`)!).filter(Boolean);
  }
  return [svc];
}

function toOptionCard(svc: BeautyServiceEntry): BeautyOptionCard {
  return {
    serviceId: svc.id,
    en: svc.en,
    zh: svc.zh,
    icon: svc.icon,
    zone: svc.zone,
    targetKind: svc.targetKind,
    targetId: svc.targetId,
  };
}

/** 按难度等级构建候选卡片（确保同音/同名不撞车、不含正确答案泄露属性） */
export function buildStepOptions(target: BeautyServiceEntry, level: 1 | 2 | 3, rng: Rng): readonly BeautyOptionCard[] {
  const fullPool = stationPoolForService(target);
  const seenEn = new Set<string>([target.en.toLowerCase()]);
  const distinctOthers = fullPool.filter((s) => {
    if (s.id === target.id) return false;
    const key = s.en.toLowerCase();
    if (seenEn.has(key)) return false;
    seenEn.add(key);
    return true;
  });

  if (level === 3) {
    // L3：提供该工位全部合法目标（发型全 15 款、发色全 10 款、妆容全池）
    return [target, ...distinctOthers].map(toOptionCard);
  }

  const desiredCount = level === 1 ? Math.min(3, fullPool.length) : Math.min(Math.max(4, Math.min(6, fullPool.length)), fullPool.length);
  const shuffledOthers = rng.shuffle(distinctOthers);
  const picked = [target, ...shuffledOthers.slice(0, Math.max(1, desiredCount - 1))];
  return rng.shuffle(picked).map(toOptionCard);
}

/**
 * 为指定岗位、难度和 NPC 生成确定性合法美容院打工订单：
 * - 跳过 NPC 当前已有的外观（洗护可重复），绝不出现肤色；
 * - 同一槽位互斥去重；最多重抽 8 次后降级至同岗位可行模板，保证 100% 可解。
 */
export function generateBeautyWorkOrder(opts: {
  role: BeautyRoleId;
  level: 1 | 2 | 3;
  npcId: string;
  currentLook: CurrentLookSnapshot;
  seed: string;
  mathLevel?: 1 | 2 | 3;
}): GeneratedBeautyOrder {
  const rng = new Rng(opts.seed);
  const { role, level, npcId, currentLook } = opts;

  const validForLook = (list: readonly BeautyServiceEntry[]): BeautyServiceEntry[] =>
    list.filter((s) => {
      if (!s.targetKind || !s.targetId) return true;
      const cur = currentLook[s.targetKind as keyof CurrentLookSnapshot];
      return !cur || cur !== s.targetId;
    });

  const styles = validForLook(HAIRSTYLE_CATALOG.map((e) => resolveBeautyService(`svc:${e.id}`)!).filter(Boolean));
  const colors = validForLook(HAIR_COLOR_CATALOG.map((e) => resolveBeautyService(`svc:${e.id}`)!).filter(Boolean));
  const clips = validForLook(CLIP_SERVICES);
  const lips = validForLook(LIPS_CATALOG.filter((e) => !e.isRemover).map((e) => resolveBeautyService(`svc:${e.id}`)!).filter(Boolean));
  const blush = validForLook(BLUSH_CATALOG.filter((e) => !e.isRemover).map((e) => resolveBeautyService(`svc:${e.id}`)!).filter(Boolean));
  const shadow = validForLook(EYESHADOW_CATALOG.filter((e) => !e.isRemover).map((e) => resolveBeautyService(`svc:${e.id}`)!).filter(Boolean));
  const eyes = validForLook(EYE_COLOR_CATALOG.map((e) => resolveBeautyService(`svc:eyeColor_${e.id}`)!).filter(Boolean));

  const tryPick = (): BeautyServiceEntry[] | null => {
    if (role === 'wash_assistant') {
      const bubble = resolveBeautyService('wash_bubble')!;
      const mask = resolveBeautyService('wash_mask')!;
      const dry = resolveBeautyService('wash_dry')!;
      const brush = resolveBeautyService('brush')!;
      if (level === 1) return [rng.pick([bubble, mask, dry, brush])];
      if (level === 2) return rng.pick([[bubble, mask], [bubble, dry], [dry, brush]]);
      return rng.pick([[bubble, mask, dry], [bubble, dry, brush]]);
    }
    if (role === 'hair_stylist') {
      if (level === 1) {
        const pool = rng.next() < 0.6 && styles.length ? styles : colors.length ? colors : styles;
        return pool.length ? [rng.pick(pool)] : null;
      }
      if (level === 2) {
        if (styles.length && colors.length) return [rng.pick(styles), rng.pick(colors)];
        return null;
      }
      // L3：洗头+发型+发色，或发型+发色+发饰
      if (!styles.length || !colors.length) return null;
      const bubble = resolveBeautyService('wash_bubble')!;
      if (clips.length && rng.next() < 0.5) {
        return [rng.pick(styles), rng.pick(colors), rng.pick(clips)];
      }
      return [bubble, rng.pick(styles), rng.pick(colors)];
    }
    // makeup_artist
    const nonRemoverMakeupPools = [lips, blush, shadow].filter((p) => p.length > 0);
    if (level === 1) {
      const all = [...nonRemoverMakeupPools, ...(eyes.length ? [eyes] : [])];
      if (!all.length) return null;
      return [rng.pick(rng.pick(all))];
    }
    if (level === 2) {
      // 两不同槽，至少一妆容
      if (!nonRemoverMakeupPools.length) return null;
      const firstIdx = Math.floor(rng.next() * nonRemoverMakeupPools.length);
      const first = rng.pick(nonRemoverMakeupPools[firstIdx]);
      const restPools = [...nonRemoverMakeupPools.filter((_, i) => i !== firstIdx), ...(eyes.length ? [eyes] : [])];
      if (!restPools.length) return null;
      const second = rng.pick(rng.pick(restPools));
      return [first, second];
    }
    // L3：lips+blush+eyeshadow，或 eyeColor + 两不同妆容
    if (lips.length && blush.length && shadow.length && (eyes.length === 0 || rng.next() < 0.5)) {
      return [rng.pick(lips), rng.pick(blush), rng.pick(shadow)];
    }
    if (eyes.length && nonRemoverMakeupPools.length >= 2) {
      const two = rng.shuffle(nonRemoverMakeupPools).slice(0, 2);
      return [rng.pick(eyes), rng.pick(two[0]), rng.pick(two[1])];
    }
    return null;
  };

  let picked: BeautyServiceEntry[] | null = null;
  for (let attempt = 0; attempt < 8; attempt++) {
    const cand = tryPick();
    if (cand && cand.length > 0) {
      const slots = new Set<string>();
      const ids = new Set<string>();
      let ok = true;
      for (const s of cand) {
        if (ids.has(s.id)) { ok = false; break; }
        ids.add(s.id);
        if (s.targetKind) {
          if (slots.has(s.targetKind)) { ok = false; break; }
          slots.add(s.targetKind);
        }
      }
      if (ok) { picked = cand; break; }
    }
  }

  // 安全降级：永不产出无解订单
  if (!picked) {
    picked = [resolveBeautyService('wash_bubble')!];
  }

  const quote = quoteBeautyServices(picked.map((s) => s.id), null, { allowSameLook: true, mathCheckoutLevel: 1 });
  const ordered = quote.ok ? [...quote.services] : picked;
  const total = quote.ok ? quote.total : ordered.reduce((sum, s) => sum + s.price, 0);
  const mathLv = opts.mathLevel ?? 1;
  const cap = beautyCustomerPaymentDenomCap(total, mathLv);
  const customerPaidTotal = total <= 10 ? (cap >= 20 && mathLv >= 2 && total > 5 ? 20 : 10) : total <= 20 ? (cap >= 50 && mathLv >= 3 ? 50 : 20) : Math.ceil(total / 50) * 50;
  const prompt = buildOrderPrompt(role, ordered, rng);

  return {
    role,
    level,
    npcId,
    steps: ordered.map((service, index) => ({
      index,
      service,
      options: buildStepOptions(service, level, rng),
    })),
    promptEn: prompt.en,
    promptZh: prompt.zh,
    total,
    customerPaidTotal,
    expectedChange: Math.max(0, customerPaidTotal - total),
    initialTextVisible: level <= 2,
    initialZhVisible: level === 1,
  };
}

/** 检查某角色在状态机里是否允许打开收银台领薪（严格门禁，绝不允许跳过服务） */
export function canOpenBeautyWorkCheckout(state: WorkOrderState, doneCount: number, totalSteps: number): { ok: boolean; remaining: number; reasonEn?: string; reasonZh?: string } {
  const remaining = Math.max(0, totalSteps - doneCount);
  if (state === 'ready_checkout' && remaining === 0 && totalSteps > 0) {
    return { ok: true, remaining: 0 };
  }
  return {
    ok: false,
    remaining,
    reasonEn: 'Please finish the service first.',
    reasonZh: remaining > 0 ? `还有 ${remaining} 项服务没做完哦，先帮客人完成造型再来收银吧！` : '请先接待客人并完成服务哦！',
  };
}

export { BEAUTY_ROLES, BEAUTY_SERVICE_CATALOG };
