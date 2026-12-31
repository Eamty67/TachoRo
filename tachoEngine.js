// TachoRO compliance engine. All durations are milliseconds.
// This is an advisory calculator; missing/imported activities and national exceptions must be checked.
const H=3600000, M=60000, D=24*H;
const TYPES=new Set(['drive','work','available','rest','stationary']);
const norm=items=>(Array.isArray(items)?items:[])
 .filter(x=>x&&Number.isFinite(x.start)&&TYPES.has(x.type))
 .map(x=>({...x,end:Number.isFinite(x.end)?Math.max(x.start,x.end):undefined}))
 .sort((a,b)=>a.start-b.start);
const endOf=(x,now)=>Number.isFinite(x.end)?x.end:now;
export function isCardOutRestLocked(state){return state?.cardIn===false&&state?.active?.type==='rest'&&state?.active?.source==='CARD_SCOS_REPAUS_BLOCAT';}
export function cardOutRestFrom(previous,stamp){
 if(previous?.type==='rest'&&Number.isFinite(previous.start))return {...previous,source:'CARD_SCOS_REPAUS_BLOCAT',manualRest:true,restPurpose:previous.restPurpose||'NESELECTAT'};
 return {type:'rest',start:stamp,restPurpose:'NESELECTAT',source:'CARD_SCOS_REPAUS_BLOCAT',manualRest:true};
}
const duration=(x,now)=>Math.max(0,endOf(x,now)-x.start);
export function overlapDuration(items,type,from,to,stamp=to){
 const spans=norm(items).filter(x=>x.type===type).map(x=>[Math.max(x.start,from),Math.min(endOf(x,stamp),to)]).filter(([a,b])=>b>a).sort((a,b)=>a[0]-b[0]);
 let total=0,start=null,end=null;
 for(const [a,b] of spans){if(start===null){start=a;end=b;}else if(a<=end)end=Math.max(end,b);else{total+=end-start;start=a;end=b;}}
 return total+(start===null?0:end-start);
}
export function restRuns(items,stamp=Date.now()){
 const all=norm(items),rests=all.filter(x=>x.type==='rest'),interruptions=all.filter(x=>x.type!=='rest'),fragments=[];
 // A rest/break is uninterrupted only while no driving, work or availability is recorded.
 for(const x of rests){
  let spans=[[x.start,endOf(x,stamp)]];
  for(const y of interruptions){
   const cutStart=y.start,cutEnd=endOf(y,stamp),next=[];
   for(const [a,b] of spans){
    if(cutEnd<=a||cutStart>=b){next.push([a,b]);continue;}
    if(cutStart>a)next.push([a,Math.min(cutStart,b)]);
    if(cutEnd<b)next.push([Math.max(cutEnd,a),b]);
   }
   spans=next;
   if(!spans.length)break;
  }
  for(const [start,end] of spans)if(end>start)fragments.push({start,end,parts:[x]});
 }
 fragments.sort((a,b)=>a.start-b.start);
 const runs=[];
 for(const part of fragments){
  const last=runs[runs.length-1];
  if(last&&part.start<=last.end){last.end=Math.max(last.end,part.end);last.parts.push(...part.parts);}
  else runs.push({...part,parts:[...part.parts]});
 }
 return runs;
}
function timelineWithRestRuns(items,stamp){
 const all=norm(items).filter(x=>x.type!=='rest');
 return [...all,...restRuns(items,stamp).map(r=>({type:'rest',start:r.start,end:r.end}))].sort((a,b)=>a.start-b.start||a.end-b.end);
}
function isBreakRun(r){return r.end-r.start>=15*M;}
export function drivingTimeSinceBreak(items,stamp=Date.now()){
 let driving=0,first15=false;
 for(const x of timelineWithRestRuns(items,stamp)){
  const d=duration(x,stamp);
  if(x.type==='drive'){driving+=d;continue;}
  if(x.type!=='rest'||d<15*M)continue;
  if(d>=45*M){driving=0;first15=false;}
  else if(first15&&d>=30*M){driving=0;first15=false;}
  else if(!first15)first15=true;
 }
 return driving;
}
export function qualifyingDailyRests(items,stamp=Date.now()){
 const all=norm(items),runs=restRuns(all,stamp).filter(r=>r.end<=stamp&&r.parts.every(x=>Number.isFinite(x.end)));
 const firstDuty=all[0]?.start??runs[0]?.start??stamp;
 const out=[];let referenceStart=firstDuty,index=0,guard=0;
 while(referenceStart<stamp&&guard++<runs.length+2){
  const windowEnd=referenceStart+24*H;let found=null,foundIndex=-1;
  for(let i=index;i<runs.length;i++){
   const r=runs[i];if(r.end<=referenceStart)continue;
   const portion=Math.max(0,Math.min(r.end,windowEnd)-Math.max(r.start,referenceStart));
   const total=r.end-r.start;
   // A weekly rest also ends the daily-driving reference period.
   if(total>=24*H){found={start:r.start,end:r.end,duration:total,portionWithin24h:portion,split:false,reduced:false,weekly:true};foundIndex=i;break;}
   if(portion>=9*H){
    found={start:r.start,end:r.end,duration:total,portionWithin24h:portion,split:false,reduced:portion<11*H};foundIndex=i;break;
   }
   if(portion>=3*H&&total<9*H){
    for(let j=i+1;j<runs.length;j++){
     const n=runs[j];if(n.start<r.end)continue;
     const secondPortion=Math.max(0,Math.min(n.end,windowEnd)-Math.max(n.start,referenceStart));
     if(secondPortion>=9*H){
      found={start:r.start,end:n.end,duration:total+(n.end-n.start),elapsed:n.end-r.start,portionWithin24h:portion+secondPortion,split:true,reduced:false,firstEnd:r.end,secondStart:n.start};foundIndex=j;break;
     }
    }
    if(found)break;
   }
  }
  if(found){out.push(found);referenceStart=found.end;index=foundIndex+1;continue;}
  // If a 9h+ rest began too late to qualify in this 24h window, do not
  // reset the daily driving counter; resume the next reference period at
  // the end of that rest so later periods can still be assessed.
  let skipped=-1;
  for(let i=index;i<runs.length;i++)if(runs[i].start>=referenceStart&&runs[i].end-runs[i].start>=9*H){skipped=i;break;}
  if(skipped<0)break;
  referenceStart=runs[skipped].end;index=skipped+1;
 }
 return out.sort((a,b)=>a.end-b.end);
}
export function lastQualifyingDailyRest(items,stamp=Date.now()){
 const a=qualifyingDailyRests(items,stamp);return a.length?a[a.length-1]:null;
}
export function currentDailyDriving(items,stamp=Date.now()){
 const all=norm(items),last=lastQualifyingDailyRest(all,stamp);
 // A card insertion is not a legal daily-rest boundary. Only a completed
 // qualifying daily/weekly rest can reset the daily driving calculation.
 const from=last?last.end:(all[0]?.start??stamp);
 return overlapDuration(all,'drive',from,stamp,stamp);
}
export function extendedDailyPeriodsThisWeek(items,stamp=Date.now(),weekStartFn=t=>{const d=new Date(t);d.setHours(0,0,0,0);d.setDate(d.getDate()-((d.getDay()+6)%7));return d.getTime();}){
 const all=norm(items),week=weekStartFn(stamp),rests=qualifyingDailyRests(all,stamp);
 let cursor=all[0]?.start??stamp,count=0;
 const countExtension=(from,to)=>{
  if(to<=from)return;
  let accumulated=0;
  for(const x of all){
   if(x.type!=='drive')continue;
   const start=Math.max(from,x.start),end=Math.min(to,endOf(x,stamp));
   if(end<=start)continue;
   const part=end-start;
   if(accumulated<=9*H&&accumulated+part>9*H){
    const crossedAt=start+(9*H-accumulated);
    if(crossedAt>=week&&crossedAt<=stamp)count++;
    return;
   }
   accumulated+=part;
  }
 };
 for(const rest of rests){
  if(rest.start>cursor)countExtension(cursor,rest.start);
  cursor=Math.max(cursor,rest.end);
 }
 countExtension(cursor,stamp);
 return count;
}
export function reducedDailyRestsSinceWeekly(items,stamp=Date.now()){
 const daily=qualifyingDailyRests(items,stamp),weekly=weeklyRestPeriods(items,stamp);
 const lastWeekly=weekly[weekly.length-1];
 const from=lastWeekly?lastWeekly.end:-Infinity;
 return daily.filter(r=>r.reduced&&r.start>=from).length;
}
export function weeklyRestPeriods(items,stamp=Date.now()){
 return restRuns(items,stamp).filter(r=>r.end<=stamp&&r.parts.every(x=>Number.isFinite(x.end))&&r.end-r.start>=24*H)
 .map(r=>({start:r.start,end:r.end,duration:r.end-r.start,reduced:r.end-r.start<45*H,compensationMs:Math.max(0,45*H-(r.end-r.start))}))
 .sort((a,b)=>a.end-b.end);
}
export function weeklyRestPairStatus(items,stamp=Date.now(),weekStartFn=t=>{const d=new Date(t);d.setHours(0,0,0,0);d.setDate(d.getDate()-((d.getDay()+6)%7));return d.getTime();}){
 const all=norm(items),rests=weeklyRestPeriods(all,stamp),first=all[0]?.start;
 if(!Number.isFinite(first))return {historyStart:null,latestCompleted:null,compliant:null,windows:[]};
 const firstWeek=weekStartFn(first),currentWeek=weekStartFn(stamp),windows=[];
 for(let start=firstWeek;start+14*D<=stamp;start+=7*D){
  const end=start+14*D;
  const pair=rests.filter(r=>r.start<end&&r.end>start);
  const hasRegular=pair.some(r=>r.duration>=45*H);
  windows.push({start,end,weeklyRests:pair.length,hasRegular,compliant:pair.length>=2&&hasRegular});
 }
 const latestCompleted=windows.length?windows[windows.length-1]:null;
 const currentStart=currentWeek-7*D,currentEnd=currentStart+14*D;
 const currentPair=rests.filter(r=>r.start<currentEnd&&r.end>currentStart);
 return {historyStart:firstWeek,latestCompleted,compliant:latestCompleted?latestCompleted.compliant:null,windows,current:{start:currentStart,end:currentEnd,weeklyRests:currentPair.length,hasRegular:currentPair.some(r=>r.duration>=45*H)}};
}
export function weeklyCompensationLedger(items,stamp=Date.now(),weekStartFn=t=>{const d=new Date(t);d.setHours(0,0,0,0);d.setDate(d.getDate()-((d.getDay()+6)%7));return d.getTime();}){
 const runs=restRuns(items,stamp).filter(r=>r.end<=stamp&&r.parts.every(x=>Number.isFinite(x.end)));
 const debts=[];
 for(const r of runs){
  const d=r.end-r.start;
  // A later rest of at least 9h may carry compensation above its own 9h minimum.
  let surplus=d>=9*H?d-9*H:0;
  for(const debt of debts.filter(x=>!x.settled&&x.restEnd<r.start).sort((a,b)=>a.dueAt-b.dueAt)){
   if(surplus<=0)break;
   // Weekly-rest compensation must be taken en bloc and attached to one
   // qualifying rest of at least 9h; do not accumulate small surplus chunks.
   if(surplus<debt.remainingMs)break;
   surplus-=debt.remainingMs;debt.remainingMs=0;
   debt.settled=true;debt.settledAt=r.end;
  }
  // Only a qualifying weekly rest creates a weekly-rest compensation debt.
  if(d>=24*H&&d<45*H){
   const startWeek=weekStartFn(r.start),dueAt=weekStartFn(startWeek+21*D)+7*D-1;
   debts.push({restStart:r.start,restEnd:r.end,owedMs:45*H-d,remainingMs:45*H-d,dueAt,overdue:stamp>dueAt,settled:false});
  }
 }
 return debts;
}
export function workingTimeSinceBreak(items,stamp=Date.now()){
 // Merge adjacent rest records, but never merge across work, driving or availability.
 let consecutiveWork=0,workStarted=false;
 for(const x of timelineWithRestRuns(items,stamp)){
  const d=duration(x,stamp);
  if(x.type==='drive'||x.type==='work'){
   consecutiveWork+=d;workStarted=workStarted||d>0;
  }else if(x.type==='rest'&&workStarted&&d>=15*M){
   consecutiveWork=0;
  }
 }
 return consecutiveWork;
}
export function workingBreakCreditSinceDailyRest(items,stamp=Date.now()){
 const all=norm(items),last=lastQualifyingDailyRest(all,stamp);
 const from=last?last.end:(all[0]?.start??stamp);
 let workMs=0,breakCreditMs=0,workStarted=false,consecutiveWorkMs=0,maxConsecutiveWorkMs=0;
 for(const x of timelineWithRestRuns(all,stamp)){
  if(x.start<from)continue;
  const d=duration(x,stamp);
  if(x.type==='drive'||x.type==='work'){
   workMs+=d;consecutiveWorkMs+=d;maxConsecutiveWorkMs=Math.max(maxConsecutiveWorkMs,consecutiveWorkMs);workStarted=workStarted||d>0;
  }else if(x.type==='rest'&&workStarted&&d>=15*M){
   // One uninterrupted rest run counts in full, even if split across saved records.
   breakCreditMs+=d;consecutiveWorkMs=0;
  }
 }
 const requiredMs=workMs>9*H?45*M:workMs>=6*H?30*M:0;
 return {workMs,breakCreditMs,requiredMs,deficitMs:Math.max(0,requiredMs-breakCreditMs),consecutiveWorkMs,maxConsecutiveWorkMs};
}
export function totalWorkingTime(items,from,to,stamp=to){
 const spans=norm(items).filter(x=>x.type==='drive'||x.type==='work').map(x=>[Math.max(x.start,from),Math.min(endOf(x,stamp),to)]).filter(([a,b])=>b>a).sort((a,b)=>a[0]-b[0]);
 let total=0,start=null,end=null;
 for(const [a,b] of spans){if(start===null){start=a;end=b;}else if(a<=end)end=Math.max(end,b);else{total+=end-start;start=a;end=b;}}
 return total+(start===null?0:end-start);
}
export function weeklyWorkingTime(items,stamp=Date.now(),weekStartFn=t=>{const d=new Date(t);d.setHours(0,0,0,0);d.setDate(d.getDate()-((d.getDay()+6)%7));return d.getTime();}){
 const start=weekStartFn(stamp);return totalWorkingTime(items,start,stamp,stamp);
}
export function rollingFourMonthWorkingTime(items,stamp=Date.now()){
 const from=new Date(stamp);from.setMonth(from.getMonth()-4);
 const start=from.getTime(),total=totalWorkingTime(items,start,stamp,stamp);
 const weeks=Math.max(1,(stamp-start)/(7*D));
 return {totalMs:total,weeks,averagePerWeekMs:total/weeks,limitMs:48*H};
}
function overlapsNightWindow(start,end,nightStart=0,nightEnd=7){
 let total=0,cursor=start;
 const ns=Math.max(0,Math.min(23,nightStart))*H,ne=Math.max(1,Math.min(24,nightEnd))*H;
 if(ne<=ns)return 0;
 while(cursor<end){
  const day=new Date(cursor);day.setHours(0,0,0,0);
  const a=day.getTime()+ns,b=day.getTime()+ne;
  total+=Math.max(0,Math.min(end,b)-Math.max(cursor,a));
  cursor=day.getTime()+D;
 }
 return total;
}
export function nightWorkInRolling24h(items,stamp=Date.now(),nightStart=0,nightEnd=7){
 const from=stamp-D,all=norm(items);
 const hasNightWork=all.some(x=>(x.type==='drive'||x.type==='work')&&overlapsNightWindow(Math.max(from,x.start),Math.min(stamp,endOf(x,stamp)),nightStart,nightEnd)>0);
 // If any night work occurs, Article 7 caps total working time in the 24h period,
 // not only the hours physically worked inside the configured night window.
 return hasNightWork?totalWorkingTime(all,from,stamp,stamp):0;
}
export function drivingByLocalDay(items,stamp,dayStartFn=t=>{const d=new Date(t);d.setHours(0,0,0,0);return d.getTime();}){
 const totals=new Map();
 for(const x of norm(items).filter(x=>x.type==='drive')){
  const end=endOf(x,stamp);let cursor=x.start;
  while(cursor<end){const day=dayStartFn(cursor),partEnd=Math.min(end,day+D);totals.set(day,(totals.get(day)||0)+Math.max(0,partEnd-cursor));cursor=partEnd;}
 }
 return totals;
}
export function analyzeCompliance(items,stamp=Date.now(),weekStartFn=t=>{const d=new Date(t);d.setHours(0,0,0,0);d.setDate(d.getDate()-((d.getDay()+6)%7));return d.getTime();}){
 const all=norm(items),week=weekStartFn(stamp),daily=currentDailyDriving(all,stamp),weekly=weeklyRestPeriods(all,stamp);
 const lastWeekly=weekly[weekly.length-1]||null,lastDaily=lastQualifyingDailyRest(all,stamp);
 const weeklyPair=weeklyRestPairStatus(all,stamp,weekStartFn),debts=weeklyCompensationLedger(all,stamp,weekStartFn),workWeek=weeklyWorkingTime(all,stamp,weekStartFn),rolling=rollingFourMonthWorkingTime(all,stamp);
 return {
  drivingSinceBreak:drivingTimeSinceBreak(all,stamp),workingSinceBreak:workingTimeSinceBreak(all,stamp),
  dailyDriving:daily,weeklyDriving:overlapDuration(all,'drive',week,stamp,stamp),
  fortnightDriving:overlapDuration(all,'drive',week-7*D,stamp,stamp),
  extensionsUsed:extendedDailyPeriodsThisWeek(all,stamp,weekStartFn),
  dailyRest:lastDaily,dailyRestDeadline:lastDaily?lastDaily.end+12*H:null,
  weeklyRest:lastWeekly,weeklyRestDeadline:lastWeekly?lastWeekly.end+6*D:null,weeklyRestPair:weeklyPair,
  weeklyCompensations:debts,reducedDailyRestsSinceWeekly:reducedDailyRestsSinceWeekly(all,stamp),weeklyWorking:workWeek,rollingFourMonthAverage:rolling.averagePerWeekMs,
  nightWorkRolling24h:nightWorkInRolling24h(all,stamp),workingBreakCredit:workingBreakCreditSinceDailyRest(all,stamp)
 };
}
