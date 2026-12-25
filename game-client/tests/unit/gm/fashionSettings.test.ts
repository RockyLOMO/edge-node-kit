import { describe, expect, it } from 'vitest';
import { FASHION_MATERIAL_IDS } from '../../../../shared/actor/fashionDesign';
import { DEFAULT_GAME_SETTINGS, FASHION_THEME_IDS, validateGameSettings } from '../../../../shared/gm/gameSettings';
import { FASHION_ROLE_IDS } from '../../../../shared/service/service-contracts';
import { changes, effects, fashionShow, shops, themeName } from '../../../src/gm/ui';

describe('GM fashion preview', () => {
  it('compares each of the seven posts, six prices, seven theme slots and show with the signed rule set', () => {
    const current = DEFAULT_GAME_SETTINGS;
    const v = current.fashion;
    const next = validateGameSettings({ ...current, fashion:{
      wages: Object.fromEntries(FASHION_ROLE_IDS.map(role=>[role,v.wages[role]+1])),
      materialPrices:Object.fromEntries(FASHION_MATERIAL_IDS.map(key=>[key,v.materialPrices[key]+1])),
      weeklyThemes:[...v.weeklyThemes.slice(1),v.weeklyThemes[0]], weekendShowMinute: 1100,
    }})!;
    expect(shops.boutique).toBe('星光时尚馆');
    expect(fashionShow(current)).toBe('18:30 – 18:45');
    expect(changes(current,current)).toEqual([]);
    expect(changes(current,next)).toHaveLength(21);
    expect(changes(current,next)).toContain('设计工资 7 → 8 币');
    expect(changes(current,next)).toContain('棉布片单价 2 → 3 币');
    expect(changes(current,next)).toContain('周一主题 校园时光 → 森林');
    expect(changes(current,next)).toContain('周末演出 18:30 – 18:45 → 18:20 – 18:35');
    expect(effects(current,next,650,650)).toContain('已签工单保留原工资');
    expect(effects(current,next,650,650)).toContain('未付款购物篮需重新确认报价');
    expect(FASHION_THEME_IDS.every(id => themeName(id)!==id)).toBe(true);
  });
  it('previews cancellation when hours change and the entire 15 minutes no longer fit', () => {
    const current = DEFAULT_GAME_SETTINGS;
    const hours = { ...current.hours, boutique:{openMinute:540,closeMinute:1124} };
    const next = validateGameSettings({...current,hours})!;
    expect(changes(current,next)).toHaveLength(2);
    expect(fashionShow(next)).toContain('停演');
    expect(effects(current,next,1124,1124)).toContain('星光时尚馆将关门');
    const exact = validateGameSettings({...next,hours:{...hours,boutique:{openMinute:1110,closeMinute:1140}}})!;
    expect(fashionShow(exact)).toEqual(fashionShow(current));
    const ending = validateGameSettings({...next,hours:{...hours,boutique:{openMinute:540,closeMinute:1125}}})!;
    expect(fashionShow(ending)).toEqual(fashionShow(current));
  });
});
