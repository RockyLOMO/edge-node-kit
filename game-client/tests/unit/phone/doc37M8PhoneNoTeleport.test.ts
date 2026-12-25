import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadContent, freshSave } from '../../helpers';
import { isHumanNpc } from '../../../src/core/actor/humanNpcs';
import { applyAction } from '../../../src/core/rules';
import { PHONE_APPS, STAR_PHONE_CONTACTS } from '../../../src/activities/phone/starPhone';

const content = loadContent();

describe('Doc 37 M8 Client: 写实星光手机、真实人类联系人与零一键传送硬审计', () => {
  it('星光手机桌面注册完整 10 个 App 容器（短信/联系人/心愿板/天气/贴纸/相册/食谱 + 儿童频道/相机/浏览器诚实占位）', () => {
    const ids = PHONE_APPS.map((a) => a.id);
    expect(ids).toEqual(['messages', 'contacts', 'wishes', 'weather', 'stickers', 'photos', 'recipes', 'kidsTv', 'camera', 'browser']);
    expect(PHONE_APPS.filter((a) => a.placeholder).map((a) => a.id)).toEqual(['kidsTv', 'camera', 'browser']);
  });

  it('每位联系人在服务端都有人设和声音（短信聊天按它发给大模型；改联系人要两边一起改）', () => {
    const personas = readFileSync(resolve(process.cwd(), '../game-server/src/phone/phonePersonas.ts'), 'utf8');
    for (const c of STAR_PHONE_CONTACTS) {
      expect(personas, `contact ${c.npcId} needs a persona`).toMatch(new RegExp(`\\n  ${c.npcId}: \\{`));
    }
  });

  it('星光手机全部联系人均为真实人类，不含任何动物联系人', () => {
    expect(STAR_PHONE_CONTACTS).toHaveLength(8);
    expect(new Set(STAR_PHONE_CONTACTS.map(c => c.npcId)).size).toBe(8);
    for (const c of STAR_PHONE_CONTACTS) {
      const def = content.npcs.get(c.npcId);
      expect(isHumanNpc(def), `contact ${c.npcId} must be human`).toBe(true);
    }
  });

  it.each(['iris', 'zoe'] as const)('时尚馆员工 %s 的姓名、职业、问候和步行提示来自同一位居民', id => {
    const npc = content.npcs.get(id)!;
    const contact = STAR_PHONE_CONTACTS.find(row => row.npcId === id)!;
    expect([contact.nameEn, contact.nameZh]).toEqual([npc.en, npc.name]);
    expect([contact.roleEn, contact.roleZh]).toEqual([npc.titleEn, npc.titleZh]);
    expect([contact.greetingEn, contact.greetingZh]).toEqual([npc.hello[0], npc.helloZh?.[0]]);
    expect(contact.whereEn).toContain('Walk to Starry Fashion House');
    expect(contact.whereZh).toContain('步行');
  });

  it('零一键传送硬审计（§16.3）：starPhone.ts 与 ui/kit.ts 绝不包含任何 game.go / game.goScene 传送调用', () => {
    const phoneSrc = readFileSync(resolve(process.cwd(), 'src/activities/phone/starPhone.ts'), 'utf8');
    const kitSrc = readFileSync(resolve(process.cwd(), 'src/ui/kit.ts'), 'utf8');
    expect(phoneSrc).not.toMatch(/\bgame\.(go|goScene)\s*\(/);
    expect(kitSrc).not.toMatch(/\bgame\.(go|goScene)\s*\(/);
  });

  it('阅读克莱尔镇长欢迎短信（messageRead）推进新手引导与故事对话步骤', () => {
    const save = freshSave(content);
    expect(save.progress.storyFlags['star_phone_welcomed']).toBeFalsy();
    applyAction(
      save,
      { type: 'messageRead', messageId: 'msg_welcome_1', guideStepKey: 'welcome' },
      content,
      { now: 1_780_000_000_000, journal: [] },
    );
    expect(save.progress.storyFlags['star_phone_welcomed']).toBe(true);
    expect(save.progress.storyFlags['msg_read:msg_welcome_1']).toBe(true);
    expect(save.npcs.friendship.claire).toBeGreaterThanOrEqual(1);
  });
});
