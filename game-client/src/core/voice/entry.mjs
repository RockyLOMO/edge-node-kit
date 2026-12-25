/**
 * 52 号 M1：游戏入口（登录 / 注册 / 角色选择 / 六步建角 / 宣传画廊手动操作）语音目录。
 * 绝不登记密码、账号、自定义昵称、自定义宠物名或服务端报错原文。
 */
import { ENTRY_SHOWCASE_ITEMS } from '../platform/entryShowcase.mjs';

export function registerEntry(r) {
  const ui = r.scope('entry', 'ui');
  for (const [key, text] of [
    ['sign-in', 'Sign in.'],
    ['create-account', 'Create an account.'],
    ['username', 'Username.'],
    ['password', 'Password.'],
    ['confirm-password', 'Confirm password.'],
    ['remember-me', 'Remember me.'],
    ['dont-remember-me', "Don't remember me."],
    ['register-submit', 'Create an account and sign in.'],
    ['welcome-back', 'Welcome back!'],
    ['welcome-starry', 'Welcome to Starry Town!'],
    ['starry-town', 'Starry Town'],
    ['try-again', 'Please try again.'],
    ['switch-device', 'Switch to this device.'],
    ['cancel', 'Cancel'],
    ['sign-out', 'Sign out.'],
    ['create-character', 'Create your character.'],
    ['continue-playing', 'Continue playing.'],
    ['previous-page', 'Previous page.'],
    ['next-page', 'Next page.'],
    ['back', 'Back.'],
    ['next', 'Next'],
    ['skip', 'Skip'],
    ['start', "Let's start!"],
    ['random', 'Random.'],
    ['confirm', 'Confirm.'],
    ['close', 'Close'],
    ['listen', 'Listen'],
  ]) {
    ui.say(key, text, { category: 'ui', tier: 1 });
  }

  const showcase = r.scope('entry', 'showcase');
  for (const [key, text] of [
    ['previous', 'Previous picture.'],
    ['next', 'Next picture.'],
    ['pause', 'Pause.'],
    ['resume', 'Resume.'],
  ]) {
    showcase.say(key, text, { category: 'ui', tier: 1 });
  }
  for (const item of ENTRY_SHOWCASE_ITEMS) {
    showcase.say(`topic-${item.id}`, item.enTitle, { category: 'ui', tier: 1 });
  }

  const create = r.scope('entry', 'create');
  for (const [key, text] of [
    // 55 号 §7：第 0 步选择角色（Boy / Girl）与步骤提示是新增的真实 UI 英文
    ['step-gender', 'Choose your character.'],
    ['gender-boy', 'Boy.'],
    ['gender-girl', 'Girl.'],
    ['step-name', 'What is your name?'],
    ['step-look', 'Choose your look.'],
    ['step-outfit', 'Choose your outfit.'],
    ['step-room', 'Choose your room.'],
    ['step-pet', 'Choose your first pet.'],
    ['start-life', 'Start your new life!'],
    ['field-name', 'Name.'],
    ['random-name', 'Random name.'],
    ['random-look', 'Random look.'],
    ['random-outfit', 'Random outfit.'],
    ['field-pet-name', 'Pet name.'],
    ['view-front', 'Front view.'],
    ['view-right', 'Right view.'],
    ['view-back', 'Back view.'],
    ['view-left', 'Left view.'],
    ['room-strawberry', 'Strawberry room.'],
    ['room-starry', 'Starry room.'],
    ['room-garden', 'Garden room.'],
    ['pet-cat', 'cat'],
    ['pet-rabbit', 'rabbit'],
    ['pet-dog', 'dog'],
    ['pet-duck', 'duck'],
    ['pet-cream-cat', 'Cream cat.'],
    ['pet-white-cat', 'White cat.'],
    ['pet-pink-cat', 'Pink cat.'],
    ['pet-grey-cat', 'Grey cat.'],
    ['pet-white-rabbit', 'White rabbit.'],
    ['pet-pink-rabbit', 'Pink rabbit.'],
    ['pet-cream-rabbit', 'Cream rabbit.'],
    ['pet-lilac-rabbit', 'Lilac rabbit.'],
    ['pet-caramel-dog', 'Caramel dog.'],
    ['pet-white-dog', 'White dog.'],
    ['pet-cream-dog', 'Cream dog.'],
    ['pet-cocoa-dog', 'Cocoa dog.'],
    ['pet-yellow-duck', 'Yellow duck.'],
    ['pet-white-duck', 'White duck.'],
    ['pet-pink-duck', 'Pink duck.'],
    ['pet-mint-duck', 'Mint duck.'],
  ]) {
    create.say(key, text, { category: 'ui', tier: 1 });
  }
}
