import test from 'node:test';
import assert from 'node:assert/strict';
import {drivingTimeSinceBreak,workingTimeSinceBreak,currentDailyDriving,qualifyingDailyRests,weeklyCompensationLedger,weeklyWorkingTime,nightWorkInRolling24h,workingBreakCreditSinceDailyRest,weeklyRestPeriods,extendedDailyPeriodsThisWeek} from '../tachoEngine.js';
const H=3600000,M=60000,D=24*H,base=Date.UTC(2026,0,5);
const seg=(type,a,b,extra={})=>({type,start:base+a,end:base+b,...extra});
const monday=t=>{const d=new Date(t);d.setUTCHours(0,0,0,0);d.setUTCDate(d.getUTCDate()-((d.getUTCDay()+6)%7));return d.getTime();};
test('45 minute continuous break resets driving',()=>assert.equal(drivingTimeSinceBreak([seg('drive',0,4*H),seg('rest',4*H,4*H+45*M),seg('drive',4*H+45*M,6*H)],base+6*H),1.25*H));
test('15 plus 30 break resets driving',()=>assert.equal(drivingTimeSinceBreak([seg('drive',0,2*H),seg('rest',2*H,2*H+15*M),seg('drive',2*H+15*M,3*H),seg('rest',3*H,3*H+30*M),seg('drive',3*H+30*M,4*H+30*M)],base+4.5*H),1*H));
test('two 15 minute breaks do not satisfy 15 plus 30',()=>assert.equal(drivingTimeSinceBreak([seg('drive',0,H),seg('rest',H,H+15*M),seg('drive',H+15*M,2*H),seg('rest',2*H,2*H+15*M),seg('drive',2*H+15*M,3*H)],base+3*H),2.5*H));
test('work and availability do not count as a driving break',()=>assert.equal(drivingTimeSinceBreak([seg('drive',0,H),seg('work',H,H+H),seg('available',2*H,3*H),seg('drive',3*H,4*H)],base+4*H),2*H));
test('daily split rest requires 3h then 9h and counts once as normal',()=>{const r=qualifyingDailyRests([seg('rest',0,3*H),seg('work',3*H,5*H),seg('rest',5*H,14*H)],base+14*H);assert.equal(r.length,1);assert.equal(r[0].split,true);assert.equal(r[0].reduced,false);});
test('reduced weekly rest creates 21h debt and later 12h compensation',()=>{const xs=[seg('rest',0,24*H),seg('work',24*H,25*H),seg('rest',25*H,37*H)];const d=weeklyCompensationLedger(xs,base+40*H,monday);assert.equal(d.length,1);assert.equal(d[0].remainingMs,18*H);});
test('weekly working time counts driving and other work, not availability',()=>assert.equal(weeklyWorkingTime([seg('drive',0,10*H),seg('work',10*H,20*H),seg('available',20*H,30*H)],base+30*H,monday),20*H));
test('night work activates the 10h cap for all work in the rolling 24h',()=>assert.equal(nightWorkInRolling24h([seg('work',0,8*H)],base+8*H,0,4),8*H));
test('work break needs 30 min in qualifying parts after six hours',()=>assert.equal(workingTimeSinceBreak([seg('work',0,6*H),seg('rest',6*H,6*H+15*M),seg('work',6*H+15*M,7*H)],base+7*H),6.75*H));

test('more than nine hours of daily work requires 45 minutes of qualifying breaks',()=>{const xs=[seg('work',0,9.5*H),seg('rest',9.5*H,10*H)];const x=workingBreakCreditSinceDailyRest(xs,base+10*H);assert.equal(x.requiredMs,45*M);assert.equal(x.breakCreditMs,30*M);assert.equal(x.deficitMs,15*M);});

test('an ongoing 30h rest is not counted as a completed weekly rest',()=>assert.equal(weeklyRestPeriods([{type:'rest',start:base}],base+30*H).length,0));

test('10h extension is counted in the week when the ninth driving hour is crossed',()=>{const xs=[seg('drive',-8*H,2*H)];assert.equal(extendedDailyPeriodsThisWeek(xs,base+2*H,monday),1);});


test('113h rest and card insertion reset daily driving despite old 5.5h drive',()=>{const xs=[seg('drive',-119*H,-113.5*H),seg('rest',-113*H,0),{type:'work',start:0,end:10*M,cardSession:true},seg('drive',10*M,40*M)];assert.equal(currentDailyDriving(xs,40*M),30*M);});
