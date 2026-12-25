import { describe, expect, it } from 'vitest';
import { DEFAULT_GAME_SETTINGS } from '../../../../shared/gm/gameSettings';
import { outfitMemoryRound } from '../../../../shared/education/outfitMemory';
import { activityRng } from '../../../src/core/education/playActivities';
import { fashionMatch } from '../../../src/core/education/progress';
import { instantiate, makeQuestRecord, subjectLook } from '../../../src/core/education/quests';
import { trialLook } from '../../../src/core/interaction/tryOn';
import { programmeScore, runwayGoal, stageSchedule } from '../../../src/core/scene/boutique/programme';
import { composePhotoSVG } from '../../../src/renderers/backgrounds';
import { isSafeSvg } from '../../../src/core/save/sanitize';
import { apply, freshSave, loadContent } from '../../helpers';

const content = loadContent();
const { fashion } = DEFAULT_GAME_SETTINGS;
const day = Date.parse('2026-12-26T00:00:00+08:00');
describe('Fashion House performance and portrait', () => {
  it('uses the Shanghai weekend slot, front rows in batches and the actual hours', () => {
    const at = (offset: number) => stageSchedule(day + (fashion.weekendShowMinute + offset) * 60000, DEFAULT_GAME_SETTINGS);
    expect(at(-11).audience).toBe(false);
    expect(at(-10)).toMatchObject({ audience:true, performing:false, theme:'ball', seats:2 });
    expect(at(0)).toMatchObject({ audience:true, performing:true, seats:6 });
    expect(at(15).audience).toBe(false);
    expect(at(0).session).toBe(at(-10).session);
    expect(stageSchedule(day,{ ...DEFAULT_GAME_SETTINGS, fashion:{ ...fashion,weekendShowMinute:1199 } }).cancelled).toBe(true);
    expect(stageSchedule(day + 86400000,DEFAULT_GAME_SETTINGS).theme).toBe('free');
  });
  it('all ten original themes use their original targets, every recommendation has a wearable starter pair', () => {
    const s=freshSave(content);
    const initial=subjectLook(s,'self',content);
    expect(content.raw.scenes.fashionThemes).toHaveLength(10);
    for (const theme of content.raw.scenes.fashionThemes) {
      expect(programmeScore(initial,theme.id,content)).toEqual({ count:fashionMatch(initial,theme,content).count, need:theme.need, hint:theme.hint });
    }
    for (const id of fashion.weeklyThemes.filter(key=>key!=='free')) {
      const starters=content.raw.items.items.filter(i=>i.price===0 && !i.none && i.slot!=='petAcc');
      expect(starters.some(i=>starters.some(j=>j.slot!==i.slot && programmeScore(trialLook(trialLook(initial,i),j),id,content).count>=2)),id).toBe(true);
    }
    expect(programmeScore(initial,'free',content).need).toBe(0);
  });
  it('credits a later story without starting a completed challenge again',()=>{
    const save=freshSave(content);
    const challenge=runwayGoal(save,'starry',content);
    expect(challenge.start).toBe('challenge_starry');
    save.progress.storyFlags['done:challenge_starry']=true;
    expect(runwayGoal(save,'starry',content)).toMatchObject({active:false,start:undefined,done:true});
    const story=instantiate(content.templates.get('story_starlight_party')!,{},save,content);
    const quest=makeQuestRecord(story,save,'party',1,1);
    save.quests.push(quest);
    expect(runwayGoal(save,'starry',content)).toMatchObject({active:true,start:undefined,done:true});
    expect(runwayGoal(save,'free',content)).toMatchObject({active:false,start:undefined});
    expect(runwayGoal(save,'forest',content).active).toBe(false);
  });
  it('deals 2/3/4 pieces and the identical answers replay on the same challenge seed', () => {
    const s = freshSave(content);
    const base = content.npcs.get('princess')!.look.outfit;
    for (const level of [1,2,3] as const) {
      const round = () => outfitMemoryRound(base, content.raw.items.items, level, activityRng('m'+level,0),s.inventory.ownedItems);
      const result = round();
      expect(result.target).toEqual(round().target);
      expect(result.slots).toHaveLength(level+1);
      for (const slot of result.slots) {
        expect(result.choices.filter(item=>item.slot===slot)).toHaveLength(2);
        expect(result.choices.some(item=>item.id===result.target[slot])).toBe(true);
      }
    }
  });
  it('prints a safe group portrait and preserves the player inventory during trial and removal', () => {
    const s=freshSave(content);
    const before = structuredClone(s.inventory);
    const sample=content.raw.items.items.find(i=>i.slot==='dress' && i.price>0)!;
    const look=trialLook(subjectLook(s,'self',content),sample);
    const props = { balloons:{ x:83,y:105 }, bouquet:{ x:154,y:302 } };
    const fields={ look, background:'starry', pose:'stand', expression:'smile', stickers:[] } as const;
    const svg=composePhotoSVG({...fields, stickers:[], content, stickerArt:()=>'', caption:'<img> & 纪念照',
      portrait:{player:'centre',trial:true,lights:[0,100],props,stars:3,guest:{mark:'right',look:subjectLook(s,'chloe',content)},
        pet:{state:s.pet,mark:'left',held:true}}});
    expect(isSafeSvg(svg)).toBe(true);
    expect(svg).toContain('data-hug-pet');
    expect(svg).toContain('data-photo-drag="guest"');
    expect(svg).toContain('Try-on');
    expect(svg).not.toContain('<img>');
    const sampleWand=composePhotoSVG({...fields, stickers:[], content, stickerArt:()=>'',
      portrait:{player:'centre',trial:true,lights:[50,50],props,stars:0,equipment:{leftHandheldId:'wand_star'}}});
    expect(sampleWand).toContain('data-handheld-id="wand_star"');
    expect(sampleWand).not.toContain('data-hug-pet');
    apply(s,{type:'savePhoto',photo:{...fields,stickers:[],sceneId:'boutique',svg,subjectName:'Our day',createdAt:1}},content);
    expect(s.album[0].look.outfit.dress).toBe(sample.id);
    apply(s,{type:'deletePhoto',photoId:s.album[0].photoId},content);
    expect(s.album).toHaveLength(0);
    expect(s.inventory).toEqual(before);
  });
});
