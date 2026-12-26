import { hashSeed } from '../../rng';
import type { EnvironmentSnapshot } from '../weather/worldEnvironment';
import type { NpcPlacement } from './npcRuntime';

/** Only temporary, freely available resident wardrobe pieces. The saved outfit remains authoritative. */
const jackets={
  rain:['outerwear_pond_p19','outerwear_kite_p19'],
  snow:['outerwear_stand_p14','outerwear_shawl_p20'],
  sun:['outerwear_mint_crop_p13','outerwear_sketch_p16'],
} as const;
export type OutdoorWeather=keyof typeof jackets;

export function outdoorWeather(weather:Pick<EnvironmentSnapshot,'effective'|'effectiveTemperatureC'>, minute:number):OutdoorWeather|undefined {
  const {effective,effectiveTemperatureC}=weather;
  if (effective.phenomenon==='snow') return 'snow';
  if (effective.phenomenon==='rain' || effective.phenomenon==='sleet') return 'rain';
  if (effective.phenomenon==='clear' && minute>=9*60 && minute<17*60 && (effectiveTemperatureC??0)>=30) return 'sun';
}

export interface OutdoorPresentation {
  readonly outerwear?:string;
  readonly umbrella?:boolean;
  readonly watering?:boolean;
}
const working=new Set<NpcPlacement['activity']>(['work','stock','serve','food_service','clean']);

/** Resolve the presentation only for actors on the outdoor walkway. A lease, seat, crossing or job owns its own pose. */
export function residentOutdoors(id:string,placement:NpcPlacement,weather:OutdoorWeather|undefined,
  shaded:boolean,watering:boolean):OutdoorPresentation|undefined {
  if ((!weather && !watering) || placement.seat || placement.kind==='fade' || placement.kind==='offstage' ||
    placement.entryId==='lease' || working.has(placement.activity)) return;
  const care=watering && !placement.seat && placement.kind==='act' && placement.activity==='garden_care' &&
    weather!=='rain' && weather!=='snow';
  if (!weather) return care ? {watering:true} : undefined;
  const options=jackets[weather];
  return {
    outerwear:options[hashSeed(id)%options.length],
    umbrella:weather==='rain' && !shaded,
    watering:care,
  };
}
