/**
 * Doc 37 新增语音目录登记（星光银行、二维梦幻小镇街区、写实星光手机、存钱罐存取、真实人类观察宠物语、动态语音短语块）。
 *
 * 规则：
 * - 全部使用语义化显式 id，不触碰任何历史基线片段 id；
 * - 动态短语块来自 dynamicSpeech.mjs 的 DYNAMIC_SPEECH_FRAGMENTS，与运行期拼接器 100% 同源；
 * - 宠物只用真实人类观察表达，绝不登记拟人动物说话句。
 */
import { DYNAMIC_SPEECH_FRAGMENTS } from './dynamicSpeech.mjs';

export function registerBankAndDoc37(r) {
  // 1) 动态语音短语块（数词百/千位、面额单复数、银行/叫号/零花钱句框）
  const dyn = r.scope('bank', 'dynamic');
  for (const frag of DYNAMIC_SPEECH_FRAGMENTS) {
    dyn.say(frag.id, frag.text, { category: 'bank', id: frag.id });
  }

  // 2) 星光银行分区名称与场景常用整句
  const bank = r.scope('bank', 'hall');
  const bankLines = [
    ['bk-title', 'Starlight Bank'],
    ['bk-zone-entrance', 'Entrance'],
    ['bk-zone-ticket', 'Ticket Machine'],
    ['bk-zone-waiting', 'Waiting Area'],
    ['bk-zone-counters', 'Counters'],
    ['bk-zone-exit', 'Exit'],
    ['bk-guard-welcome', 'Welcome to Starlight Bank! Please get a number at the ticket machine.'],
    ['bk-take-number', 'Please take a number.'],
    ['bk-sit-wait', 'Sit down and wait.'],
    ['bk-need-number', 'Please get a number at the ticket machine first.'],
    ['bk-piggy-put', 'Put in piggy bank.'],
    ['bk-piggy-take', 'Take from piggy bank.'],
  ];
  for (const [id, text] of bankLines) {
    bank.say(id, text, { category: 'bank', id });
  }

  // 3) 二维梦幻小镇街区导航名称与人类居民新台词
  const town2d = r.scope('town', 'districts');
  const townLines = [
    ['tw-zone-home', 'Home & Magic Lane'],
    ['tw-zone-market', 'Market & Bakery'],
    ['tw-zone-garden', 'Garden & Park'],
    ['tw-zone-plaza', 'Starlight Bank Plaza'],
    ['tw-found-star', 'You found a hidden star!'],
    ['tw-ethan-donuts', 'Fresh donuts are ready! Walk over to Magic Bakery anytime.'],
    ['tw-anna-clips', 'My hair clips are all mixed up. Can you help me tidy up?'],
    ['tw-lily-flowers', 'The flowers look lovely today! Let’s make a bouquet pattern.'],
    ['tw-princess-bank', 'Starlight Bank is right here! You can exchange coins and save for interest.'],
  ];
  for (const [id, text] of townLines) {
    town2d.say(id, text, { category: 'town', id });
  }

  // 4) 写实星光手机与真实人类观察宠物语（替代旧拟人动物台词）
  const phoneExt = r.scope('town', 'phone-v3');
  const phoneLines = [
    ['sp-call-fail', 'The call could not be connected.'],
    ['sp-send-fail', 'Your message could not be sent.'],
    ['pet-obs-hungry', 'You look hungry! Let me feed you.'],
    ['pet-obs-pat', 'You want a gentle pat!'],
    ['pet-obs-brush', "Let's brush your soft fur."],
    ['pet-obs-bath', 'Time for a warm bath!'],
    ['pet-obs-sleepy', 'You look sleepy. Time for bed.'],
    ['pet-pass-ball', 'Pass the ball!'],
    ['pet-pass-teddy', 'Pass the teddy!'],
    ['pet-pass-bell', 'Pass the bell!'],
    ['pet-pass-ribbon', 'Pass the ribbon!'],
    ['pet-pass-star', 'Pass the star!'],
  ];
  for (const [id, text] of phoneLines) {
    phoneExt.say(id, text, { category: 'town-shops', id });
  }
}
