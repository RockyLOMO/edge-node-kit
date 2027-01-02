/** 角色图鉴和动作比较共用的六组鞋服。发型跟随所选身形。 */
import type { BodyType, Expression, FacingDir, Look, Outfit } from '../../../src/core/types';
import { newOutfit } from '../../../src/core/save/default';

export const studyTitles = {
  outfits: '六套穿搭', faces: '五官近看', shoes: '六类鞋型', icons: '衣柜图标', seated: '椅坐裤靴',
} as const;
export type StudyMode = keyof typeof studyTitles;

export const studyShoes = {
  canvas: { label: '高帮帆布鞋', id: 'shoes_high_canvas_p06' },
  basket: { label: '高帮篮球鞋', id: 'shoes_high_basket_p03' },
  wide: { label: '低帮跑鞋', id: 'shoes_low_runner_p04' },
  flat: { label: '玛丽珍鞋', id: 'shoes_mary_jane' },
  ankle: { label: '短靴', id: 'shoes_ankle_boot_p06' },
  rain: { label: '长筒雨靴', id: 'shoes_rainbow_boot_p05' },
} as const;

const common = { dress: 'dress_none', crown: 'crown_none', socks: 'socks_none', hairColor: 'hairc_brown' };
const tee = 'top_plain_star_p05';
const hoodie = 'top_hoodie_star_p06';
const cardigan = 'outerwear_cardigan_p08';
const turnup = 'bottom_turnup_p14';

function motionLook(id: keyof typeof studyShoes, label: string, top: string, bottom: string, outerwear = 'outerwear_none') {
  return { id, label, outfit: { ...common, top, bottom, outerwear, shoes: studyShoes[id].id } };
}

export const motionLooks: readonly { id: string; label: string; outfit: Partial<Outfit> }[] = [
  motionLook('basket', '工装短裤 · 篮球鞋', hoodie, 'bottom_relaxed_cargo_shorts_p05'),
  motionLook('flat', '格褶裙 · 玛丽珍鞋', tee, 'bottom_plaid_kilt_p06', cardigan),
  motionLook('canvas', '牛仔短裤 · 帆布鞋', tee, 'bottom_relaxed_denim_shorts'),
  motionLook('ankle', '翻边裤 · 短靴', 'top_bow_shirt_p19', turnup),
  motionLook('wide', '阔腿裤 · 跑鞋', hoodie, 'bottom_wide_leg'),
  motionLook('rain', '翻边裤 · 雨靴', tee, turnup, cardigan),
];

export function studyLook(bodyType: BodyType, hairStyle: string, outfit: Partial<Outfit>, eyes = 'brown'): Look {
  return { appearance: { skin: 'peach', eyes, bodyType }, outfit: newOutfit({ ...common, hairStyle, ...outfit }) };
}

interface StudySample {
  label: string;
  look: Look;
  skin: string;
  expression: Expression;
}

export const studyLooks: readonly StudySample[] = [
  {
    label: '星河公主裙', skin: 'cream', expression: 'smile',
    look: studyLook('girl', 'hair_loose_waves', {
      hairColor: 'hairc_yellow', dress: 'dress_galaxy_ball_p11', crown: 'crown_gold', shoes: studyShoes.flat.id,
    }, 'violet'),
  },
  {
    label: '开襟叠穿 · 格褶裙', skin: 'peach', expression: 'wink',
    look: studyLook('girl', 'hair_low_twin', {
      top: tee, outerwear: cardigan, bottom: 'bottom_plaid_kilt_p06', socks: 'socks_white', shoes: studyShoes.canvas.id,
    }),
  },
  {
    label: '连帽卫衣 · 工装短裤', skin: 'honey', expression: 'happy',
    look: studyLook('boy', 'hair_fluffy', { top: hoodie, bottom: 'bottom_relaxed_cargo_shorts_p05', shoes: studyShoes.basket.id }),
  },
  {
    label: '牛仔背带裤', skin: 'cocoa', expression: 'smile',
    look: studyLook('girl', 'hair_bob', {
      crown: 'crown_strawberry_clip', dress: 'dress_overalls_denim_p03', socks: 'socks_white', shoes: studyShoes.wide.id,
    }),
  },
  {
    label: '学院领结衫 · 塞靴', skin: 'peach', expression: 'surprised',
    look: studyLook('boy', 'hair_side_part', {
      hairColor: 'hairc_black', top: 'top_bow_shirt_p19', bottom: turnup, shoes: studyShoes.ankle.id,
    }),
  },
  {
    label: '兔耳连体睡衣', skin: 'peach', expression: 'sleepy',
    look: studyLook('girl', 'hair_angled_bob', { dress: 'dress_pajama_bunny', shoes: 'shoes_bunny_slipper' }, 'violet'),
  },
];

interface SeatStudy {
  label: string;
  look: Look;
  facing: FacingDir;
  backpack?: boolean;
}

function seatedGirl(bottom: string, shoes: string) {
  return studyLook('girl', 'hair_low_twin', { top: tee, outerwear: cardigan, bottom, shoes });
}

function seatedBoy(bottom: string, shoes: string, hairStyle = 'hair_fluffy', hairColor = 'hairc_brown') {
  return studyLook('boy', hairStyle, { hairColor, top: 'top_bow_shirt', outerwear: 'outerwear_cardigan', bottom, shoes }, 'violet');
}

export const seatStudies: readonly SeatStudy[] = [
  { label: '阔腿裤 · 短靴', look: seatedBoy('bottom_wide_leg', 'shoes_ankle_boot', 'hair_long', 'hairc_yellow'), facing: 'right', backpack: true },
  { label: '蓝色阔腿裤 · 短靴', look: seatedGirl('bottom_wide_leg_p03', studyShoes.ankle.id), facing: 'right' },
  { label: '翻边长裤 · 雨靴', look: seatedBoy(turnup, studyShoes.rain.id), facing: 'right' },
  { label: '直筒裤 · 短靴', look: seatedGirl('bottom_jeans_straight_p03', studyShoes.ankle.id), facing: 'left' },
  { label: '工装裤 · 雨靴', look: seatedBoy('bottom_relaxed_cargo_pants_p04', studyShoes.rain.id), facing: 'right' },
  { label: '短裤 · 帆布鞋', look: seatedGirl('bottom_relaxed_denim_shorts_p03', studyShoes.canvas.id), facing: 'left' },
  { label: '阔腿裤 · 正面', look: seatedBoy('bottom_wide_leg_p03', studyShoes.ankle.id), facing: 'down' },
  { label: '阔腿裤 · 背面', look: seatedGirl('bottom_wide_leg_p03', studyShoes.ankle.id), facing: 'up' },
  { label: '翻边裤 · 跑鞋', look: seatedBoy(turnup, studyShoes.wide.id), facing: 'right' },
];
