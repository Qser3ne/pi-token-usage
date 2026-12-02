import type { TimeRange } from '../types.ts';
import { integer } from './protocol.ts';
export function shanghaiTodayRange(now:number):TimeRange {
  integer(now);
  const start=Math.floor((now+28800000)/86400000)*86400000-28800000;
  return {start,end:now,amount:(now-start)/3600000,unit:'h'};
}
