// TachoRO calculation engine — durations in epoch milliseconds.
const HOUR=3600000, DAY=24*HOUR;
const ordered=items=>[...(Array.isArray(items)?items:[])].filter(x=>Number.isFinite(x?.start)).sort((a,b)=>a.start-b.start);
const endAt=(item,stamp)=>Number.isFinite(item.end)?item.end:stamp;
export const overlapDuration=(items,type,from,to,stamp=to)=>ordered(items).reduce((sum,item)=>item.type===type?sum+Math.max(0,Math.min(endAt(item,stamp),to)-Math.max(item.start,from)):sum,0);

// Driving break: 45 min uninterrupted, or 15 min followed by 30 min uninterrupted.
export function drivingTimeSinceBreak(items,stamp){
 let driving=0,first15=false;
 for(const item of ordered(items)){
  const end=endAt(item,stamp),duration=Math.max(0,end-item.start);
  if(item.type==='drive'){driving+=duration;continue;}
  if(item.type!=='rest')continue;
  if(duration>=45*60000){driving=0;first15=false;}
  else if(first15&&duration>=30*60000){driving=0;first15=false;}
  else if(!first15&&duration>=15*60000){first15=true;}
 }
 return driving;
}

// Recognises both a single daily rest of >=9h and the split 3h + 9h rest.
// The 9h part must follow a previous uninterrupted rest of >=3h within 24h.
export function qualifyingDailyRests(items,stamp=Date.now()){
 const rests=ordered(items).filter(x=>x.type==='rest');
 const results=[];
 for(let i=0;i<rests.length;i++){
  const r=rests[i],end=endAt(r,stamp),duration=end-r.start;
  if(Number.isFinite(r.end)&&duration>=9*HOUR&&duration<24*HOUR){
   results.push({start:r.start,end:r.end,duration,split:false});
   continue;
  }
  if(!Number.isFinite(r.end)||duration<9*HOUR)continue;
  const previous=rests.slice(0,i).reverse().find(p=>Number.isFinite(p.end)&&p.end<=r.start&&r.start-p.end<=24*HOUR&&p.end-p.start>=3*HOUR);
  if(previous)results.push({start:previous.start,end:r.end,duration:(r.end-previous.start),split:true});
 }
 return results.sort((a,b)=>a.end-b.end);
}
export function lastQualifyingDailyRest(items,stamp=Date.now()){
 const rests=qualifyingDailyRests(items,stamp);
 return rests.length?rests[rests.length-1]:null;
}

export function drivingByLocalDay(items,stamp,dayStart){
 const totals=new Map();
 for(const item of ordered(items)){if(item.type!=='drive')continue;const end=endAt(item,stamp);let cursor=item.start;
  while(cursor<end){const day=dayStart(cursor),partEnd=Math.min(end,day+DAY);totals.set(day,(totals.get(day)||0)+Math.max(0,partEnd-cursor));cursor=partEnd;}
 }
 return totals;
}
export function currentDailyDriving(items,stamp){
 const all=ordered(items),last=lastQualifyingDailyRest(all,stamp);
 const from=last?last.end:(all[0]?.start??stamp);
 return overlapDuration(all,'drive',from,stamp,stamp);
}
export function extendedDailyPeriodsThisWeek(items,stamp,weekStart){
 const all=ordered(items),week=weekStart(stamp);
 const starts=[all[0]?.start??stamp,...qualifyingDailyRests(all,stamp).map(x=>x.end).filter(t=>t<=stamp)];
 const unique=[...new Set(starts)].sort((a,b)=>a-b);let count=0;
 for(let i=0;i<unique.length;i++){const from=unique[i],to=unique[i+1]??stamp;if(from<week||from>stamp)continue;if(overlapDuration(all,'drive',from,to,stamp)>9*HOUR)count++;}
 return count;
}
export function calculateDrivingStats(items,stamp,dayStart,weekStart){
 const week=weekStart(stamp);
 return {today:overlapDuration(items,'drive',dayStart(stamp),stamp,stamp),week:overlapDuration(items,'drive',week,stamp,stamp),fortnight:overlapDuration(items,'drive',week-7*DAY,stamp,stamp),sinceBreak:drivingTimeSinceBreak(items,stamp),currentDaily:currentDailyDriving(items,stamp),extendedPeriodsThisWeek:extendedDailyPeriodsThisWeek(items,stamp,weekStart)};
}

// Working-time breaks: work = driving + other work; availability is excluded.
// Break portions count only when each uninterrupted portion is at least 15 min.
// A total of 30 min is required after 6–9h work; 45 min when work exceeds 9h.
// A single 15-minute pause must never reset the working-time counter.
export function workingTimeSinceBreak(items,stamp){
 let work=0,qualifyingBreak=0;
 for(const item of ordered(items)){
  const end=endAt(item,stamp),duration=Math.max(0,end-item.start);
  if(item.type==='drive'||item.type==='work'){work+=duration;continue;}
  if(item.type==='rest'&&duration>=15*60000){
   qualifyingBreak+=duration;
   const required=work>9*HOUR?45*60000:30*60000;
   if(qualifyingBreak>=required){work=0;qualifyingBreak=0;}
  }
 }
 return work;
}
