// TachoRO compliance engine. All durations are milliseconds.
// This is an advisory calculator; missing/imported activities and national exceptions must be checked.
const H=3600000, M=60000, D=24*H;
const TYPES=new Set(['drive','work','available','rest','stationary']);
const norm=items=>(Array.isArray(items)?items:[])
 .filter(x=>x&&Number.isFinite(x.start)&&TYPES.has(x.type))
 .map(x=>({...x,end:Number.isFinite(x.end)?Math.max(x.start,x.end):undefined}))
 .sort((a,b)=>a.start-b.start);
const endOf=(x,now)=>Number.isFinite(x.end)?x.end:now;
const duration=(x,now)=>Math.max(0,endOf(x,now)-x.start);
export function overlapDuration(items,type,from,to,stamp=to){
 return norm(items).reduce((sum,x)=>x.type===type?sum+Math.max(0,Math.min(endOf(x,stamp),to)-Math.max(x.start,from)):sum,0);
}
export function restRuns(items,stamp=Date.now()){
 const runs=[];
 for(const x of norm(items).filter(x=>x.type==='rest')){
  const end=endOf(x,stamp),last=runs[runs.length-1];
  if(last&&x.start<=last.end){last.end=Math.max(last.end,end);last.parts.push(x);}
  else runs.push({start:x.start,end,parts:[x]});
 }
 return runs;
}
function isBreakRun(r){return r.end-r.start>=15*M;}
export function drivingTimeSinceBreak(items,stamp=Date.now()){
 let driving=0,first15=false;
 for(const x of norm(items)){
  const d=duration(x,stamp);
  if(x.type==='drive'){driving+=d;continue;}
  if(x.type!=='rest'||!isBreakRun({start:x.start,end:endOf(x,stamp)}))continue;
  if(d>=45*M){driving=0;first15=false;}
  else if(first15&&d>=30*M){driving=0;first15=false;}
  else if(!first15&&d>=15*M)first15=true;
 }
 return driving;
}
export function qualifyingDailyRests(items,stamp=Date.now()){
 const runs=restRuns(items,stamp).filter(r=>r.end<=stamp&&r.parts.every(x=>Number.isFinite(x.end))),out=[],usedAsSplitSecond=new Set();
 for(let i=0;i<runs.length;i++){
  if(usedAsSplitSecond.has(i))continue;
  const r=runs[i],d=r.end-r.start;
  if(d>=11*H){out.push({start:r.start,end:r.end,duration:d,split:false,reduced:false});continue;}
  if(d>=9*H){out.push({start:r.start,end:r.end,duration:d,split:false,reduced:true});continue;}
  if(d<3*H)continue;
  let secondIndex=-1;
  for(let j=i+1;j<runs.length;j++){
   const n=runs[j];
   if(n.start>=r.end&&n.start-r.end<=24*H&&n.end-r.start<=24*H&&n.end-n.start>=9*H){secondIndex=j;break;}
  }
  if(secondIndex>=0){
   const second=runs[secondIndex];usedAsSplitSecond.add(secondIndex);
   out.push({start:r.start,end:second.end,duration:d+second.end-second.start,elapsed:second.end-r.start,split:true,reduced:false,firstEnd:r.end,secondStart:second.start});
  }
 }
 return out.sort((a,b)=>a.end-b.end);
}
export function lastQualifyingDailyRest(items,stamp=Date.now()){
 const a=qualifyingDailyRests(items,stamp);return a.length?a[a.length-1]:null;
}
export function currentDailyDriving(items,stamp=Date.now()){
 const all=norm(items),last=lastQualifyingDailyRest(all,stamp);
 // Card insertion starts a new driver-card session. Treat it as a hard daily
 // counter boundary even if imported/legacy rest records are fragmented or stale.
 const cardSessionStart=all.reduce((latest,x)=>x.cardSession===true&&x.start<=stamp?Math.max(latest,x.start):latest,-Infinity);
 const restStart=last?last.end:(all[0]?.start??stamp);
 const from=Math.max(restStart,cardSessionStart);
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
export function weeklyCompensationLedger(items,stamp=Date.now(),weekStartFn=t=>{const d=new Date(t);d.setHours(0,0,0,0);d.setDate(d.getDate()-((d.getDay()+6)%7));return d.getTime();}){
 const runs=restRuns(items,stamp).filter(r=>r.end<=stamp&&r.parts.every(x=>Number.isFinite(x.end)));
 const debts=[];
 for(const r of runs){
  const d=r.end-r.start;
  // A later rest of at least 9h may carry compensation above its own 9h minimum.
  let surplus=d>=9*H?d-9*H:0;
  for(const debt of debts.filter(x=>!x.settled&&x.restEnd<r.start).sort((a,b)=>a.dueAt-b.dueAt)){
   if(surplus<=0)break;
   const used=Math.min(surplus,debt.remainingMs);
   debt.remainingMs-=used;surplus-=used;
   if(debt.remainingMs<=0){debt.settled=true;debt.settledAt=r.end;}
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
 const all=norm(items);
 // Inserting the driver's card explicitly starts a fresh working-time spell.
 // This boundary also protects against legacy rest records that were saved
 // without a valid end timestamp or were split by an older app version.
 const cardStart=all.reduce((latest,x)=>x.cardSession===true?Math.max(latest,x.start):latest,-Infinity);
 let work=0,breakCredit=0;
 for(const x of all){
  if(x.start<cardStart)continue;
  const d=duration(x,stamp);
  if(x.type==='drive'||x.type==='work'){work+=d;continue;}
  if(x.type==='rest'&&d>=15*M){
   breakCredit+=d;
   if(breakCredit>=30*M){work=0;breakCredit=0;}
  }
 }
 return work;
}
export function workingBreakCreditSinceDailyRest(items,stamp=Date.now()){
 const all=norm(items),last=lastQualifyingDailyRest(all,stamp);
 const cardStart=all.reduce((latest,x)=>x.cardSession===true&&x.start<=stamp?Math.max(latest,x.start):latest,-Infinity);
 const from=Math.max(last?last.end:(all[0]?.start??stamp),cardStart);
 const workMs=totalWorkingTime(all,from,stamp,stamp);
 const breakCreditMs=restRuns(all,stamp).filter(r=>r.start>=from&&r.end<=stamp&&r.end-r.start>=15*M).reduce((sum,r)=>sum+r.end-r.start,0);
 const requiredMs=workMs>9*H?45*M:workMs>6*H?30*M:0;
 return {workMs,breakCreditMs,requiredMs,deficitMs:Math.max(0,requiredMs-breakCreditMs)};
}
export function totalWorkingTime(items,from,to,stamp=to){
 const all=norm(items);return ['drive','work'].reduce((sum,type)=>sum+overlapDuration(all,type,from,to,stamp),0);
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
function overlapsNightWindow(start,end,nightStart=0,nightEnd=4){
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
export function nightWorkInRolling24h(items,stamp=Date.now(),nightStart=0,nightEnd=4){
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
 const debts=weeklyCompensationLedger(all,stamp,weekStartFn),workWeek=weeklyWorkingTime(all,stamp,weekStartFn),rolling=rollingFourMonthWorkingTime(all,stamp);
 return {
  drivingSinceBreak:drivingTimeSinceBreak(all,stamp),workingSinceBreak:workingTimeSinceBreak(all,stamp),
  dailyDriving:daily,weeklyDriving:overlapDuration(all,'drive',week,stamp,stamp),
  fortnightDriving:overlapDuration(all,'drive',week-7*D,stamp,stamp),
  extensionsUsed:extendedDailyPeriodsThisWeek(all,stamp,weekStartFn),
  dailyRest:lastDaily,dailyRestDeadline:lastDaily?lastDaily.end+12*H:null,
  weeklyRest:lastWeekly,weeklyRestDeadline:lastWeekly?lastWeekly.end+6*D:null,
  weeklyCompensations:debts,reducedDailyRestsSinceWeekly:reducedDailyRestsSinceWeekly(all,stamp),weeklyWorking:workWeek,rollingFourMonthAverage:rolling.averagePerWeekMs,
  nightWorkRolling24h:nightWorkInRolling24h(all,stamp),workingBreakCredit:workingBreakCreditSinceDailyRest(all,stamp)
 };
}
