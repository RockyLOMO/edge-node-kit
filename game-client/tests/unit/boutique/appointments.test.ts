import { describe, expect, it } from 'vitest';
import { presentAppointments } from '../../../src/core/scene/boutique/appointments';
import { FASHION_POSTS } from '../../../src/core/service/fashionPosts';

const start=Date.parse('2026-12-26T18:30:00+08:00');
const visit={npcId:'chloe',venueId:'boutique' as const,startWorldMs:start,endWorldMs:start+15*60000};
describe('Fashion reminders in the phone',()=>{
  it('presents the server time window and role without inventing a booking',()=>{
    expect(presentAppointments(undefined,start)).toEqual([]);
    expect(presentAppointments([visit],start)).toMatchObject([{npcId:'chloe',when:'2026-12-26 · 18:30 – 18:45',en:'Weekend runway'}]);
    const role='boutique_stylist' as const;
    expect(presentAppointments([{...visit,role}],start-1)[0].en).toBe(FASHION_POSTS[role].en);
    const night=Date.parse('2026-12-26T23:59:00+08:00');
    expect(presentAppointments([{...visit,role,startWorldMs:night,endWorldMs:night+120000}],night)[0].when)
      .toBe('2026-12-26 · 23:59 – 2026-12-27 00:01');
  });
  it('never displays an expired, invalid or non-human invitation',()=>{
    expect(presentAppointments([visit],visit.endWorldMs)).toEqual([]);
    expect(presentAppointments([{...visit,npcId:'pet'},{...visit,endWorldMs:NaN},
      {...visit,startWorldMs:visit.endWorldMs}],start)).toEqual([]);
  });
});
