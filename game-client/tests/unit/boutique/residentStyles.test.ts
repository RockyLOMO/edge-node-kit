import { describe, it, expect } from 'vitest';
import { DEFAULT_FASHION_DESIGN } from '../../../../shared/actor/fashionDesign';
import type { FashionNpcProof } from '../../../../shared/service/fashionWork';
import { resolveEffectiveNpcLook } from '../../../src/core/actor/humanLooks';
import { freshSave, loadContent } from '../../helpers';

describe('跨店同一位顾客的 24 小时穿搭', () => {
  const fixture = () => {
    const content = loadContent();
    const save = freshSave(content);
    content.bindFashionPieces(() => save.inventory);
    const proof: FashionNpcProof = {
      characterId: save.profile.characterId, npcId: 'chloe', jobId: 'job_a', role: 'boutique_stylist',
      look: { kind:'stylist', itemIds:['dress_green', 'shoes_glass'], summary:'Green' },
      createdAtMs: 100, expiresAtMs: 86400100,
    };
    save.inventory.fashionNpcProofs = [proof];
    return { content, save, proof, read: (time: number) => resolveEffectiveNpcLook(content, 'chloe', save, time)!.look.outfit };
  };
  it('换装不更改衣柜、基础形象或其他角色，过期立即还原', () => {
    const { read, save, proof } = fixture();
    const before = read(99);
    expect(read(100)).toMatchObject({ dress:'dress_green', shoes:'shoes_glass' });
    expect(read(proof.expiresAtMs)).toEqual(before);
    save.inventory.fashionNpcProofs = [{ ...proof, characterId: 'other' }];
    expect(read(100)).toEqual(before);
  });
  it('订单定制版型只供人物渲染，不列入玩家作品', () => {
    const { content, save, read, proof } = fixture();
    save.inventory.fashionNpcProofs = [{ ...proof, role:'boutique_designer',
      look: { kind:'designer', design:DEFAULT_FASHION_DESIGN, summary:'Custom dress' } }];
    const id = read(100).dress;
    expect(content.item(id)?.fashionDesign).toEqual(DEFAULT_FASHION_DESIGN);
    expect(content.fashionItems()).toHaveLength(0);
    save.inventory.fashionNpcProofs = [];
    expect(content.item(id)).toBeUndefined();
  });
});
