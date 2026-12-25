/**
 * 我的秘密小屋：全舞台横屏绘本房间 + 活起来的宠物与主角 + 场景物件收口。
 */
import type { Game } from '../../game';
import type { Scene } from '../../ui/shell';
import { h, mount } from '../../ui/dom';
import { SceneScope } from '../../ui/scope';
import { RoomEditor } from '../../activities/home/roomEditor';

export function homeScene(game: Game, entry?: string): Scene {
  let root: HTMLElement | null = null;
  let editor: RoomEditor | null = null;
  let scope: SceneScope | null = null;

  const draw = (): void => {
    if (!root) return;
    const s = game.s;
    // 新手故事讲完（拥有第一件心爱小物）后，向导不再自动弹出
    if (!s.profile.tutorialDone && s.progress.storyFlags['done:story_first_decor']) {
      void game.do({ type: 'finishTutorial' });
    }
    const host = h('div', { class: 'home-body home-live-body' });
    mount(root, host);
    editor?.unmount();
    editor = new RoomEditor(game, 'home');
    editor.mount(host);
  };

  return {
    mount(view) {
      root = view;
      scope = new SceneScope();
      draw();
      if (entry === 'pet') editor?.openPetMenu();
    },
    unmount() {
      scope?.dispose();
      scope = null;
      editor?.unmount();
      editor = null;
      root = null;
    },
  };
}
