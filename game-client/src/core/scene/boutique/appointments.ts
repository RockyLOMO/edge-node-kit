import type { PhoneInboxDto } from '../../../../../shared/protocol';
import { formatMinuteOfDay, localDateTime } from '../../../../../shared/clock/worldSchedule';
import { isHumanNpcId } from '../../actor/humanNpcs';
import { FASHION_POSTS } from '../../service/fashionPosts';

/** Keep the server's world-time endpoints. Never derive an appointment from local NPC schedules. */
export function presentAppointments(rows:PhoneInboxDto['fashionAppointments'],now:number) {
  return (rows??[]).flatMap(row=>{
    if (row.venueId!=='boutique' || !isHumanNpcId(row.npcId) || !Number.isSafeInteger(row.startWorldMs)
      || !Number.isSafeInteger(row.endWorldMs) || row.startWorldMs<0 || row.endWorldMs>8.64e15
      || row.endWorldMs<=Math.max(row.startWorldMs,now)) return [];
    const post=row.role ? FASHION_POSTS[row.role] : { en:'Weekend runway',zh:'周末秀场' };
    if (!post) return [];
    const start=localDateTime(row.startWorldMs), end=localDateTime(row.endWorldMs);
    const endDate=end.dateKey===start.dateKey ? '' : end.dateKey+' ';
    const when=start.dateKey+' · '+formatMinuteOfDay(start.minuteOfDay)+' – '+endDate+formatMinuteOfDay(end.minuteOfDay);
    return [{...row,when,en:post.en,zh:post.zh}];
  });
}
