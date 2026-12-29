import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/** game-client/ 目录（本文件在 game-client/tests/unit/ 下，往上是 tests、game） */
const GAME_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const source = (relativeToGame: string): string => readFileSync(`${GAME_ROOT}${relativeToGame}`, 'utf8');


describe('55 号 §1 / §3.1：品牌文案与「禁止多份独立实现」', () => {
  it('入口角色列表：还没有角色时写「创建你的第一个角色」，不再写「第一位小公主」', () => {
    const profiles = source('src/scenes/auth/profiles.ts');
    expect(profiles).toContain('创建你的第一个角色，开启星语小镇生活');
    // 品牌唯一、角色不限性别：这句旧文案不许再回来（历史归档、存档兼容 ID 和默认角色苏小莓不在本检查内，见计划 §1）
    expect(profiles).not.toContain('第一位小公主');
    expect(profiles).toContain('选择你的角色，开始今天的生活');
  });

});

describe('55 号 U07：创建页预览动作与推荐模板入口', () => {
  it('预览组件提供站立 / 走 / 跑三个动作按钮，创建页提供推荐模板 / 全部切换与 8 模板钩子', () => {
    const preview = source('src/ui/entry/characterPreview.ts');
    for (const id of ['stand', 'walk', 'run']) expect(preview).toContain("'" + id + "'");
    expect(preview).toContain('data-preview-motion');
    expect(preview).toContain('dataset.motion');
    const create = source('src/scenes/auth/create.ts');
    expect(create).toContain('data-outfit-template');
    expect(create).toContain('data-outfit-browse-tab');
    expect(create).toContain('OUTFIT_TEMPLATES.map');
    expect(create).toContain('data-template-eligible');
  });

  it('预览的站 / 走 / 跑是真实步态：复用四向人物 + Pixi 2.5D 预览呈现 + ActorMotionController，不再有独立 CSS 关键帧或 ActorGaitRig', () => {
    const preview = source('src/ui/entry/characterPreview.ts');
    const pixiPreview = source('src/ui/entry/characterPreviewPixi.ts');
    // 和场景同一套底层：四向人物内层、Pixi 步态呈现器、步态控制器、真实走 / 跑速度
    expect(preview).toMatch(/import \{ renderCharacter4DirInner, renderCharacterRigPartSources \} from '\.\.\/\.\.\/renderers\/actor\/character'/);
    expect(preview).toMatch(/import \{ CharacterPreviewPixi \} from '\.\/characterPreviewPixi'/);
    expect(preview).not.toContain('ActorGaitRig');
    expect(pixiPreview).not.toContain('ActorGaitRig');
    expect(pixiPreview).toContain('ActorPixiStage');
    expect(pixiPreview).toContain('getSharedPixiApplication');
    expect(preview).toMatch(/import \{ ActorMotionController \} from '\.\.\/\.\.\/core\/scene\/movement\/actorMotion'/);
    expect(preview).toContain('ACTOR_WALK_SPEED');
    expect(preview).toContain('ACTOR_JOG_SPEED');
    // 预览不写存档、不产脚印，每帧把步态解算结果推进 Pixi 骨骼
    expect(preview).toContain('controller.advance(');
    expect(preview).toContain('state: controller.state');
    expect(preview).toContain('requestAnimationFrame');
    // 比例必须和角色真正生活的小屋一致，否则迈步幅度和游戏里不一样
    expect(preview).toContain('data-actor-scale');
    // 独立模拟必须消失：旧的 xw-preview-walk / xw-preview-run 关键帧不许回来
    const css = source('src/styles/platform/entry.css');
    expect(css).not.toContain('xw-preview-walk');
    expect(css).not.toContain('xw-preview-run');
    expect(css).not.toContain("data-motion='walk'");
    expect(css).not.toContain("data-motion='run'");
  });
});
