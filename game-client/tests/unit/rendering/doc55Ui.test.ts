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

  it('预览的站 / 走 / 跑是真实步态：复用四向人物 + ActorGaitRig + ActorMotionController，不再有独立 CSS 关键帧模拟', () => {
    const preview = source('src/ui/entry/characterPreview.ts');
    // 和场景同一套底层：四向人物内层、步态绑定器；步进由建号与试衣镜共用的 HumanPreviewMotion 封装
    expect(preview).toMatch(/import \{ renderCharacter4DirInner \} from '\.\.\/\.\.\/renderers\/actor\/character'/);
    expect(preview).toMatch(/import \{ ActorGaitRig \} from '\.\.\/scene\/actor\/actorGaitRig'/);
    expect(preview).toMatch(/import \{ HumanPreviewMotion \} from '\.\.\/scene\/movement\/previewMotion'/);
    expect(preview).toContain('new HumanPreviewMotion(');
    // 预览不写存档、不产脚印，但每帧真的把步态解算结果写回骨骼
    expect(preview).toMatch(/rig\.apply\(\s*preview\.advance\([^)]*\)\s*,\s*facing\s*\)/);
    expect(preview).toContain('requestAnimationFrame');
    // 比例必须和角色真正生活的小屋一致，否则迈步幅度和游戏里不一样
    expect(preview).toContain('data-actor-scale');
    // HumanPreviewMotion 内部仍用同一套 ActorMotionController + 真实走跑速度与室内人物比例
    const stepper = source('src/ui/scene/movement/previewMotion.ts');
    expect(stepper).toMatch(/import \{ ActorMotionController \} from '\.\.\/\.\.\/\.\.\/core\/scene\/movement\/actorMotion'/);
    expect(stepper).toContain('ACTOR_WALK_SPEED');
    expect(stepper).toContain('ACTOR_JOG_SPEED');
    expect(stepper).toContain('new ActorMotionController()');
    expect(stepper).toContain('controller.advance(');
    expect(stepper).toContain('HOME_INDOOR_PROFILE.human.scale');
    // 独立模拟必须消失：旧的 xw-preview-walk / xw-preview-run 关键帧不许回来
    const css = source('src/styles/platform/entry.css');
    expect(css).not.toContain('xw-preview-walk');
    expect(css).not.toContain('xw-preview-run');
    expect(css).not.toContain("data-motion='walk'");
    expect(css).not.toContain("data-motion='run'");
  });
});
