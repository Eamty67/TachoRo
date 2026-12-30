import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Modal, Platform, ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View, Vibration } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Location from 'expo-location';
import * as TaskManager from 'expo-task-manager';
import * as Notifications from 'expo-notifications';
import * as Speech from 'expo-speech';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system/legacy';
import * as Print from 'expo-print';
import * as Sharing from 'expo-sharing';
import { parseCard, parseVehicleUnit, daySummary, analyzeDrivingTimes, verifyCard } from 'dddparser';
import { StatusBar } from 'expo-status-bar';
import { isCardOutRestLocked, drivingTimeSinceBreak, workingTimeSinceBreak, currentDailyDriving, extendedDailyPeriodsThisWeek, lastQualifyingDailyRest, qualifyingDailyRests, weeklyRestPeriods, weeklyRestPairStatus, weeklyCompensationLedger, weeklyWorkingTime, rollingFourMonthWorkingTime, nightWorkInRolling24h, reducedDailyRestsSinceWeekly, workingBreakCreditSinceDailyRest } from './tachoEngine';

Notifications.setNotificationHandler({handleNotification: async () => ({shouldShowAlert:true,shouldPlaySound:true,shouldSetBadge:false})});
const KEY='tachoro_state_v2', H=3600000, DAY=24*H;
const BACKGROUND_TASK='TACHORO_BACKGROUND_LOCATION';
const ANALYSIS_COLORS={drive:'#dc2626',work:'#2563eb',available:'#d97706',rest:'#16834a'};
const TYPES=[
{id:'drive',label:'CONDUS',symbol:'',color:'#dc2626'},
{id:'work',label:'ALTE ACTIVITĂȚI',symbol:'⚒',color:'#2563eb'},
{id:'available',label:'DISPONIBILITATE',symbol:'◩',color:'#d97706'},
{id:'rest',label:'REPAUS',symbol:'▱',color:'#7c3aed'}];
const now=()=>Date.now();
const haversineMeters=(a,b)=>{if(!a||!b)return 0;const rad=x=>x*Math.PI/180,R=6371000,dLat=rad(b.latitude-a.latitude),dLon=rad(b.longitude-a.longitude),v=Math.sin(dLat/2)**2+Math.cos(rad(a.latitude))*Math.cos(rad(b.latitude))*Math.sin(dLon/2)**2;return 2*R*Math.atan2(Math.sqrt(v),Math.sqrt(1-v));};
const dayStart=t=>{const d=new Date(t);d.setHours(0,0,0,0);return d.getTime();};
const weekStart=t=>{const d=new Date(t);d.setHours(0,0,0,0);d.setDate(d.getDate()-((d.getDay()+6)%7));return d.getTime();};
const fmt=ms=>{const m=Math.max(0,Math.floor(ms/60000));return String(Math.floor(m/60)).padStart(2,'0')+':'+String(m%60).padStart(2,'0');};

let speechQueue=Promise.resolve();

function speakAttempt(message,language,voice){
  return new Promise(resolve=>{
    let finished=false;
    const timeout=setTimeout(()=>finish(false),15000);
    const finish=ok=>{
      if(finished)return;
      finished=true;
      clearTimeout(timeout);
      resolve(ok);
    };
    const options={
      rate:0.92,
      pitch:1.0,
      volume:1.0,
      onDone:()=>finish(true),
      onStopped:()=>finish(false),
      onError:()=>finish(false)
    };
    if(language)options.language=language;
    if(voice)options.voice=voice;
    try{Speech.speak(message,options);}catch(error){finish(false);}
  });
}

function speakRomanian(message){
  const text=String(message||'').trim();
  if(!text)return Promise.resolve(false);
  const speak=async()=>{
    try{await Speech.stop();}catch(error){}
    let romanianVoice=null;
    try{
      const voices=await Speech.getAvailableVoicesAsync();
      romanianVoice=voices.find(voice=>/^ro(?:-|$)/i.test(String(voice.language||'')))?.identifier||null;
    }catch(error){}
    const attempts=[
      ...(romanianVoice?[{voice:romanianVoice}]:[]),
      {language:'ro-RO'},
      {language:'ro'},
      {language:null}
    ];
    for(const attempt of attempts){
      try{await Speech.stop();}catch(error){}
      if(await speakAttempt(text,attempt.language,attempt.voice))return true;
    }
    return false;
  };
  const queued=speechQueue.then(speak,speak);
  speechQueue=queued.catch(()=>false);
  return queued;
}

async function scheduleBreakNotifications(){
  const notices=[
    [15,'Repaus — au trecut 15 minute','Au trecut 15 minute de repaus. Repausul continuă; nu este schimbată activitatea.'],
    [45,'Repaus de 45 de minute','Au trecut 45 de minute. Repausul manual continuă până când vehiculul se deplasează.']
  ];
  const ids=[];
  for(const [minutes,title,body] of notices){
    try{const id=await Notifications.scheduleNotificationAsync({content:{title,body,sound:'default',channelId:'tachoro-sound',priority:Notifications.AndroidNotificationPriority.MAX},trigger:{type:Notifications.SchedulableTriggerInputTypes.TIME_INTERVAL,seconds:minutes*60,channelId:'tachoro-sound'}});ids.push(id);}catch(e){}
  }
  return ids;
}

async function cancelBreakNotifications(active){
  for(const id of active?.breakNotificationIds||[])try{await Notifications.cancelScheduledNotificationAsync(id);}catch(e){}
}
const durationAt=(items,type,from,to)=>items.reduce((sum,s)=>s.type===type?sum+Math.max(0,Math.min(s.end||to,to)-Math.max(s.start,from)):sum,0);
const sorted=a=>[...a].sort((x,y)=>x.start-y.start);
const ACTIVITY_GRAPH_COLORS={drive:'#dc2626',rest:'#7c3aed',break:'#16a34a',work:'#2563eb',available:'#d97706',stationary:'#64748b'};
const activityKind=s=>s.type==='drive'?'drive':s.type==='rest'?(s.break45?'break':'rest'):s.type==='work'?'work':s.type==='available'?'available':s.type==='stationary'?'stationary':null;
const periodDuration=(items,kind,from,to)=>items.reduce((sum,s)=>{const start=Math.max(s.start,from),end=Math.min(s.end||to,to);if(end<=start)return sum;if(s.type==='rest'&&s.break45){const breakEnd=Math.min(s.end||to,s.start+45*60000);if(kind==='break')return sum+Math.max(0,Math.min(end,breakEnd)-start);if(kind==='rest')return sum+Math.max(0,end-Math.max(start,breakEnd));}return activityKind(s)===kind?sum+end-start:sum;},0);
const periodDays=(items,from,count,to)=>Array.from({length:count},(_,i)=>{const start=from+i*DAY,end=Math.min(start+DAY,to);return {start,end,drive:periodDuration(items,'drive',start,end),rest:periodDuration(items,'rest',start,end),pause:periodDuration(items,'break',start,end),other:periodDuration(items,'work',start,end)+periodDuration(items,'stationary',start,end),available:periodDuration(items,'available',start,end)};});
const dayShort=t=>new Date(t).toLocaleDateString('ro-RO',{weekday:'short',day:'2-digit'});

const dateLabel=t=>new Date(t).toLocaleString('ro-RO',{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'});
const dateInput=t=>{const d=new Date(t),p=n=>String(n).padStart(2,'0');return p(d.getDate())+'.'+p(d.getMonth()+1)+'.'+d.getFullYear()+' '+p(d.getHours())+':'+p(d.getMinutes());};
const parseDateInput=s=>{const m=String(s).trim().match(/^(\d{2})\.(\d{2})\.(\d{4})\s+(\d{2}):(\d{2})$/);if(!m)return null;const d=new Date(Number(m[3]),Number(m[2])-1,Number(m[1]),Number(m[4]),Number(m[5]));if(d.getFullYear()!==Number(m[3])||d.getMonth()!==Number(m[2])-1||d.getDate()!==Number(m[1])||d.getHours()!==Number(m[4])||d.getMinutes()!==Number(m[5]))return null;return d.getTime();}

async function runBackgroundAlerts(state, stamp) {
  const sessions = Array.isArray(state.sessions) ? state.sessions : [];
  const active = state.active || null;
  if(isCardOutRestLocked(state)){state.alerted={};return;}
  const all = active ? [...sessions, active] : sessions;
  const alerted = state.alerted && typeof state.alerted === 'object' ? state.alerted : {};
  const duration = (type, from, to) => all.reduce((sum, item) => item.type === type
    ? sum + Math.max(0, Math.min(item.end || to, to) - Math.max(item.start, from)) : sum, 0);
  const drivingSinceBreak = drivingTimeSinceBreak(all, stamp);
  const workingSinceBreak = workingTimeSinceBreak(all, stamp);
  const today = dayStart(stamp), week = weekStart(stamp), twoWeeks = week - 7 * DAY;
  const todayDrive = currentDailyDriving(all, stamp);
  const weekDrive = duration('drive', week, stamp);
  const fortnightDrive = duration('drive', twoWeeks, stamp);
  const workWeek = weeklyWorkingTime(all,stamp,weekStart);
  const rollingWork = rollingFourMonthWorkingTime(all,stamp);
  const nightWork = nightWorkInRolling24h(all,stamp,state.nightStartHour??0,state.nightEndHour??7);
  const weeklyPair=weeklyRestPairStatus(all,stamp,weekStart);
  const extensionsLeft = Math.max(0, 2 - extendedDailyPeriodsThisWeek(all, stamp, weekStart));
  const rests = all.filter(item => item.type === 'rest' && item.end && item.end > item.start).sort((a,b)=>a.start-b.start);
  const lastQualifyingRest = lastQualifyingDailyRest(all, stamp);
  const lastWeeklyRest = rests.filter(item => item.end-item.start >= 24*H).slice(-1)[0];
  const compensationDebts=weeklyCompensationLedger(all,stamp,weekStart),compensationDue=compensationDebts.filter(d=>!d.settled&&d.remainingMs>0).sort((a,b)=>a.dueAt-b.dueAt)[0]?.dueAt??null,compensationOwed=compensationDebts.reduce((sum,d)=>sum+(d.remainingMs??0),0);
  const dailyRestDeadline = lastQualifyingRest ? lastQualifyingRest.end + 12*H : null;
  const weeklyDeadline = lastWeeklyRest ? lastWeeklyRest.end + 6*DAY : null;
  const dailyRestDue = dailyRestDeadline ? dailyRestDeadline - stamp : null;
  const weeklyDue = weeklyDeadline ? weeklyDeadline - stamp : null;
  const checks = [
    [state.alertBreak !== false && workBreak.workMs >= 5.5*H && workBreak.breakCreditMs < 30*M, 'eu_work_5h30', 'Mai ai 30 de minute până la pragul de 6 ore de muncă', 'Ai acumulat 5 ore și 30 de minute de muncă. Întrerupe munca înainte de 6 ore consecutive și asigură pauza totală cerută: minimum 30 de minute în segmente de cel puțin 15 minute dacă lucrezi între 6 și 9 ore.'],
    [state.alertBreak !== false && (workingSinceBreak >= 6*H || workBreak.workMs >= 6*H && workBreak.breakCreditMs < 30*M), 'eu_work_6h', 'Pauză obligatorie pentru timpul de muncă', 'Ai ajuns la 6 ore de muncă fără pauza calificată necesară. Oprește în siguranță și completează cel puțin 30 de minute de pauză în segmente de minimum 15 minute. Dacă timpul total de muncă depășește 9 ore, totalul pauzelor trebuie să fie de 45 de minute.'],
    [state.alertBreak !== false && workingSinceBreak >= 9*H, 'eu_work_9h', 'Pauză de 45 de minute necesară', 'Ai depășit 9 ore de muncă. Asigură-te că ai efectuat pauzele necesare, în total cel puțin 45 de minute, în perioade de minimum 15 minute.'],
    [state.alertBreak !== false && workingBreakCreditSinceDailyRest(all,stamp).workMs >= 8.5*H && workingBreakCreditSinceDailyRest(all,stamp).breakCreditMs < 45*60000, 'eu_work_45_due_30', 'Mai ai 30 de minute până la cerința de 45 de minute', 'Ai acumulat 8 ore și 30 de minute de muncă. Dacă depășești 9 ore, pauzele trebuie să însumeze 45 de minute în segmente de minimum 15 minute.'],
    [state.alertBreak !== false && workingBreakCreditSinceDailyRest(all,stamp).workMs > 9*H && workingBreakCreditSinceDailyRest(all,stamp).deficitMs > 0, 'eu_work_45_due', 'Pauză suplimentară de lucru necesară', 'Ai depășit 9 ore de muncă și nu ai acumulat 45 de minute de pauză calificată.'],
    [state.alertBreak !== false && drivingSinceBreak >= 4.25*H, 'eu_drive_4h15', 'Mai ai 15 minute până la pauza obligatorie', 'Ai condus 4 ore și 15 minute. În 15 minute trebuie să începi pauza de 45 de minute sau schema 15 + 30. Caută un loc sigur pentru oprire.'], 
    [state.alertBreak !== false && drivingSinceBreak >= 4.5*H, 'eu_drive_4h30', 'Limită legală de 4 ore și 30 de minute', 'Oprește conducerea acum. Efectuează pauza de 45 de minute sau, dacă este cazul, partea rămasă conform regulii 15 plus 30 de minute.'],
    [active?.type === 'rest' && active?.break45 && stamp-active.start >= 15*60000, 'rest45_15', 'Pauza de 45 de minute — 15 minute', 'Au trecut 15 minute din pauză. Continuă repausul până la 45 de minute.'],
    [active?.type === 'rest' && active?.break45 && stamp-active.start >= 45*60000, 'rest45_45', 'Pauza de 45 de minute completă', 'Au trecut 45 de minute. Pauza este completă și poți continua activitatea.'],
    [state.alertDaily !== false && todayDrive >= 8.5*H, 'eu_daily_8h30', 'Mai ai 30 de minute până la limita zilnică normală', 'Ai condus 8 ore și 30 de minute astăzi. Limita normală este de 9 ore. Verifică dacă mai ai dreptul la una dintre cele două prelungiri săptămânale de 10 ore.'],
    [state.alertDaily !== false && todayDrive >= 9*H, 'eu_daily_9h', 'Ai ajuns la 9 ore de condus astăzi', extensionsLeft>0?'Limita normală de 9 ore a fost atinsă. Poți continua cel mult până la 10 ore numai dacă folosești una dintre cele două prelungiri permise.':'Ai folosit deja cele două prelungiri săptămânale. Oprește conducerea.'],
    [state.alertDaily !== false && todayDrive >= 9.75*H && extensionsLeft > 0, 'eu_daily_9h45', 'Mai ai 15 minute până la limita zilnică extinsă', 'Ai condus 9 ore și 45 de minute. Dacă folosești prelungirea permisă, trebuie să închei conducerea cel târziu la 10 ore.'],
    [state.alertDaily !== false && todayDrive >= 10*H, 'eu_daily_10h', 'Limită zilnică extinsă de 10 ore atinsă', 'Oprește conducerea. Ai atins limita zilnică extinsă.'],
    [state.alertWeekly !== false && weekDrive >= 55.5*H, 'eu_week_55h30', 'Mai ai 30 de minute până la limita săptămânală', 'Ai condus 55 de ore și 30 de minute în această săptămână. Limita este de 56 de ore.'],
    [state.alertWeekly !== false && weekDrive >= 56*H, 'eu_week_56h', 'Limită săptămânală de 56 de ore atinsă', 'Oprește conducerea. Ai atins limita maximă de 56 de ore într-o săptămână.'],
    [state.alertWeekly !== false && fortnightDrive >= 89.5*H, 'eu_fortnight_89h30', 'Mai ai 30 de minute până la limita de două săptămâni', 'Ai condus 89 de ore și 30 de minute în două săptămâni. Limita este de 90 de ore.'],
    [state.alertWeekly !== false && fortnightDrive >= 90*H, 'eu_fortnight_90h', 'Limită de 90 de ore în două săptămâni atinsă', 'Oprește conducerea. Ai atins limita maximă de 90 de ore în două săptămâni consecutive.'],
    [state.alertWeekly !== false && workWeek >= 59.5*H, 'eu_work_week_59h30', 'Mai ai 30 de minute până la limita săptămânală de muncă', 'Ai acumulat 59 de ore și 30 de minute de muncă. Limita maximă este 60 de ore.'],
    [state.alertWeekly !== false && workWeek >= 60*H, 'eu_work_week_60h', 'Limită săptămânală de muncă atinsă', 'Ai atins 60 de ore de muncă în săptămâna curentă.'],
    [state.alertWeekly !== false && rollingWork.averagePerWeekMs >= 47.5*H, 'eu_work_avg_47h30', 'Te apropii de media maximă de 48h', 'Media timpului de muncă pe ultimele patru luni a ajuns la 47 ore și 30 de minute pe săptămână.'],
    [state.alertWeekly !== false && rollingWork.averagePerWeekMs >= 48*H, 'eu_work_avg_48h', 'Media maximă de 48h a fost atinsă', 'Media timpului de muncă pe ultimele patru luni a ajuns la 48 de ore pe săptămână.'],
    [state.alertWeekly !== false && nightWork >= 9.5*H, 'eu_night_9h30', 'Mai ai 30 de minute până la limita muncii de noapte', 'Ai acumulat 9 ore și 30 de minute de muncă în intervalul de noapte configurat în ultimele 24 de ore.'],
    [state.alertWeekly !== false && nightWork >= 10*H, 'eu_night_10h', 'Limită de 10 ore pentru munca de noapte', 'Ai atins 10 ore de muncă în intervalul de noapte configurat în ultimele 24 de ore.'],
    [compensationOwed>0&&compensationDue!==null&&compensationDue>stamp&&compensationDue-stamp<=7*DAY, 'eu_comp_due_7d', 'Compensarea repausului săptămânal se apropie de termen', 'Mai ai cel mult 7 zile pentru a efectua compensarea restantă atașată unui repaus de minimum 9 ore.'],
    [compensationOwed>0&&compensationDue!==null&&compensationDue<=stamp, 'eu_comp_overdue', 'Termenul compensării repausului săptămânal a fost depășit', 'Ai compensare de repaus săptămânal restantă. Verifică istoricul și documentele tahografului.'], 
    [state.alertDaily !== false && dailyRestDue !== null && dailyRestDue <= 45*60000 && dailyRestDue > 0, 'eu_daily_rest_due', 'Se apropie termenul repausului zilnic', 'Mai ai cel mult 45 de minute până la termenul conservator de începere a repausului zilnic. Pentru repausul fracționat 3+9, începe prima parte la timp. Începe repausul necesar, conform situației tale.'],
    [state.alertWeekly !== false && weeklyDue !== null && weeklyDue <= 24*H && weeklyDue > 0, 'eu_weekly_rest_due', 'Se apropie termenul repausului săptămânal', 'Se apropie termenul de 6 perioade consecutive de 24 de ore pentru începerea repausului săptămânal. Planifică oprirea și repausul.'],
    [state.alertDaily !== false && dailyRestDue !== null && dailyRestDue <= 0 && active?.type !== 'rest', 'eu_daily_rest_overdue', 'Termenul de începere a repausului zilnic a fost depășit', 'Verifică dacă ai început repausul suficient de devreme pentru a respecta perioada zilnică.'],
    [state.alertWeekly !== false && weeklyDue !== null && weeklyDue <= 0 && active?.type !== 'rest', 'eu_weekly_rest_overdue', 'Termenul de începere a repausului săptămânal a fost depășit', 'Nu ai început repausul săptămânal până la termenul de 6 perioade consecutive de 24 de ore. Verifică istoricul tahografului.']
  ];
  if(weeklyPair.latestCompleted&&!weeklyPair.latestCompleted.compliant)checks.push([true,'eu_weekly_rest_pair_'+weeklyPair.latestCompleted.start,'Verifică repausurile din ultimele două săptămâni','În ultimele două săptămâni înregistrate nu apar două repausuri săptămânale, dintre care cel puțin unul normal de 45 de ore. Verifică istoricul complet și compensările.']);
  const mode = state.alertMode || 'voice_vibrate';
  for (const [condition, key, title, body] of checks) {
    // Pauzele de 15/45 min sunt rostite de verificarea din interfață; taskul de fundal nu trebuie să consume cheia de alertă înainte ca TTS să poată vorbi.
    if (key === 'rest45_15' || key === 'rest45_45') continue;
    if (!condition || alerted[key]) continue;
    alerted[key] = true;
    const useVoice = mode === 'voice' || mode === 'voice_vibrate' || key === 'rest45_15' || key === 'rest45_45';
    const useVibration = state.vibrationOn !== false && (mode === 'vibrate' || mode === 'voice_vibrate' || mode === 'vibrate_beep');
    const useBeep = mode === 'beep' || mode === 'vibrate_beep';
    const channelId = useBeep ? 'tachoro-sound' : useVibration ? 'tachoro-vibrate' : 'tachoro-silent';
    if(key!=='rest45_15'&&key!=='rest45_45'){
      try { await Notifications.scheduleNotificationAsync({content:{title,body,sound:useBeep?'default':false,channelId,priority:Notifications.AndroidNotificationPriority.MAX},trigger:null}); } catch(e){}
    }
    if(useVoice) await speakRomanian(body);
  }
  state.alerted = alerted;
  if(active?.type==='rest'&&active?.break45&&stamp-active.start>=45*60000&&active?.breakStartedBackgroundTracking&&state.auto!==true){
    try{if(await Location.hasStartedLocationUpdatesAsync(BACKGROUND_TASK))await Location.stopLocationUpdatesAsync(BACKGROUND_TASK);}catch(e){}
  }
}

async function scheduleComplianceAlarms(state,stamp=Date.now()){
 try{
  const sessionsForSignature=Array.isArray(state.sessions)?state.sessions:[];
  const signature=JSON.stringify({sessions:sessionsForSignature.map(x=>[x.type,x.start,x.end]),active:state.active?[state.active.type,state.active.start,state.active.source]:null,alertMode:state.alertMode,vibrationOn:state.vibrationOn,alertBreak:state.alertBreak,alertDaily:state.alertDaily,alertWeekly:state.alertWeekly,nightStartHour:state.nightStartHour,nightEndHour:state.nightEndHour});
  if(state.complianceAlarmSignature===signature)return;
  state.complianceAlarmSignature=signature;
  const existing=await Notifications.getAllScheduledNotificationsAsync();
  for(const item of existing){if(item.content?.data?.tachoroComplianceAlarm===true)try{await Notifications.cancelScheduledNotificationAsync(item.identifier);}catch(e){}}
  if(isCardOutRestLocked(state))return;
  const sessions=Array.isArray(state.sessions)?state.sessions:[];
  const active=state.active||null,all=active?[...sessions,active]:sessions;
  const mode=state.alertMode||'voice_vibrate';
  const beep=mode==='beep'||mode==='vibrate_beep'||mode==='voice'||mode==='voice_vibrate';
  const vibrate=state.vibrationOn!==false&&(mode==='vibrate'||mode==='voice_vibrate'||mode==='vibrate_beep');
  const channelId=beep?'tachoro-sound':vibrate?'tachoro-vibrate':'tachoro-silent';
  const schedule=async(ms,key,title,body)=>{
   if(!Number.isFinite(ms)||ms<60000)return;
   try{await Notifications.scheduleNotificationAsync({content:{title,body,sound:beep?'default':false,channelId,priority:Notifications.AndroidNotificationPriority.MAX,data:{tachoroComplianceAlarm:true,key}},trigger:{type:Notifications.SchedulableTriggerInputTypes.TIME_INTERVAL,seconds:Math.max(1,Math.ceil(ms/1000)),channelId}});}catch(e){}
  };
  const driving=drivingTimeSinceBreak(all,stamp),work=workingTimeSinceBreak(all,stamp),daily=currentDailyDriving(all,stamp);
  const week=weekStart(stamp),duration=(type,from,to)=>all.reduce((sum,x)=>x.type===type?sum+Math.max(0,Math.min(x.end||stamp,to)-Math.max(x.start,from)):sum,0);
  const weekDrive=duration('drive',week,stamp),fortnightDrive=duration('drive',week-7*DAY,stamp);
  const workWeek=weeklyWorkingTime(all,stamp,weekStart),rolling=rollingFourMonthWorkingTime(all,stamp);
  const night=nightWorkInRolling24h(all,stamp,state.nightStartHour??0,state.nightEndHour??7);
  const workBreak=workingBreakCreditSinceDailyRest(all,stamp);
  const milestones=async(remaining,key,title,guidance)=>{
   if(!Number.isFinite(remaining))return;
   for(const [lead,label] of [[60,'60m'],[30,'30m'],[15,'15m'],[0,'limit']]){
    const when=remaining-lead*60000;
    if(when>=60000)await schedule(when,key+'-'+label,title+(lead?' — '+lead+' minute':' — LIMITĂ'),lead?'Mai ai aproximativ '+lead+' minute. '+guidance:guidance);
   }
  };
  // Schedule milestones for all counters, regardless of selected activity.
  if(state.alertBreak!==false){
   await milestones(4.5*H-driving,'drive-4h30','Pauză de conducere 4h30','Oprește în siguranță înainte de 4h30 de condus continuu. Ia 45 de minute neîntrerupte sau pauza fracționată 15 + 30 minute, în această ordine.');
   await milestones(6*H-work,'work-6h','Pauză pentru timpul de muncă','Întrerupe munca. La 6–9 ore sunt necesare cel puțin 30 de minute de pauză, în segmente de minimum 15 minute. Peste 9 ore sunt necesare 45 de minute.');
   if(workBreak.workMs<6*H)await milestones(6*H-workBreak.workMs,'work-total-6h','Pragul de 6 ore de muncă','Întrerupe munca și asigură cel puțin 30 de minute de pauză în segmente de minimum 15 minute.');
   if(workBreak.workMs>=6*H&&workBreak.workMs<=9*H&&workBreak.breakCreditMs<30*M)await milestones(30*M-workBreak.breakCreditMs,'work-break-30','Pauza de muncă de 30 de minute','Completează cel puțin 30 de minute de pauză în segmente de minimum 15 minute.');
   if(workBreak.workMs>=8*H)await milestones(9*H-workBreak.workMs,'work-9h','Pragul de 9 ore de muncă','Dacă treci de 9 ore de muncă, asigură 45 de minute de pauză în segmente de minimum 15 minute.');
   if(workBreak.workMs>9*H&&workBreak.breakCreditMs<45*M)await milestones(45*M-workBreak.breakCreditMs,'work-break-45','Pauza de muncă de 45 de minute','Completează cel puțin 45 de minute de pauză în segmente de minimum 15 minute.');
  }
  if(state.alertDaily!==false){
   await milestones(9*H-daily,'daily-9h','Limită zilnică de conducere 9h','Limita normală este 9 ore. Poți ajunge la 10 ore numai dacă mai ai una dintre cele două prelungiri permise în săptămână.');
   await milestones(10*H-daily,'daily-10h','Limită zilnică extinsă 10h','Încheie conducerea cel târziu la 10 ore. Nu folosi extensia dacă ai epuizat cele două prelungiri săptămânale.');
  }
  if(state.alertWeekly!==false){
   await milestones(56*H-weekDrive,'week-56h','Limită săptămânală 56h','Limita este 56 de ore de conducere în săptămâna calendaristică. Planifică oprirea înainte de depășire.');
   await milestones(90*H-fortnightDrive,'fortnight-90h','Limită pe două săptămâni 90h','Limita este 90 de ore cumulate în două săptămâni consecutive.');
   await milestones(60*H-workWeek,'work-60h','Limită săptămânală de muncă 60h','Nu depăși 60 de ore de muncă într-o săptămână și verifică media de 48 de ore pe perioada de referință.');
   await milestones(48*H*rolling.weeks-rolling.totalMs,'work-average-48h','Media muncii 48h/săptămână','Media timpului de muncă nu trebuie să depășească 48 de ore pe săptămână în perioada de referință.');
   if(night>0)await milestones(10*H-night,'night-10h','Limită muncă de noapte 10h','Oprește munca înainte de a depăși limita aplicabilă de 10 ore în orice perioadă de 24 de ore, dacă se aplică munca de noapte.');
  }
  const lastDaily=lastQualifyingDailyRest(all,stamp),lastWeekly=weeklyRestPeriods(all,stamp).slice(-1)[0];
  if(state.alertDaily!==false&&lastDaily)await milestones(lastDaily.end+12*H-stamp,'daily-rest-deadline','Termenul zilei de lucru — repaus zilnic','Începe repausul zilnic la timp pentru a putea efectua repausul zilnic necesar. Verifică dacă se aplică repausul normal de 11 ore, redus de 9 ore sau fracționat 3 + 9 ore.');
  if(state.alertWeekly!==false&&lastWeekly)await milestones(lastWeekly.end+6*DAY-stamp,'weekly-rest-deadline','Termenul repausului săptămânal','Începe repausul săptămânal înainte de expirarea celor șase perioade consecutive de 24 de ore. Verifică obligația de compensare a repausului redus.');
  try{const raw=await AsyncStorage.getItem(KEY),saved=raw?JSON.parse(raw):{};await AsyncStorage.setItem(KEY,JSON.stringify({...saved,complianceAlarmSignature:signature}));}catch(e){}
 }catch(e){}
}

TaskManager.defineTask(BACKGROUND_TASK, async ({data,error})=>{
  if(error)return;
  try{
    const raw=await AsyncStorage.getItem(KEY);
    const state=raw?JSON.parse(raw):{};
    const loc=data?.locations?.length?data.locations[data.locations.length-1]:null;
    const speed=loc?Math.max(0,loc.coords?.speed||0):0;
    const receivedAt=Date.now();
    const gpsStamp=Number(loc?.timestamp);
    // Unele dispozitive livrează timestamp-ul GPS cu un decalaj de ore.
    // Nu folosim un timp GPS decât dacă este apropiat de ceasul sistemului.
    const stamp=Number.isFinite(gpsStamp)&&Math.abs(receivedAt-gpsStamp)<=30000?gpsStamp:receivedAt;
    state.backgroundLastSeen=stamp;
    if(loc)state.lastBackgroundLocation={latitude:loc.coords?.latitude,longitude:loc.coords?.longitude,speed,at:stamp};
    if(loc&&state.auto===true && state.cardIn===true && state.active?.source!=='CARD_SCOS_REPAUS_BLOCAT' && state.active?.manualRest!==true){
      const trip=state.gpsTrip||{distanceM:0,maxSpeedMps:0,lastSpeedMps:0,movingMs:0,stationaryMs:0};
      const previous=state.gpsLastPoint;
      const accuracy=Number(loc.coords?.accuracy);
      const reliable=Number.isFinite(accuracy)&&accuracy<=25&&Number.isFinite(loc.coords?.latitude)&&Number.isFinite(loc.coords?.longitude);
      const delta=previous?stamp-previous.at:0;
      const meters=previous&&reliable?haversineMeters(previous,loc.coords):0;
      if(previous&&reliable&&delta>0&&delta<=15000&&meters<=delta/1000*70+10){
        if(speed>=2.2&&meters>=Math.max(4,delta/1000*1.0)){trip.distanceM+=meters;trip.movingMs+=delta;}
        else if(speed<1)trip.stationaryMs+=delta;
      }
      trip.lastSpeedMps=speed;
      trip.maxSpeedMps=Math.max(trip.maxSpeedMps,speed);
      trip.updatedAt=stamp;
      state.gpsTrip=trip;
      if(reliable)state.gpsLastPoint={latitude:loc.coords.latitude,longitude:loc.coords.longitude,at:stamp};
      // GPS jitter and walking-speed movement must never start a driving session.
      // Require three consecutive high-confidence moving fixes before recording drive.
      if(reliable&&speed>=2.2&&(!previous||delta>=2000&&delta<=15000&&meters>=Math.max(4,delta/1000*1.0))){
        if(!state.movingSamples)state.movingCandidateStart=stamp;
        state.movingSamples=(state.movingSamples||0)+1;
        state.stationarySince=null;
        state.pendingActivitySelection=false;
        if(state.movingSamples>=3&&state.active?.type!=='drive'){
          const driveStart=Number.isFinite(state.movingCandidateStart)?state.movingCandidateStart:stamp;
          if(state.active)state.sessions=[...(state.sessions||[]),{...state.active,end:driveStart}];
          state.active={type:'drive',start:driveStart,source:'GPS_AUTOMAT_CONFIRMAT'};
          state.alerted={};
          state.movingSamples=0;
          state.movingCandidateStart=null;
        }
      }else if(speed<1){
        state.movingSamples=0;
        state.movingCandidateStart=null;
        if(!state.stationarySince)state.stationarySince=stamp;
        if(state.active?.type==='drive'&&stamp-state.stationarySince>=120000&&!state.pendingActivitySelection){state.pendingActivitySelection=true;try{await Notifications.scheduleNotificationAsync({content:{title:'Vehicul oprit — verifică activitatea',body:'Dacă ai încheiat condusul, selectează activitatea reală: alte activități, disponibilitate sau repaus. Oprirea la semafor nu înseamnă automat sfârșitul condusului.',sound:'default',channelId:'tachoro-sound'},trigger:null});}catch(e){}}
      }else{
        state.movingSamples=0;
        state.movingCandidateStart=null;
        state.stationarySince=null;
      }
    }
    await runBackgroundAlerts(state, stamp);
    await scheduleComplianceAlarms(state,stamp);
    await AsyncStorage.setItem(KEY,JSON.stringify(state));
  }catch(e){}
});

function SteeringWheel({size=42,color='#16834a'}){return <View style={{width:size,height:size,borderRadius:size/2,borderWidth:Math.max(3,size*0.095),borderColor:color,alignItems:'center',justifyContent:'center',position:'relative'}}><View style={{position:'absolute',width:size*0.12,height:size*0.43,backgroundColor:color,bottom:size*0.02,borderRadius:4}}/><View style={{position:'absolute',width:size*0.48,height:size*0.11,backgroundColor:color,top:size*0.48,borderRadius:4}}/><View style={{width:size*0.24,height:size*0.24,borderRadius:size,backgroundColor:color}}/></View>;}

function bytesFromBase64(value){
 const chars='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
 const clean=String(value||'').replace(/[^A-Za-z0-9+/=]/g,'');
 const out=new Uint8Array(Math.floor(clean.length*3/4)-(clean.endsWith('==')?2:clean.endsWith('=')?1:0));
 let buffer=0,bits=0,index=0;
 for(const ch of clean){if(ch==='=')break;const n=chars.indexOf(ch);if(n<0)continue;buffer=(buffer<<6)|n;bits+=6;if(bits>=8){bits-=8;if(index<out.length)out[index++]=(buffer>>bits)&255;}}
 return out;
}
const htmlEscape=value=>String(value??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
export default function App(){
const [sessions,setSessions]=useState([]),[active,setActive]=useState(null),[tick,setTick]=useState(now()),[auto,setAuto]=useState(false),[gps,setGps]=useState('GPS neactiv'),[gpsTrip,setGpsTrip]=useState({distanceM:0,maxSpeedMps:0,lastSpeedMps:0,movingMs:0,stationaryMs:0}),[loaded,setLoaded]=useState(false),[alerted,setAlerted]=useState({}),[manualHours,setManualHours]=useState('11'),[showManual,setShowManual]=useState(false),[manualStart,setManualStart]=useState(()=>dateInput(now()-11*H)),[manualEnd,setManualEnd]=useState(()=>dateInput(now()));const [showSettings,setShowSettings]=useState(false),[alertMode,setAlertMode]=useState('voice_vibrate'),[vibrationOn,setVibrationOn]=useState(true),[gpsAutoOn,setGpsAutoOn]=useState(true),[alertDaily,setAlertDaily]=useState(true),[alertWeekly,setAlertWeekly]=useState(true),[alertBreak,setAlertBreak]=useState(true);const [cardIn,setCardIn]=useState(false),[backgroundRunning,setBackgroundRunning]=useState(false),[showRestChoice,setShowRestChoice]=useState(false);
const [dddReport,setDddReport]=useState(null),[editingSession,setEditingSession]=useState(null),[editStart,setEditStart]=useState(''),[editEnd,setEditEnd]=useState(''),[nightStartHour,setNightStartHour]=useState(0),[nightEndHour,setNightEndHour]=useState(7);
const watch=useRef(null),activeRef=useRef(null),stationaryRef=useRef(null),movementSamplesRef=useRef(0),lastGpsFixRef=useRef(null),alarmSignatureRef=useRef('');activeRef.current=active;
useEffect(()=>{(async()=>{try{const raw=await AsyncStorage.getItem(KEY);if(raw){const d=JSON.parse(raw);setSessions(Array.isArray(d.sessions)?d.sessions:[]);setActive(d.active||null);setGpsTrip(d.gpsTrip||{distanceM:0,maxSpeedMps:0,lastSpeedMps:0,movingMs:0,stationaryMs:0});setCardIn(d.cardIn===true);setAlerted(d.alerted||{});setAlertMode(['voice','beep','vibrate','voice_vibrate','vibrate_beep'].includes(d.alertMode)?d.alertMode:'voice_vibrate');setVibrationOn(d.vibrationOn!==false);setGpsAutoOn(d.gpsAutoOn!==false);setAlertDaily(d.alertDaily!==false);setAlertWeekly(d.alertWeekly!==false);setAlertBreak(d.alertBreak!==false);setAuto(d.auto===true);setDddReport(d.dddReport||null);setNightStartHour(d.nightWindowVersion===2&&Number.isFinite(d.nightStartHour)?d.nightStartHour:0);setNightEndHour(d.nightWindowVersion===2&&Number.isFinite(d.nightEndHour)?d.nightEndHour:7);setBackgroundRunning(await Location.hasStartedLocationUpdatesAsync(BACKGROUND_TASK).catch(()=>false));}if(Platform.OS==='android'){await Notifications.setNotificationChannelAsync('tachoro-sound',{name:'Alerte TachoRO – sunet',importance:Notifications.AndroidImportance.MAX,sound:'default',vibrationPattern:[0,500,250,500]});await Notifications.setNotificationChannelAsync('tachoro-vibrate',{name:'Alerte TachoRO – vibrație',importance:Notifications.AndroidImportance.MAX,sound:null,vibrationPattern:[0,500,250,500]});await Notifications.setNotificationChannelAsync('tachoro-silent',{name:'Alerte TachoRO – silențios',importance:Notifications.AndroidImportance.DEFAULT,sound:null,vibrationPattern:[]});}await Notifications.requestPermissionsAsync();}catch(e){}setLoaded(true);})();},[]);
useEffect(()=>{if(loaded)AsyncStorage.setItem(KEY,JSON.stringify({sessions,active,cardIn,alerted,alertMode,vibrationOn,gpsAutoOn,alertDaily,alertWeekly,alertBreak,auto,gpsTrip,dddReport,nightStartHour,nightEndHour,nightWindowVersion:2})).catch(()=>{});},[sessions,active,alerted,alertMode,vibrationOn,gpsAutoOn,alertDaily,alertWeekly,alertBreak,auto,gpsTrip,loaded]);
useEffect(()=>{if(!loaded)return;const signature=JSON.stringify({sessions:sessions.map(x=>[x.type,x.start,x.end]),active:active?[active.type,active.start,active.source]:null,alertMode,vibrationOn,alertBreak,alertDaily,alertWeekly,nightStartHour,nightEndHour});if(signature===alarmSignatureRef.current)return;alarmSignatureRef.current=signature;scheduleComplianceAlarms({sessions,active,cardIn,alertMode,vibrationOn,alertBreak,alertDaily,alertWeekly,nightStartHour,nightEndHour},now());},[loaded,sessions,active,alertMode,vibrationOn,alertBreak,alertDaily,alertWeekly,nightStartHour,nightEndHour]);
useEffect(()=>{if(loaded&&!cardIn&&active?.type==='rest'&&active?.source==='CARD_SCOS_REPAUS_BLOCAT'&&(!active.restPurpose||active.restPurpose==='NESELECTAT'))setShowRestChoice(true);},[loaded,cardIn,active]);
useEffect(()=>{const id=setInterval(()=>setTick(now()),1000);return()=>clearInterval(id);},[]);
useEffect(()=>{if(!loaded)return;const id=setInterval(async()=>{try{const raw=await AsyncStorage.getItem(KEY);if(raw){const d=JSON.parse(raw);if(d.gpsTrip)setGpsTrip(d.gpsTrip);if(Array.isArray(d.sessions))setSessions(d.sessions);if(Object.prototype.hasOwnProperty.call(d,'active'))setActive(d.active||null);if(typeof d.auto==='boolean')setAuto(d.auto);if(d.pendingActivitySelection)setGps('VEHICUL OPRIT — SELECTEAZĂ ACTIVITATEA');}}catch(e){}},3000);return()=>clearInterval(id);},[loaded]);
const all=useMemo(()=>active?[...sessions,active]:sessions,[sessions,active]),today=dayStart(tick),week=weekStart(tick),twoWeeks=week-7*DAY;
const todayDrive=durationAt(all,'drive',today,tick),weekDrive=durationAt(all,'drive',week,tick),fortnightDrive=durationAt(all,'drive',twoWeeks,tick);
const drivingSinceBreak=useMemo(()=>drivingTimeSinceBreak(all,tick),[all,tick]);const workingSinceBreak=useMemo(()=>workingTimeSinceBreak(all,tick),[all,tick]);const currentDailyDrive=useMemo(()=>currentDailyDriving(all,tick),[all,tick]);const weeklyWork=useMemo(()=>weeklyWorkingTime(all,tick,weekStart),[all,tick]);const rollingWork=useMemo(()=>rollingFourMonthWorkingTime(all,tick),[all,tick]);const nightWork=useMemo(()=>nightWorkInRolling24h(all,tick,nightStartHour,nightEndHour),[all,tick,nightStartHour,nightEndHour]);const workBreakCredit=useMemo(()=>workingBreakCreditSinceDailyRest(all,tick),[all,tick]);const reducedDailyUsed=reducedDailyRestsSinceWeekly(all,tick);
const cardOutRestLocked=isCardOutRestLocked({cardIn,active});
const dailyDriveRemaining=Math.max(0,9*H-currentDailyDrive),weeklyRemaining=Math.max(0,56*H-weekDrive),fortnightRemaining=Math.max(0,90*H-fortnightDrive);
const extendedDays=useMemo(()=>extendedDailyPeriodsThisWeek(all,tick,weekStart),[all,tick]);
const extensionsLeft=Math.max(0,2-extendedDays),maxDailyRemaining=Math.max(0,(9+(extensionsLeft>0?1:0))*H-currentDailyDrive);
const completedRests=useMemo(()=>sorted(all.filter(s=>s.type==='rest'&&s.end&&s.end>s.start)),[all]);
const dailyRests=qualifyingDailyRests(completedRests,tick),weeklyRests=weeklyRestPeriods(completedRests,tick),weeklyDebts=weeklyCompensationLedger(completedRests,tick,weekStart);
const lastDailyRest=dailyRests[dailyRests.length-1],lastWeeklyRest=weeklyRests[weeklyRests.length-1],lastQualifyingRest=lastQualifyingDailyRest(all,tick),dailyRestDeadline=lastQualifyingRest?lastQualifyingRest.end+12*H:null,dailyRestDue=dailyRestDeadline?dailyRestDeadline-tick:null,currentRest=active?.type==='rest'?tick-active.start:0;
const currentWeekRest=durationAt(all,'rest',week,tick),weeklyDeadline=lastWeeklyRest?lastWeeklyRest.end+6*DAY:null,weeklyDue=weeklyDeadline?weeklyDeadline-tick:null;
const weeklyPair=weeklyRestPairStatus(all,tick,weekStart),reducedWeekly=lastWeeklyRest?lastWeeklyRest.duration<45*H:null,compensationDue=weeklyDebts.filter(d=>!d.settled).sort((a,b)=>a.dueAt-b.dueAt)[0]?.dueAt??null,compensationOwed=weeklyDebts.reduce((sum,d)=>sum+(d.remainingMs??(d.settled?0:d.owedMs)),0);
const notify=async(title,body,key)=>{if(alerted[key])return;setAlerted(v=>({...v,[key]:true}));const mode=alertMode;const useVoice=mode==='voice'||mode==='voice_vibrate'||key==='rest45_15'||key==='rest45_45'||key.startsWith('test-');const useVibration=vibrationOn&&(mode==='vibrate'||mode==='voice_vibrate'||mode==='vibrate_beep');const useBeep=mode==='beep'||mode==='vibrate_beep'||key==='rest45_15'||key==='rest45_45';if(useVibration)Vibration.vibrate([0,800,250,800,250,800]);const spoken=useVoice?await speakRomanian(body):false;const audibleFallback=useBeep||(useVoice&&!spoken);if(key.startsWith('test-')&&!spoken)Alert.alert('Vocea nu este disponibilă','Motorul Text-to-Speech nu a confirmat redarea. Verifică dacă este instalat și activat un motor TTS cu voce română în setările Android.');if(key!=='rest45_15'&&key!=='rest45_45'){try{const channelId=audibleFallback?'tachoro-sound':useVibration?'tachoro-vibrate':'tachoro-silent';await Notifications.scheduleNotificationAsync({content:{title,body,sound:audibleFallback?'default':false,channelId},trigger:null});}catch(e){if(key.startsWith('test-'))Alert.alert(title,body);}}};
useEffect(()=>{if(!loaded||cardOutRestLocked)return;const checks=[[alertBreak&&workBreakCredit.workMs>=5.5*H&&workBreakCredit.breakCreditMs<30*M,'eu_work_5h30','Mai ai 30 de minute până la pragul de 6 ore de muncă','Ai acumulat 5 ore și 30 de minute de muncă. Întrerupe munca înainte de 6 ore consecutive și asigură pauza totală cerută: minimum 30 de minute în segmente de cel puțin 15 minute dacă lucrezi între 6 și 9 ore.'],[alertBreak&&(workingSinceBreak>=6*H||workBreakCredit.workMs>=6*H&&workBreakCredit.breakCreditMs<30*M),'eu_work_6h','Pauză obligatorie pentru timpul de muncă','Ai ajuns la 6 ore de muncă fără pauza calificată necesară. Oprește în siguranță și completează cel puțin 30 de minute de pauză în segmente de minimum 15 minute. Dacă timpul total depășește 9 ore, totalul pauzelor trebuie să fie 45 de minute.'],[alertBreak&&workingSinceBreak>=9*H,'eu_work_9h','Pauză de 45 de minute necesară','Ai depășit 9 ore de muncă. Asigură-te că ai efectuat pauzele necesare, în total cel puțin 45 de minute, în perioade de minimum 15 minute.'],[alertBreak&&workBreakCredit.workMs>=8.5*H&&workBreakCredit.breakCreditMs<45*60000,'eu_work_45_due_30','Mai ai 30 de minute până la cerința de 45 de minute','Ai acumulat 8 ore și 30 de minute de muncă. Dacă depășești 9 ore, pauzele de lucru trebuie să însumeze 45 de minute, în segmente de minimum 15 minute.'],[alertBreak&&workBreakCredit.workMs>9*H&&workBreakCredit.deficitMs>0,'eu_work_45_due','Pauză suplimentară de lucru necesară','Ai depășit 9 ore de muncă și nu ai acumulat încă 45 de minute de pauză calificată. Mai sunt necesare '+fmt(workBreakCredit.deficitMs)+'.'],[alertBreak&&drivingSinceBreak>=4.25*H,'eu_drive_4h15','Mai ai 15 minute până la pauza obligatorie','Ai condus 4 ore și 15 minute. În 15 minute trebuie să începi pauza de 45 de minute sau schema legală 15 + 30. Caută un loc sigur pentru oprire.'],[alertBreak&&drivingSinceBreak>=4.5*H,'eu_drive_4h30','Limită legală de 4 ore și 30 de minute','Ai atins 4 ore și 30 de minute de condus fără pauza necesară. Oprește în siguranță.'],[active?.type==='rest'&&active?.break45&&tick-active.start>=15*60000,'rest45_15','Pauza de 45 de minute — 15 minute','Au trecut 15 minute din pauză. Continuă repausul până la 45 de minute.'],[active?.type==='rest'&&active?.break45&&tick-active.start>=45*60000,'rest45_45','Pauza de 45 de minute completă','Au trecut 45 de minute. Pauza este completă și poți continua activitatea.'],[alertDaily&&currentDailyDrive>=8.5*H,'eu_daily_8h30','Mai ai 30 de minute până la limita zilnică normală','Ai condus 8 ore și 30 de minute astăzi. Limita normală este de 9 ore. Oprește în siguranță și verifică dacă mai ai dreptul la una dintre cele două prelungiri săptămânale de 10 ore.'],[alertDaily&&currentDailyDrive>=9*H,'eu_daily_9h','Ai ajuns la 9 ore de condus astăzi',extensionsLeft>0?'Limita normală de 9 ore a fost atinsă. Poți continua cel mult până la 10 ore numai dacă folosești una dintre cele două prelungiri permise.':'Ai folosit deja cele două prelungiri săptămânale. Oprește conducerea.'],[alertDaily&&currentDailyDrive>=9.75*H&&extensionsLeft>0,'eu_daily_9h45','Mai ai 15 minute până la limita zilnică extinsă','Ai condus 9 ore și 45 de minute. Dacă folosești prelungirea permisă, trebuie să închei conducerea cel târziu la 10 ore.'],[alertDaily&&currentDailyDrive>=10*H,'eu_daily_10h','Limită zilnică extinsă de 10 ore atinsă','Oprește conducerea. Ai atins limita zilnică extinsă. Această prelungire este permisă de cel mult două ori între două repausuri săptămânale.'],[alertWeekly&&weekDrive>=55.5*H,'eu_week_55h30','Mai ai 30 de minute până la limita săptămânală','Ai condus 55 de ore și 30 de minute în această săptămână. Limita este de 56 de ore.'],[alertWeekly&&weekDrive>=56*H,'eu_week_56h','Limită săptămânală de 56 de ore atinsă','Oprește conducerea. Ai atins limita maximă de 56 de ore într-o săptămână.'],[alertWeekly&&fortnightDrive>=89.5*H,'eu_fortnight_89h30','Mai ai 30 de minute până la limita de două săptămâni','Ai condus 89 de ore și 30 de minute în două săptămâni. Limita este de 90 de ore.'],[alertWeekly&&fortnightDrive>=90*H,'eu_fortnight_90h','Limită de 90 de ore în două săptămâni atinsă','Oprește conducerea. Ai atins limita maximă de 90 de ore în două săptămâni consecutive.'],[alertWeekly&&weeklyWork>=59.5*H,'eu_work_week_59h30','Mai ai 30 de minute până la limita săptămânală de muncă','Ai acumulat 59 de ore și 30 de minute de muncă în această săptămână. Limita maximă este 60 de ore.'],[alertWeekly&&weeklyWork>=60*H,'eu_work_week_60h','Limită săptămânală de muncă atinsă','Ai atins 60 de ore de muncă în săptămâna curentă. Oprește activitatea de muncă și verifică programul.'],[alertWeekly&&rollingWork.averagePerWeekMs>=47.5*H,'eu_work_avg_47h30','Te apropii de media maximă de 48h','Media timpului de muncă pe ultimele patru luni a ajuns la 47 ore și 30 de minute pe săptămână.'],[alertWeekly&&rollingWork.averagePerWeekMs>=48*H,'eu_work_avg_48h','Media maximă de 48h a fost atinsă','Media timpului de muncă pe ultimele patru luni a ajuns la 48 de ore pe săptămână.'],[alertWeekly&&nightWork>=9.5*H,'eu_night_9h30','Mai ai 30 de minute până la limita muncii de noapte','Ai acumulat 9 ore și 30 de minute de muncă în intervalul de noapte configurat în ultimele 24 de ore.'],[alertWeekly&&nightWork>=10*H,'eu_night_10h','Limită de 10 ore pentru munca de noapte','Ai atins 10 ore de muncă în intervalul de noapte configurat în ultimele 24 de ore.'],[compensationOwed>0&&compensationDue!==null&&compensationDue>tick&&compensationDue-tick<=7*DAY,'eu_comp_due_7d','Compensarea repausului săptămânal se apropie de termen','Mai ai cel mult 7 zile pentru a efectua compensarea restantă atașată unui repaus de minimum 9 ore.'],[compensationOwed>0&&compensationDue!==null&&compensationDue<=tick,'eu_comp_overdue','Termenul compensării repausului săptămânal a fost depășit','Ai compensare de repaus săptămânal restantă. Verifică istoricul și documentele tahografului.'],[alertDaily&&dailyRestDue!==null&&dailyRestDue<=45*60000&&dailyRestDue>0,'eu_daily_rest_due','Se apropie termenul repausului zilnic','Mai ai cel mult 45 de minute până la momentul conservator de începere a repausului zilnic; această marjă permite și varianta fracționată 3 + 9 ore. Oprește în siguranță și începe repausul necesar de 11 ore sau repausul redus de minimum 9 ore, dacă este permis.'],[alertWeekly&&weeklyDeadline&&weeklyDue<=24*H&&weeklyDue>0, 'eu_weekly_rest_due','Se apropie termenul repausului săptămânal','Se apropie termenul de 6 perioade consecutive de 24 de ore pentru începerea repausului săptămânal. Planifică oprirea și repausul săptămânal.'],[alertDaily&&dailyRestDue!==null&&dailyRestDue<=0&&active?.type!=='rest','eu_daily_rest_overdue','Termenul de începere a repausului zilnic a fost depășit','Verifică dacă ai început repausul suficient de devreme pentru a respecta perioada zilnică.'],[alertWeekly&&weeklyDeadline&&weeklyDue<=0&&active?.type!=='rest','eu_weekly_rest_overdue','Termenul de începere a repausului săptămânal a fost depășit','Nu ai început repausul săptămânal până la termenul de 6 perioade consecutive de 24 de ore. Verifică istoricul tahografului.']];if(weeklyPair.latestCompleted&&!weeklyPair.latestCompleted.compliant)checks.push([true,'eu_weekly_rest_pair_'+weeklyPair.latestCompleted.start,'Verifică repausurile din ultimele două săptămâni','În ultimele două săptămâni înregistrate nu apar două repausuri săptămânale, dintre care cel puțin unul normal de 45 de ore. Verifică istoricul complet și compensările.']);checks.forEach(([yes,key,title,body])=>{if(yes)notify(title,body,key);});},[workingSinceBreak,drivingSinceBreak,todayDrive,currentDailyDrive,weekDrive,fortnightDrive,weeklyDue,dailyRestDue,extensionsLeft,loaded,alertDaily,alertWeekly,alertBreak,alertMode,vibrationOn,weeklyWork,rollingWork.averagePerWeekMs,nightWork,workBreakCredit.workMs,workBreakCredit.breakCreditMs,workBreakCredit.deficitMs,compensationDue,compensationOwed,tick,active?.start,active?.type,active?.break45,alerted,cardOutRestLocked]);
const startBackgroundTracking=async(showMessage=true)=>{try{const fg=await Location.requestForegroundPermissionsAsync();if(fg.status!=='granted'){Alert.alert('Permisiune necesară','Permite accesul la locație pentru monitorizarea în fundal.');return false;}const bg=await Location.requestBackgroundPermissionsAsync();if(bg.status!=='granted'){Alert.alert('Permisiune în fundal necesară','Alege „Permite tot timpul” în setările Android pentru ca monitorizarea să continue cu ecranul stins.');return false;}const started=await Location.hasStartedLocationUpdatesAsync(BACKGROUND_TASK);if(!started)await Location.startLocationUpdatesAsync(BACKGROUND_TASK,{accuracy:Location.Accuracy.Balanced,timeInterval:5000,distanceInterval:5,deferredUpdatesInterval:5000,foregroundService:{notificationTitle:'TachoRO — monitorizare activă',notificationBody:'Activitatea curentă și repausul sunt păstrate în fundal.',notificationColor:'#10243a',killServiceOnDestroy:false}});setBackgroundRunning(true);if(showMessage)Alert.alert('Monitorizare pornită','TachoRO va păstra activitatea selectată și repausul în fundal. Nu opri aplicația forțat; verifică permisiunile și economisirea bateriei.');return true;}catch(e){Alert.alert('Nu am putut porni monitorizarea',String(e?.message||e));return false;}};
const stopBackgroundTracking=async()=>{
  // Oprirea GPS nu trebuie să blocheze scoaterea cardului sau salvarea repausului.
  try{
    const registered=await TaskManager.isTaskRegisteredAsync(BACKGROUND_TASK).catch(()=>false);
    if(registered){
      try{
        const started=await Location.hasStartedLocationUpdatesAsync(BACKGROUND_TASK).catch(()=>true);
        if(started)await Location.stopLocationUpdatesAsync(BACKGROUND_TASK);
      }catch(stopError){
        // Fallback pentru defectul nativ Expo Location/SharedPreferences pe Android.
        try{await TaskManager.unregisterTaskAsync(BACKGROUND_TASK);}catch(unregisterError){}
      }
    }
  }catch(e){}
  setBackgroundRunning(false);
};
const toggleAutomaticMode=async()=>{if(!cardIn){Alert.alert('Card scos','Modul automat nu poate porni cât timp cardul este scos. Repausul rămâne activ, indiferent de deplasarea GPS.');return;}if(auto){setAuto(false);stationaryRef.current=null;setGps('MOD MANUAL — selectează activitatea');await stopBackgroundTracking();return;}const ok=await startBackgroundTracking();if(ok){setAuto(true);setGps('MOD AUTOMAT — așteaptă deplasarea mașinii');}};
const changeActivity=type=>{if(!cardIn){Alert.alert('Card scos — repaus activ','Cât timp cardul este scos, repausul rămâne blocat. Introdu cardul pentru a relua activitățile.');return;}const begin=async(isBreak45=false)=>{const t=now(),previous=activeRef.current;let transitionAt=t;try{const raw=await AsyncStorage.getItem(KEY),saved=raw?JSON.parse(raw):{};if(previous?.type==='drive'&&saved.pendingActivitySelection&&Number.isFinite(saved.stationarySince))transitionAt=Math.min(t,saved.stationarySince);}catch(e){}if(previous?.breakNotificationIds)await cancelBreakNotifications(previous);if(previous?.breakStartedBackgroundTracking&&!auto)await stopBackgroundTracking();setSessions(prev=>previous?[...prev,{...previous,end:transitionAt}]:prev);const next={type,start:transitionAt};if(type==='rest'){next.manualRest=!isBreak45;next.break45=isBreak45;if(isBreak45)next.breakNotificationIds=await scheduleBreakNotifications();}setActive(next);setAlerted({});AsyncStorage.getItem(KEY).then(raw=>{const state=raw?JSON.parse(raw):{};return AsyncStorage.setItem(KEY,JSON.stringify({...state,active:next,movingSamples:0,movingCandidateStart:null,pendingActivitySelection:false,stationarySince:null}));}).catch(()=>{});};if(type==='rest'){Alert.alert('Alege intervalul','Pauza de conducere de 45 de minute și repausul zilnic/săptămânal se calculează separat.',[{text:'ANULEAZĂ',style:'cancel'},{text:'PAUZĂ 45 MIN',onPress:()=>begin(true)},{text:'REPAUS ZILNIC / SĂPTĂMÂNAL',onPress:()=>begin(false)}],{cancelable:true});return;}begin();};
const stop=async()=>{if(!cardIn){Alert.alert('Repaus protejat','Repausul început la scoaterea cardului nu poate fi oprit manual. Va continua până la introducerea cardului.');return;}const previous=activeRef.current;if(previous?.breakNotificationIds)await cancelBreakNotifications(previous);if(previous?.breakStartedBackgroundTracking&&!auto)await stopBackgroundTracking();const t=now();if(previous)setSessions(prev=>[...prev,{...previous,end:t}]);setActive(null);};
const insertDriverCard=async()=>{
 if(cardIn){Alert.alert('Card deja introdus','Cardul șoferului este deja marcat ca introdus.');return;}
 const t=now();
 let saved={};try{const raw=await AsyncStorage.getItem(KEY);saved=raw?JSON.parse(raw):{};}catch(e){}
 const previous=saved.active||activeRef.current;
 if(previous?.breakNotificationIds)await cancelBreakNotifications(previous);
 if(previous?.type==='rest'){
  const elapsed=t-previous.start,minimum={DAILY_11:11*H,DAILY_REDUCED_9:9*H,WEEKLY_REDUCED_24:24*H,WEEKLY_NORMAL_45:45*H}[previous.restPurpose];
  if(minimum&&elapsed<minimum)Alert.alert('Repaus mai scurt decât minimul selectat','Ai încheiat '+previous.restPurpose+' după '+fmt(elapsed)+'. Intervalul rămâne în istoric, dar nu este validat ca repaus complet de acest tip.');
  if(previous.restPurpose==='DAILY_SPLIT_3_9'&&elapsed<3*H)Alert.alert('Prima parte a repausului este prea scurtă','Pentru repausul fracționat, prima parte trebuie să aibă cel puțin 3 ore neîntrerupte.');
 }
 const currentSessions=Array.isArray(saved.sessions)?saved.sessions:sessions;
 const nextSessions=previous?[...currentSessions,{...previous,end:t}]:currentSessions;
 const nextActive=null,nextAlerted={},useAuto=typeof saved.auto==='boolean'?saved.auto:auto;
 const nextState={...saved,sessions:nextSessions,active:nextActive,cardIn:true,alerted:nextAlerted,auto:useAuto,movingSamples:0,movingCandidateStart:null,pendingActivitySelection:false,gpsLastPoint:null,stationarySince:null,nightWindowVersion:2};
 await AsyncStorage.setItem(KEY,JSON.stringify(nextState)).catch(()=>{});
 movementSamplesRef.current=0;lastGpsFixRef.current=null;stationaryRef.current=null;
 setSessions(nextSessions);setActive(nextActive);setCardIn(true);setAuto(useAuto);setAlerted(nextAlerted);
 setGps(useAuto?'CARD INTRODUS — AȘTEAPTĂ DEPLASAREA CONFIRMATĂ':'CARD INTRODUS — SELECTEAZĂ ACTIVITATEA');
 if(useAuto)await startBackgroundTracking();
};
const removeDriverCard=async()=>{
 if(!cardIn){Alert.alert('Card neinserat','Marchează mai întâi introducerea cardului.');return;}
 const t=now();let saved={};try{const raw=await AsyncStorage.getItem(KEY);saved=raw?JSON.parse(raw):{};}catch(e){}
 const previous=saved.active||activeRef.current;
 if(previous?.breakNotificationIds)await cancelBreakNotifications(previous);
 const currentSessions=Array.isArray(saved.sessions)?saved.sessions:sessions;
 const nextSessions=previous?[...currentSessions,{...previous,end:t}]:currentSessions;
 const nextActive={type:'rest',start:t,restPurpose:'NESELECTAT',source:'CARD_SCOS_REPAUS_BLOCAT',manualRest:true};
 const nextState={...saved,sessions:nextSessions,active:nextActive,cardIn:false,alerted:{},movingSamples:0,movingCandidateStart:null,pendingActivitySelection:false,gpsLastPoint:null,stationarySince:null};
 await AsyncStorage.setItem(KEY,JSON.stringify(nextState)).catch(()=>{});
 stationaryRef.current=null;movementSamplesRef.current=0;lastGpsFixRef.current=null;
 setSessions(nextSessions);setActive(nextActive);setCardIn(false);setAlerted({});
 setGps('CARD SCOS — REPAUS BLOCAT; GPS IGNORAT');
 await stopBackgroundTracking();setShowRestChoice(true);
};
const chooseRestPurpose=async(purpose)=>{if(purpose==='DAILY_REDUCED_9'&&reducedDailyUsed>=3){Alert.alert('Reduceri zilnice epuizate','Ai înregistrat deja trei repausuri zilnice reduse după ultimul repaus săptămânal. Alege repaus normal sau verifică istoricul.');return;}if(purpose==='WEEKLY_REDUCED_24'&&lastWeeklyRest&&lastWeeklyRest.duration<45*H){Alert.alert('Repaus săptămânal redus deja folosit','După un repaus săptămânal redus, următorul repaus săptămânal din perechea de două săptămâni trebuie să fie normal, de minimum 45 de ore.');return;}try{const raw=await AsyncStorage.getItem(KEY),state=raw?JSON.parse(raw):{};const current=state.active?.source==='CARD_SCOS_REPAUS_BLOCAT'?state.active:activeRef.current?.source==='CARD_SCOS_REPAUS_BLOCAT'?activeRef.current:null;if(!current||current.type!=='rest')return;const updated={...current,manualRest:true,restPurpose:purpose};await AsyncStorage.setItem(KEY,JSON.stringify({...state,active:updated,cardIn:false,alerted:{}}));setActive(updated);setShowRestChoice(false);}catch(e){Alert.alert('Eroare salvare repaus','Tipul de repaus nu a putut fi salvat. Repausul continuă de la ora inițială.');}};
const importDdd=async()=>{
 try{
  const picked=await DocumentPicker.getDocumentAsync({type:'*/*',copyToCacheDirectory:true,multiple:false});
  if(picked.canceled||!picked.assets?.length)return;
  const file=picked.assets[0],base64=await FileSystem.readAsStringAsync(file.uri,{encoding:FileSystem.EncodingType.Base64});
  const bytes=bytesFromBase64(base64);
  if(!bytes.length)throw new Error('Fișierul este gol sau nu poate fi citit.');
  if(bytes[0]===0x76){
   const vu=parseVehicleUnit(bytes);
   const report={kind:'VU',fileName:file.name,generation:vu.generation,vin:vu.overview?.vin||'Necunoscut',warnings:vu.warnings||[],importedAt:now()};
   setDddReport(report);Alert.alert('Fișier tahograf importat','Descărcarea unității vehiculului a fost citită. Datele de activitate VU vor fi afișate ca sumar separat; nu sunt amestecate cu înregistrările manuale.');return;
  }
  const card=parseCard(bytes),parsed=card.gen2||card.gen1;
  if(!parsed)throw new Error('Nu am găsit datele unei cartele de șofer în fișier.');
  const days=(parsed.activity||[]).map(day=>{const x=daySummary(day);return {date:day.date,driving:Number(x.driving)||0,work:Number(x.work)||0,availability:Number(x.availability)||0,rest:Number(x.rest)||0,distanceKm:Number(day.distanceKm)||0};});
  const compliance=analyzeDrivingTimes(parsed.activity||[],{timeZone:'Europe/Bucharest'});
  let signature={valid:null};try{signature=await verifyCard(bytes);}catch(e){signature={valid:false,error:String(e?.message||e)};}
  const report={kind:'CARD',fileName:file.name,cardType:card.cardType||'Cartelă șofer',generation:card.gen2?'Gen2':'Gen1',driverName:[parsed.identification?.firstNames,parsed.identification?.surname].filter(Boolean).join(' ')||'Nespecificat',days,infringements:compliance.infringements||[],warnings:card.warnings||[],signatureValid:signature.valid===true,signatureChecked:true,importedAt:now()};
  setDddReport(report);
  Alert.alert('Analiza cardului este gata',days.length+' zile citite; '+report.infringements.length+' atenționări/abateri indicate de analizor. Semnătură: '+(report.signatureValid?'validă':'neverificată sau invalidă')+'.');
 }catch(e){Alert.alert('Import DDD nereușit',String(e?.message||e));}
};
const exportPdf=async()=>{
 try{
  const rows=sorted(all).map(s=>'<tr><td>'+htmlEscape(TYPES.find(t=>t.id===s.type)?.label||s.type)+'</td><td>'+htmlEscape(dateLabel(s.start))+'</td><td>'+htmlEscape(dateLabel(s.end||tick))+'</td><td>'+htmlEscape(fmt((s.end||tick)-s.start))+'</td></tr>').join('');
  const html='<html><head><meta charset="utf-8"><style>body{font-family:Arial;padding:24px;color:#172033}h1{color:#10243a}table{width:100%;border-collapse:collapse;font-size:10px}td,th{border:1px solid #cbd5e1;padding:7px;text-align:left}th{background:#eaf1f7}.muted{color:#64748b;font-size:10px}</style></head><body><h1>Raport TachoRO</h1><p>Generat: '+htmlEscape(new Date(tick).toLocaleString('ro-RO'))+'</p><p>Condus azi: '+htmlEscape(fmt(todayDrive))+' · Condus zilnic curent: '+htmlEscape(fmt(currentDailyDrive))+' · Condus săptămânal: '+htmlEscape(fmt(weekDrive))+'</p><p>Muncă săptămânală: '+htmlEscape(fmt(weeklyWork))+' · Media 4 luni: '+htmlEscape(fmt(rollingWork.averagePerWeekMs))+'/săptămână</p><table><thead><tr><th>Activitate</th><th>Început</th><th>Sfârșit</th><th>Durată</th></tr></thead><tbody>'+rows+'</tbody></table><p class="muted">Raport auxiliar. Nu înlocuiește datele originale ale tahografului și nu reprezintă document oficial de control.</p></body></html>';
  const file=await Print.printToFileAsync({html});await Sharing.shareAsync(file.uri,{mimeType:'application/pdf',dialogTitle:'Raport TachoRO'});
 }catch(e){Alert.alert('Export PDF nereușit',String(e?.message||e));}
};
const openEditSession=s=>{setEditingSession(s);setEditStart(dateInput(s.start));setEditEnd(dateInput(s.end||tick));};
const saveEditedSession=()=>{
 if(!editingSession)return;
 const start=parseDateInput(editStart),end=parseDateInput(editEnd);
 if(start===null||end===null||end<=start||end>now()+60000){Alert.alert('Interval invalid','Verifică datele și orele introduse.');return;}
 const isTarget=s=>s.type===editingSession.type&&s.start===editingSession.start&&(s.end||null)===(editingSession.end||null);const conflict=sessions.some(s=>!isTarget(s)&&Math.max(start,s.start)<Math.min(end,s.end||now()))||(active&&Math.max(start,active.start)<Math.min(end,active.end||now()));
 if(conflict){Alert.alert('Suprapunere de activități','Intervalul se suprapune cu o altă activitate. Corectează orele înainte de salvare.');return;}
 setSessions(prev=>prev.map(s=>s.type===editingSession.type&&s.start===editingSession.start&&(s.end||null)===(editingSession.end||null)?{...s,start,end,edited:true}:s));setEditingSession(null);
};
const addManualRest=hours=>{const h=Number(String(hours).replace(',','.'));if(!Number.isFinite(h)||h<1||h>168){Alert.alert('Durată invalidă','Introdu o durată între 1 și 168 de ore.');return;}if(activeRef.current){Alert.alert('Oprește activitatea curentă','Încheie activitatea activă înainte să adaugi un repaus anterior.');return;}const end=now(),start=end-h*H;if(sessions.some(x=>Math.max(start,x.start)<Math.min(end,x.end||now()))){Alert.alert('Interval suprapus','Durata introdusă se suprapune cu o activitate deja înregistrată. Introdu intervalul exact sau corectează istoricul.');return;}setSessions(prev=>[...prev,{type:'rest',start,end,manual:true}]);setShowManual(false);setAlerted({});Alert.alert('Repaus adăugat','A fost înregistrat manual un repaus de '+fmt(h*H)+' care s-a încheiat acum. Verifică să corespundă tahografului.');};
const saveManualRestInterval=()=>{if(activeRef.current){Alert.alert('Oprește activitatea curentă','Încheie activitatea activă înainte să introduci un repaus anterior.');return;}const start=parseDateInput(manualStart),end=parseDateInput(manualEnd);if(start===null||end===null||end<=start||end>now()+5*60000||end-start>7*DAY){Alert.alert('Date invalide','Folosește formatul ZZ.LL.AAAA HH:MM și un interval real, de maximum 7 zile.');return;}if(sessions.some(x=>Math.max(start,x.start)<Math.min(end,x.end||now()))){Alert.alert('Interval suprapus','Repausul introdus se suprapune cu o activitate existentă. Corectează orele înainte de salvare.');return;}setSessions(prev=>[...prev,{type:'rest',start,end,manual:true}]);setAlerted({});Alert.alert('Repaus salvat','A fost înregistrat repausul de '+fmt(end-start)+', din '+dateLabel(start)+' până la '+dateLabel(end)+'.');};
useEffect(()=>{if(!auto||!cardIn||!loaded){if(watch.current){watch.current.remove();watch.current=null;}movementSamplesRef.current=0;lastGpsFixRef.current=null;if(!cardIn&&loaded)setGps('CARD SCOS — REPAUS BLOCAT; GPS IGNORAT');else if(!auto)setGps('GPS neactiv');return;}let cancelled=false;(async()=>{const perm=await Location.requestForegroundPermissionsAsync();if(perm.status!=='granted'){setGps('Permisiune GPS refuzată');setAuto(false);return;}setGps('Se verifică deplasarea GPS…');watch.current=await Location.watchPositionAsync({accuracy:Location.Accuracy.High,timeInterval:3000,distanceInterval:3},loc=>{if(cancelled||!auto||!cardIn||activeRef.current?.source==='CARD_SCOS_REPAUS_BLOCAT')return;const speed=Math.max(0,loc.coords.speed||0),receivedAt=now(),gpsStamp=Number(loc.timestamp),stamp=Number.isFinite(gpsStamp)&&Math.abs(receivedAt-gpsStamp)<=30000?gpsStamp:receivedAt,accuracy=Number(loc.coords?.accuracy),reliable=Number.isFinite(accuracy)&&accuracy<=25&&Number.isFinite(loc.coords?.latitude)&&Number.isFinite(loc.coords?.longitude),previous=lastGpsFixRef.current,delta=previous?stamp-previous.at:0,meters=previous&&reliable?haversineMeters(previous,loc.coords):0;if(reliable)lastGpsFixRef.current={latitude:loc.coords.latitude,longitude:loc.coords.longitude,at:stamp};if(reliable&&speed>=2.2&&previous&&delta>=2000&&delta<=15000&&meters>=Math.max(4,delta/1000)){movementSamplesRef.current+=1;setGps(movementSamplesRef.current>=3?'AUTO: deplasare confirmată — activitatea se înregistrează în fundal':'AUTO: verificare deplasare…');}else if(speed<1){movementSamplesRef.current=0;setGps(activeRef.current?.type==='drive'?'AUTO: vehicul oprit — selectează activitatea reală dacă ai încheiat condusul':'AUTO: staționare — așteaptă deplasarea confirmată');}else{movementSamplesRef.current=0;setGps('AUTO: semnal GPS insuficient — activitatea nu se schimbă');}});})().catch(()=>setGps('Eroare GPS'));return()=>{cancelled=true;if(watch.current){watch.current.remove();watch.current=null;}};},[auto,cardIn,loaded]);
const weekGraph=useMemo(()=>periodDays(all,week,7,tick),[all,week,tick]);const monthStart=new Date(tick);monthStart.setDate(1);monthStart.setHours(0,0,0,0);const monthGraph=useMemo(()=>periodDays(all,monthStart.getTime(),new Date(monthStart.getFullYear(),monthStart.getMonth()+1,0).getDate(),tick),[all,tick]);const yearStart=new Date(new Date(tick).getFullYear(),0,1).getTime();const yearTotals={drive:periodDuration(all,'drive',yearStart,tick),pause:periodDuration(all,'break',yearStart,tick),rest:periodDuration(all,'rest',yearStart,tick),available:periodDuration(all,'available',yearStart,tick),other:periodDuration(all,'work',yearStart,tick)+periodDuration(all,'stationary',yearStart,tick)};const currentType=TYPES.find(x=>x.id===active?.type),todayRest=durationAt(all,'rest',today,tick),todayWork=durationAt(all,'work',today,tick),todayAvail=durationAt(all,'available',today,tick),totalToday=todayDrive+todayRest+todayWork+todayAvail;
const stat=(label,value)=><View style={styles.statRow} key={label}><Text style={styles.statLabel}>{label}</Text><Text style={styles.statValue}>{value}</Text></View>;
const meter=(label,value,limit)=><View style={styles.meterWrap} key={label}><View style={styles.statRow}><Text style={styles.statLabel}>{label}</Text><Text style={styles.statValue}>{fmt(value)} / {fmt(limit)}</Text></View><View style={styles.limitTrack}><View style={[styles.limitFill,{width:Math.min(100,value/limit*100)+'%'}]}/></View></View>;
return <View style={styles.root}><StatusBar style="light"/><View style={styles.header}><View style={styles.headerRow}><View><Text style={styles.brand}>TachoRO</Text><Text style={styles.subtitle}>ASISTENT TIMPI CONDUS • MUNCĂ • REPAUS</Text></View><TouchableOpacity style={styles.settingsButton} onPress={()=>setShowSettings(v=>!v)}><Text style={styles.settingsButtonText}>⚙ SETĂRI</Text></TouchableOpacity></View></View>
<ScrollView contentContainerStyle={styles.content}>
<View style={styles.tachoFace}>
 <View style={styles.tachoTop}><Text style={styles.tachoBrand}>DIGITAL TACHOGRAPH</Text><Text style={styles.tachoCard}>{cardIn?'▣ CARD IN':'▣ CARD OUT'}</Text></View>
 <View style={styles.dashboardScreen}>
  <View style={styles.dashboardScreenHead}><Text style={styles.dashboardScreenLabel}>ACTIVITATE CURENTĂ</Text><Text style={[styles.dashboardLive,{color:currentType?.color||'#94a3b8'}]}>● {currentType?.label||'ÎN AȘTEPTARE'}</Text></View>
  <View style={styles.dashboardMainReadout}><Text style={styles.dashboardMainTime}>{fmt(active?tick-active.start:0)}</Text><Text style={styles.dashboardMainCaption}>DURATA ACTIVITĂȚII</Text></View>
  <View style={styles.dashboardReadouts}>
   <View style={styles.dashboardReadout}><Text style={styles.dashboardValue}>{cardOutRestLocked?'—':fmt(drivingSinceBreak)}</Text><Text style={styles.dashboardCaption}>CONDUS DE LA PAUZĂ</Text></View>
   <View style={styles.dashboardReadout}><Text style={styles.dashboardValue}>{cardOutRestLocked?'—':fmt(currentDailyDrive)}</Text><Text style={styles.dashboardCaption}>CONDUS ZILNIC</Text></View>
   <View style={styles.dashboardReadout}><Text style={styles.dashboardValue}>{cardOutRestLocked?'—':fmt(weekDrive)}</Text><Text style={styles.dashboardCaption}>CONDUS SĂPTĂMÂNAL</Text></View>
  </View>
 </View>
 <View style={styles.dashboardButtons}><TouchableOpacity style={styles.dashboardKey} onPress={()=>Alert.alert("Timpuri TachoRO","Condus de la pauză: "+fmt(drivingSinceBreak)+"\nCondus zilnic: "+fmt(currentDailyDrive)+"\nCondus săptămânal: "+fmt(weekDrive))}><Text style={styles.dashboardKeySymbol}>◷</Text><Text style={styles.dashboardKeyLabel}>TIMP</Text></TouchableOpacity><TouchableOpacity style={styles.dashboardKey} onPress={cardIn?removeDriverCard:insertDriverCard}><Text style={styles.dashboardKeySymbol}>▤</Text><Text style={styles.dashboardKeyLabel}>CARD</Text></TouchableOpacity><TouchableOpacity style={styles.dashboardKey} onPress={()=>setShowSettings(v=>!v)}><Text style={styles.dashboardKeySymbol}>⚙</Text><Text style={styles.dashboardKeyLabel}>MENIU</Text></TouchableOpacity><TouchableOpacity style={styles.dashboardKey} onPress={()=>notify("Verificare TachoRO","Afișajul și sistemul de avertizare sunt active.","test-ok-"+Math.floor(now()/1000))}><Text style={styles.dashboardKeySymbol}>↵</Text><Text style={styles.dashboardKeyLabel}>OK</Text></TouchableOpacity></View>
 <Text style={styles.dashboardFoot}>TACHORO • MONITORIZARE ACTIVITATE</Text>
</View>
{showSettings&&<View style={styles.settingsPanel}><View style={styles.settingsTitleRow}><Text style={styles.settingsTitle}>SETĂRI APLICAȚIE</Text><TouchableOpacity onPress={()=>setShowSettings(false)}><Text style={styles.settingsClose}>ÎNCHIDE ✕</Text></TouchableOpacity></View><Text style={styles.settingsLabel}>MOD AVERTIZARE — ALEGE O SINGURĂ VARIANTĂ</Text>{[{id:'voice',label:'Voce'},{id:'beep',label:'Bip'},{id:'vibrate',label:'Vibrație'},{id:'voice_vibrate',label:'Voce + vibrație'},{id:'vibrate_beep',label:'Vibrație + bip'}].map(o=><TouchableOpacity key={o.id} style={styles.optionRow} onPress={()=>setAlertMode(o.id)}><Text style={styles.optionText}>{o.label}</Text><Text style={styles.optionCheck}>{alertMode===o.id?'●':'○'}</Text></TouchableOpacity>)}<View style={styles.settingsDivider}/>{[[alertBreak,setAlertBreak,'Avertizări pauză 4h15 / 4h30'],[alertDaily,setAlertDaily,'Avertizări timp zilnic 9h'],[alertWeekly,setAlertWeekly,'Avertizări săptămânale 56h / 90h']].map(([value,setter,label])=><TouchableOpacity key={label} style={styles.optionRow} onPress={()=>setter(v=>!v)}><Text style={styles.optionText}>{label}</Text><Text style={[styles.switchText,{color:value?'#16834a':'#9ca3af'}]}>{value?'ACTIV':'OPRIT'}</Text></TouchableOpacity>)}<View style={styles.settingsDivider}/><TouchableOpacity style={styles.testAlertButton} onPress={()=>notify('Test voce TachoRO','Atenție! Acesta este un test vocal. TachoRO trebuie să rostească acest mesaj în limba română.','test-'+Math.floor(now()/1000))}><Text style={styles.testAlertText}>TESTEAZĂ VOCEA</Text></TouchableOpacity><Text style={styles.hint}>Avertizările pauzei de 15 și 45 de minute sunt întotdeauna rostite vocal, chiar dacă alegi Bip. Pentru celelalte avertizări se aplică modul selectat.</Text><Text style={styles.hint}>Alertele legale și pauzele respectă aceeași alegere de mod.</Text><Text style={styles.settingsLabel}>INTERVAL DE NOAPTE (ORE LOCALE, MINIMUM 4 ORE ÎNTRE 00:00 ȘI 07:00)</Text><View style={styles.manualRow}><Text style={styles.manualUnit}>De la</Text><TextInput value={String(nightStartHour)} onChangeText={v=>{const n=Math.max(0,Math.min(3,parseInt(v||"0",10)||0));setNightStartHour(n);setNightEndHour(old=>Math.max(old,n+4));}} keyboardType="number-pad" style={styles.hoursInput}/><Text style={styles.manualUnit}>Până la</Text><TextInput value={String(nightEndHour)} onChangeText={v=>setNightEndHour(Math.max(nightStartHour+4,Math.min(7,parseInt(v||"4",10)||4)))} keyboardType="number-pad" style={styles.hoursInput}/></View><Text style={styles.hint}>Configurează intervalul național de noapte (minimum 4 ore între 00:00 și 07:00). Limita de 10h privește timpul total de muncă în orice perioadă mobilă de 24h în care există muncă de noapte.</Text></View>}
<View style={styles.statusCard}><Text style={styles.smallTitle}>TAHOGRAF DIGITAL TACHORO</Text><View style={styles.tachoBezel}><View style={styles.tachoScreen}><View style={styles.tachoScreenTop}><Text style={styles.tachoScreenLabel}>ACTIVITATE</Text><Text style={styles.tachoScreenClock}>{new Date(tick).toLocaleTimeString('ro-RO',{hour:'2-digit',minute:'2-digit'})}</Text></View><View style={styles.tachoScreenMain}><Text style={styles.tachoScreenMode}>{currentType?.label||'ÎN AȘTEPTARE'}</Text><Text style={styles.tachoScreenSymbol}>{active?.type==='drive'?'🚚':active?.type==='work'?'⚒':active?.type==='available'?'◩':active?.type==='rest'?'▱':'—'}</Text></View><View style={styles.tachoScreenStats}><View style={styles.tachoScreenStat}><Text style={styles.tachoScreenTiny}>TIMP ACTIV</Text><Text style={styles.tachoScreenValue}>{active?fmt(tick-active.start):'00:00'}</Text></View><View style={styles.tachoScreenStat}><Text style={styles.tachoScreenTiny}>CONDUS ZIUA CURENTĂ</Text><Text style={styles.tachoScreenValue}>{cardOutRestLocked?'AȘTEPTARE':fmt(currentDailyDrive)}</Text></View><View style={styles.tachoScreenStat}><Text style={styles.tachoScreenTiny}>PAUZĂ 4:30</Text><Text style={styles.tachoScreenValue}>{cardOutRestLocked?'AȘTEPTARE':fmt(Math.max(0,4.5*H-drivingSinceBreak))}</Text></View></View><View style={styles.tachoScreenBottom}><Text style={styles.tachoScreenLabel}>{cardIn?'▣ CARD INTRODUS':'▢ CARD SCOS'}</Text><Text style={styles.tachoScreenLabel}>{auto?'AUTO':'MANUAL'} · GPS</Text></View></View><View style={styles.tachoKeys}><View style={styles.tachoKey}/><View style={styles.tachoKey}/><View style={styles.tachoKey}/><View style={styles.tachoKey}/></View></View><Text style={styles.activityName}>{currentType?.label||'Nicio activitate selectată'}</Text><Text style={styles.timer}>{active?fmt(tick-active.start):'00:00'}</Text><Text style={styles.gps}>{cardOutRestLocked?'REPAUS BLOCAT — AȘTEAPTĂ INTRODUCEREA CARDULUI':active?.manualRest?'REPAUS MANUAL — RĂMÂNE ACTIV PÂNĂ LA DEPLASARE':active?.break45?'PAUZĂ DE 45 DE MINUTE — TIMP RĂMAS':' '}</Text><Text style={styles.gps}>{auto?'● MOD AUTOMAT ASISTAT':'● MOD MANUAL'} · {gps}</Text><TouchableOpacity style={styles.stopButton} onPress={stop}><Text style={styles.stopText}>ÎNCHEIE ACTIVITATEA</Text></TouchableOpacity></View><View style={styles.cardPanel}><Text style={styles.cardTitle}>CARD ȘOFER</Text><Text style={styles.cardStatus}>{cardIn?'● CARD INTRODUS — AȘTEAPTĂ SELECTAREA ACTIVITĂȚII':'○ CARD SCOS — REPAUS'}</Text><View style={styles.cardActions}><TouchableOpacity disabled={cardIn} style={[styles.cardButton,cardIn&&styles.cardDisabled]} onPress={insertDriverCard}><Text style={styles.cardButtonText}>▣ INTRODU CARDUL</Text></TouchableOpacity><TouchableOpacity disabled={!cardIn} style={[styles.cardButton,styles.cardRemove, !cardIn&&styles.cardDisabled]} onPress={removeDriverCard}><Text style={styles.cardButtonText}>▣ SCOATE CARDUL</Text></TouchableOpacity></View><Text style={styles.hint}>La introducerea cardului reîncepe sesiunea. La scoatere începe automat repausul și rămâne blocat până la următoarea introducere a cardului; GPS-ul este ignorat, indiferent de deplasare.</Text>{active?.type==='rest'&&active?.restPurpose&&<Text style={styles.cardPurpose}>REPAUS SELECTAT: {active.restPurpose}</Text>}</View>
{showRestChoice&&<Modal visible={showRestChoice} transparent animationType="fade" statusBarTranslucent onRequestClose={()=>{}}><View style={styles.modalOverlay}><View style={styles.restChoicePanel}><Text style={styles.cardTitle}>CARD SCOS — ALEGE REPAUSUL</Text><Text style={styles.hint}>Repausul a început acum. GPS-ul este oprit. Deplasarea cu autobuzul sau mașina personală nu va fi înregistrată ca și condus. Alege tipul repausului:</Text>{[{id:'DAILY_11',label:'REPAUS ZILNIC NORMAL',detail:'Minimum 11 ore'},{id:'DAILY_SPLIT_3_9',label:'REPAUS ZILNIC FRACȚIONAT',detail:'Minimum 3 ore + apoi minimum 9 ore'},{id:'DAILY_REDUCED_9',label:'REPAUS ZILNIC REDUS',detail:'Minimum 9 ore, dacă reducerea este permisă'},{id:'WEEKLY_REDUCED_24',label:'REPAUS SĂPTĂMÂNAL REDUS',detail:'Minimum 24 ore; compensarea trebuie urmărită'},{id:'WEEKLY_NORMAL_45',label:'REPAUS SĂPTĂMÂNAL NORMAL',detail:'Minimum 45 ore'}].map(o=><TouchableOpacity key={o.id} style={styles.restChoiceButton} onPress={()=>chooseRestPurpose(o.id)}><Text style={styles.restChoiceLabel}>{o.label}</Text><Text style={styles.restChoiceDetail}>{o.detail}</Text></TouchableOpacity>)}</View></View></Modal>}{editingSession&&<Modal visible={!!editingSession} transparent animationType="fade" onRequestClose={()=>setEditingSession(null)}><View style={styles.modalOverlay}><View style={styles.restChoicePanel}><Text style={styles.cardTitle}>EDITEAZĂ ACTIVITATEA</Text><Text style={styles.dateLabel}>ÎNCEPUT — ZZ.LL.AAAA HH:MM</Text><TextInput value={editStart} onChangeText={setEditStart} style={styles.dateInput}/><Text style={styles.dateLabel}>SFÂRȘIT — ZZ.LL.AAAA HH:MM</Text><TextInput value={editEnd} onChangeText={setEditEnd} style={styles.dateInput}/><TouchableOpacity style={styles.addIntervalButton} onPress={saveEditedSession}><Text style={styles.addButtonText}>SALVEAZĂ MODIFICĂRILE</Text></TouchableOpacity><TouchableOpacity style={styles.manualToggle} onPress={()=>setEditingSession(null)}><Text style={styles.manualToggleText}>ANULEAZĂ</Text></TouchableOpacity></View></View></Modal>}
<Text style={styles.section}>SELECTEAZĂ ACTIVITATEA</Text><View style={styles.activityGrid}>{TYPES.map(type=><TouchableOpacity key={type.id} style={[styles.activityButton,{borderColor:type.color,backgroundColor:active?.type===type.id?type.color:'#fff'}]} onPress={()=>changeActivity(type.id)}>{type.id==='drive'?<SteeringWheel size={38} color={active?.type===type.id?'#fff':'#16834a'}/>:<Text style={[styles.buttonSymbol,{color:active?.type===type.id?'#fff':type.color}]}>{type.symbol}</Text>}<Text style={[styles.buttonLabel,{color:active?.type===type.id?'#fff':'#172033'}]}>{type.label}</Text></TouchableOpacity>)}</View>
<TouchableOpacity style={[styles.autoButton,auto&&styles.autoOn]} onPress={toggleAutomaticMode}><Text style={styles.autoText}>{auto?'● MOD AUTOMAT ACTIV — APASĂ PENTRU MANUAL':'◎ MOD MANUAL — APASĂ PENTRU AUTOMAT GPS'}</Text></TouchableOpacity><View style={styles.report}><Text style={styles.cardTitle}>DATE GPS — {auto?'MOD AUTOMAT':'ULTIMA SESIUNE AUTOMATĂ'}</Text><View style={styles.statRow}><Text style={styles.statLabel}>Distanță înregistrată</Text><Text style={styles.statValue}>{(gpsTrip.distanceM/1000).toFixed(2)} km</Text></View><View style={styles.statRow}><Text style={styles.statLabel}>Viteză curentă</Text><Text style={styles.statValue}>{(gpsTrip.lastSpeedMps*3.6).toFixed(1)} km/h</Text></View><View style={styles.statRow}><Text style={styles.statLabel}>Viteză maximă</Text><Text style={styles.statValue}>{(gpsTrip.maxSpeedMps*3.6).toFixed(1)} km/h</Text></View><View style={styles.statRow}><Text style={styles.statLabel}>Timp deplasare GPS</Text><Text style={styles.statValue}>{fmt(gpsTrip.movingMs)}</Text></View><View style={styles.statRow}><Text style={styles.statLabel}>Timp oprit — alte activități</Text><Text style={styles.statValue}>{fmt(gpsTrip.stationaryMs)}</Text></View><Text style={styles.hint}>GPS-ul estimează distanța și viteza; pot exista erori în tuneluri, parcări sau la semnal slab. Oprirea vehiculului este trecută la alte activități, nu la conducere și nu devine automat pauză legală.</Text></View>
<TouchableOpacity style={[styles.autoButton,{backgroundColor:backgroundRunning?'#16834a':'#10243a'}]} onPress={backgroundRunning?stopBackgroundTracking:startBackgroundTracking}><Text style={styles.autoText}>{backgroundRunning?'● MONITORIZARE ÎN FUNDAL ACTIVĂ — OPREȘTE':'▶ PORNEȘTE MONITORIZAREA PERMANENTĂ'}</Text></TouchableOpacity><Text style={styles.hint}>Serviciul GPS se oprește la scoaterea cardului. Repausul continuă să fie calculat după ora de început și nu poate fi anulat de GPS sau de deplasarea în alt vehicul. La introducerea cardului reiei activitatea.</Text>
<Text style={styles.section}>CÂT MAI POȚI CONDUCE</Text><View style={styles.report}>
{meter('PERIOADA ZILNICĂ DE CONDUS — limita normală 9h',currentDailyDrive,9*H)}{stat('Disponibil până la 9h',cardOutRestLocked?'AȘTEPTARE CARD':fmt(dailyDriveRemaining))}{stat('Cu extensie la 10h (dacă este permisă)',cardOutRestLocked?'AȘTEPTARE CARD':fmt(maxDailyRemaining))}{stat('Extensii de 10h rămase săptămâna aceasta',String(extensionsLeft)+' / 2')}
<View style={styles.separator}/>{meter('SĂPTĂMÂNA CURENTĂ — 56h',weekDrive,56*H)}{stat('Mai poți conduce săptămâna aceasta',fmt(weeklyRemaining))}
<View style={styles.separator}/>{meter('DOUĂ SĂPTĂMÂNI — 90h',fortnightDrive,90*H)}{stat('Mai poți conduce în două săptămâni',fmt(fortnightRemaining))}
<View style={styles.separator}/>{stat('Condus de la ultima pauză de 45 min',cardOutRestLocked?'AȘTEPTARE CARD':fmt(drivingSinceBreak))}{stat('Până la pauza de 4h30',cardOutRestLocked?'AȘTEPTARE CARD':fmt(Math.max(0,4.5*H-drivingSinceBreak)))}
<Text style={styles.hint}>Calculul folosește înregistrările introduse în aplicație. Dacă lipsesc zile sau activități anterioare, timpul rămas nu este complet și trebuie corectat manual.</Text></View>
<Text style={styles.section}>TIMP DE MUNCĂ — DIRECTIVA 2002/15/CE</Text><View style={styles.report}>
{stat('Muncă săptămâna curentă / 60h',fmt(weeklyWork))}{stat('Media pe ultimele 4 luni / 48h',fmt(rollingWork.averagePerWeekMs)+' / săptămână')}{stat('Muncă în 24h când lucrezi între 00:00 și 07:00',fmt(nightWork))}{stat('Pauză de lucru calificată acumulată',fmt(workBreakCredit.breakCreditMs))}{stat('Pauză necesară în funcție de munca zilnică',fmt(workBreakCredit.requiredMs))}{stat('Pauză de lucru încă necesară',fmt(workBreakCredit.deficitMs))}{stat('Repausuri zilnice reduse folosite după ultimul repaus săptămânal',String(reducedDailyUsed)+' / 3')}
<Text style={styles.hint}>Munca include condusul și alte activități de lucru; disponibilitatea nu este adăugată ca timp de muncă. Intervalul de noapte este configurabil în setări și trebuie aliniat definiției naționale aplicabile. Media de patru luni este estimativă dacă istoricul importat este incomplet.</Text>
</View>
<Text style={styles.section}>REPAUS ZILNIC ȘI SĂPTĂMÂNAL</Text><View style={styles.report}>
{stat('Repausul curent',active?.type==='rest'?fmt(currentRest):'Nu este pornit')}{stat('Regula celor două săptămâni',weeklyPair.latestCompleted?(weeklyPair.latestCompleted.compliant?'Respectată în ultima pereche completă':'VERIFICĂ: lipsesc două repausuri, dintre care unul de 45h'):'Istoric insuficient pentru verificare')}
{stat('Țintă repaus zilnic','9h redus / 11h regular')}
{stat('Până la 9h repaus',active?.type==='rest'?fmt(Math.max(0,9*H-currentRest)):'—')}{stat('Până la 11h repaus',active?.type==='rest'?fmt(Math.max(0,11*H-currentRest)):'—')}
{stat('Ultimul repaus zilnic',lastDailyRest?fmt(lastDailyRest.end-lastDailyRest.start)+' · '+dateLabel(lastDailyRest.end):'Nu este înregistrat')}
<View style={styles.separator}/>{stat('Ultimul repaus săptămânal',lastWeeklyRest?fmt(lastWeeklyRest.end-lastWeeklyRest.start)+' · '+dateLabel(lastWeeklyRest.end):'Nu este înregistrat')}
{stat('Tip ultim repaus săptămânal',lastWeeklyRest?(reducedWeekly?'Redus (24–45h)':'Normal (45h+)'):'Necunoscut')}
{stat('Timp până la termenul de 6×24h',weeklyDue===null?'Adaugă istoricul repausului':weeklyDue<=0?'Termen depășit':fmt(weeklyDue))}
{stat('Repaus în săptămâna curentă',fmt(currentWeekRest))}
{stat('Compensare repaus redus restant',compensationOwed?fmt(compensationOwed):'Nicio datorie înregistrată')}{stat('Termen compensare (estimativ)',compensationDue?new Date(compensationDue).toLocaleDateString('ro-RO'):'—')}
<Text style={styles.hint}>Termenul de 6×24h se calculează de la sfârșitul ultimului repaus săptămânal introdus. TachoRO calculează datoria de compensare pentru repausurile reduse înregistrate. Confirmă manual efectuarea compensării; aplicația nu o consideră achitată automat fără un interval identificat.</Text></View>
<Text style={styles.section}>ADAUGĂ MANUAL UN REPAUS DEJA EFECTUAT</Text><View style={styles.report}>
<Text style={styles.hint}>Introdu intervalul exact din tahograf pentru repaus zilnic, de weekend sau săptămânal. Format: ZZ.LL.AAAA HH:MM. Poți folosi și butoanele rapide de mai jos, care înregistrează durata până la ora curentă.</Text>
<Text style={styles.dateLabel}>ÎNCEPUT REPAUS</Text><TextInput value={manualStart} onChangeText={setManualStart} placeholder="ZZ.LL.AAAA HH:MM" style={styles.dateInput}/><Text style={styles.dateLabel}>SFÂRȘIT REPAUS</Text><TextInput value={manualEnd} onChangeText={setManualEnd} placeholder="ZZ.LL.AAAA HH:MM" style={styles.dateInput}/><TouchableOpacity style={styles.addIntervalButton} onPress={saveManualRestInterval}><Text style={styles.addButtonText}>SALVEAZĂ INTERVALUL MANUAL</Text></TouchableOpacity>
<View style={styles.quickRow}>{['9','11','24','45'].map(v=><TouchableOpacity key={v} style={styles.quickButton} onPress={()=>addManualRest(v)}><Text style={styles.quickNumber}>{v}h</Text><Text style={styles.quickLabel}>{Number(v)<24?'ZILNIC':Number(v)===24?'SĂPT. REDUS':'SĂPT. NORMAL'}</Text></TouchableOpacity>)}</View>
<TouchableOpacity style={styles.manualToggle} onPress={()=>setShowManual(v=>!v)}><Text style={styles.manualToggleText}>{showManual?'ASCUNDE DURATA PERSONALIZATĂ':'INTRODU ALTĂ DURATĂ'}</Text></TouchableOpacity>
{showManual&&<View style={styles.manualRow}><TextInput value={manualHours} onChangeText={setManualHours} keyboardType="decimal-pad" placeholder="Ore" style={styles.hoursInput}/><Text style={styles.manualUnit}>ore de repaus</Text><TouchableOpacity style={styles.addButton} onPress={()=>addManualRest(manualHours)}><Text style={styles.addButtonText}>ADAUGĂ</Text></TouchableOpacity></View>}
</View>
<Text style={styles.section}>RAPORTUL DE ASTĂZI</Text><View style={styles.report}>{[['Condus','drive','#dc2626'],['Pauză','break','#16a34a'],['Repaus','rest','#7c3aed'],['Disponibilitate','available','#d97706'],['Alte activități','work','#2563eb']].map(([label,kind,color])=><View style={styles.statRow} key={kind}><View style={[styles.dot,{backgroundColor:color}]}/><Text style={styles.statLabel}>{label}</Text><Text style={styles.statValue}>{fmt(kind==='break'?periodDuration(all,'break',today,tick):kind==='rest'?Math.max(0,periodDuration(all,'rest',today,tick)-periodDuration(all,'break',today,tick)):kind==='work'?durationAt(all,'work',today,tick)+durationAt(all,'stationary',today,tick):kind==='available'?durationAt(all,'available',today,tick):durationAt(all,'drive',today,tick))}</Text></View>)}<View style={styles.separator}/>{stat('TOTAL ÎNREGISTRAT',fmt(totalToday))}</View>
<Text style={styles.section}>GRAFIC SĂPTĂMÂNAL — ACTIVITĂȚI</Text><View style={styles.report}><View style={styles.graphLegend}>{[{label:'Condus',color:ACTIVITY_GRAPH_COLORS.drive},{label:'Repaus',color:ACTIVITY_GRAPH_COLORS.rest},{label:'Pauză',color:ACTIVITY_GRAPH_COLORS.break},{label:'Disponibilitate',color:ACTIVITY_GRAPH_COLORS.available},{label:'Alte activități',color:ACTIVITY_GRAPH_COLORS.work}].map(x=><View key={x.label} style={styles.legendItem}><View style={[styles.legendDot,{backgroundColor:x.color}]}/><Text style={styles.legendText}>{x.label}</Text></View>)}</View>{weekGraph.map(d=>{const total=d.drive+d.rest+d.pause+d.other+d.available;return <View key={d.start} style={styles.graphDay}><Text style={styles.graphDayLabel}>{dayShort(d.start)}</Text><View style={styles.graphTrack}>{[['drive',d.drive],['rest',d.rest],['pause',d.pause],['available',d.available],['other',d.other]].map(([k,v])=>v>0?<View key={k} style={{width:(v/DAY*100)+'%',height:13,backgroundColor:k==='pause'?ACTIVITY_GRAPH_COLORS.break:ACTIVITY_GRAPH_COLORS[k]}}/>:null)}</View><Text style={styles.graphTotal}>{fmt(total)}</Text></View>})}<View style={styles.separator}/>{[['Condus',periodDuration(all,'drive',week,tick),ACTIVITY_GRAPH_COLORS.drive],['Repaus',periodDuration(all,'rest',week,tick),ACTIVITY_GRAPH_COLORS.rest],['Pauză',periodDuration(all,'break',week,tick),ACTIVITY_GRAPH_COLORS.break],['Disponibilitate',periodDuration(all,'available',week,tick),ACTIVITY_GRAPH_COLORS.available],['Alte activități',periodDuration(all,'work',week,tick)+periodDuration(all,'stationary',week,tick),ACTIVITY_GRAPH_COLORS.work]].map(([label,value,color])=><View style={styles.statRow} key={label}><View style={[styles.dot,{backgroundColor:color}]}/><Text style={styles.statLabel}>{label}</Text><Text style={styles.statValue}>{fmt(value)}</Text></View>)}</View>
<Text style={styles.section}>GRAFIC LUNAR — ACTIVITĂȚI</Text><View style={styles.report}><Text style={styles.hint}>{monthStart.toLocaleDateString('ro-RO',{month:'long',year:'numeric'})} · fiecare bară reprezintă o zi</Text>{monthGraph.map(d=>{const total=d.drive+d.rest+d.pause+d.other;return <View key={d.start} style={styles.graphDay}><Text style={styles.graphDayLabel}>{String(new Date(d.start).getDate()).padStart(2,'0')}</Text><View style={styles.graphTrack}>{[['drive',d.drive],['rest',d.rest],['pause',d.pause],['other',d.other]].map(([k,v])=>v>0?<View key={k} style={{width:(v/DAY*100)+'%',height:11,backgroundColor:k==='pause'?ACTIVITY_GRAPH_COLORS.break:ACTIVITY_GRAPH_COLORS[k]}}/>:null)}</View><Text style={styles.graphTotal}>{fmt(total)}</Text></View>})}<View style={styles.separator}/>{[['Condus',periodDuration(all,'drive',monthStart.getTime(),tick),ACTIVITY_GRAPH_COLORS.drive],['Repaus',periodDuration(all,'rest',monthStart.getTime(),tick),ACTIVITY_GRAPH_COLORS.rest],['Pauză',periodDuration(all,'break',monthStart.getTime(),tick),ACTIVITY_GRAPH_COLORS.break],['Disponibilitate',periodDuration(all,'available',monthStart.getTime(),tick),ACTIVITY_GRAPH_COLORS.available],['Alte activități',periodDuration(all,'work',monthStart.getTime(),tick)+periodDuration(all,'stationary',monthStart.getTime(),tick),ACTIVITY_GRAPH_COLORS.work]].map(([label,value,color])=><View style={styles.statRow} key={label}><View style={[styles.dot,{backgroundColor:color}]}/><Text style={styles.statLabel}>{label}</Text><Text style={styles.statValue}>{fmt(value)}</Text></View>)}</View>
<Text style={styles.section}>RAPORT ANUAL — {new Date(tick).getFullYear()}</Text><View style={styles.report}><Text style={styles.hint}>Totaluri cumulate de la 1 ianuarie; istoricul rămâne păstrat pe tot anul.</Text>{[['Condus',yearTotals.drive,'#dc2626'],['Pauză',yearTotals.pause,'#16a34a'],['Repaus',yearTotals.rest,'#7c3aed'],['Disponibilitate',yearTotals.available,'#d97706'],['Alte activități',yearTotals.other,'#2563eb']].map(([label,value,color])=><View style={styles.statRow} key={label}><View style={[styles.dot,{backgroundColor:color}]}/><Text style={styles.statLabel}>{label}</Text><Text style={styles.statValue}>{fmt(value)}</Text></View>)}</View>
<Text style={styles.section}>IMPORT CARD TAHOGRAF ȘI RAPORT PDF</Text><View style={styles.report}>
<TouchableOpacity style={styles.autoButton} onPress={importDdd}><Text style={styles.autoText}>IMPORTĂ FIȘIER .DDD / .C1B / .V1B / .TGD</Text></TouchableOpacity>
<TouchableOpacity style={[styles.autoButton,{backgroundColor:'#16834a'}]} onPress={exportPdf}><Text style={styles.autoText}>GENEREAZĂ ȘI PARTAJEAZĂ RAPORT PDF</Text></TouchableOpacity>
{dddReport&&<View style={styles.settingsPanel}><Text style={styles.cardTitle}>ULTIMA ANALIZĂ: {dddReport.fileName}</Text>{dddReport.kind==='CARD'?<><Text style={styles.hint}>Șofer: {dddReport.driverName} · {dddReport.generation} · {dddReport.days.length} zile</Text><Text style={styles.hint}>Verificare semnătură digitală: {dddReport.signatureValid?'VALIDĂ':'NECONFIRMATĂ / INVALIDĂ'}</Text><Text style={styles.hint}>Atenționări analizor: {dddReport.infringements.length}</Text>{dddReport.infringements.slice(0,20).map((x,i)=><Text key={i} style={styles.hint}>• {x.rule||'Regulă'} — {x.message||x.severity||'Verifică înregistrarea'} {x.start?dateLabel(Date.parse(x.start)):''}</Text>)}<View style={styles.separator}/>{dddReport.days.slice(-14).reverse().map((d,i)=><Text key={i} style={styles.hint}>{d.date}: condus {fmt(d.driving*60000)} · muncă {fmt(d.work*60000)} · disponibilitate {fmt(d.availability*60000)} · repaus {fmt(d.rest*60000)}</Text>)}</>:<Text style={styles.hint}>Unitate vehicul · generație {dddReport.generation} · VIN {dddReport.vin}. Avertizări parser: {(dddReport.warnings||[]).length}</Text>}{(dddReport.warnings||[]).slice(0,8).map((x,i)=><Text key={'w'+i} style={styles.hint}>Atenție parser: {String(x?.message||x)}</Text>)}</View>}
<Text style={styles.hint}>Fișierul este analizat local pe telefon. Analiza DDD este separată de jurnalul introdus manual; importul nu inventează ore exacte și nu modifică automat istoricul.</Text>
</View>
<Text style={styles.section}>ISTORIC ACTIVITĂȚI</Text><View style={styles.report}>{sorted(sessions).reverse().map((s,i)=><View style={styles.historyRow} key={String(s.start)+i}><Text style={styles.historyTitle}>{TYPES.find(t=>t.id===s.type)?.label||s.type}{s.manual?' · MANUAL':''}</Text><Text style={styles.historyTime}>{dateLabel(s.start)} – {dateLabel(s.end||tick)}</Text><Text style={styles.historyDuration}>{fmt((s.end||tick)-s.start)}</Text><TouchableOpacity style={styles.manualToggle} onPress={()=>openEditSession(s)}><Text style={styles.manualToggleText}>EDITEAZĂ INTERVALUL</Text></TouchableOpacity></View>)}{sessions.length===0&&<Text style={styles.hint}>Nu există activități înregistrate încă.</Text>}</View>
<View style={styles.footer}><Text style={styles.footerText}>TachoRO este o aplicație auxiliară, nu un tahograf omologat. Nu înlocuiește tahograful vehiculului sau cardul șoferului. Pentru calcule corecte trebuie introduse și activitățile anterioare; GPS-ul nu poate identifica singur activitatea legală la oprire.</Text></View>
</ScrollView></View>;
}
const styles=StyleSheet.create({
dashboardScreen:{backgroundColor:'#071b24',borderRadius:12,borderWidth:2,borderColor:'#5c7781',padding:13},
dashboardScreenHead:{flexDirection:'row',justifyContent:'space-between',alignItems:'center'},
dashboardScreenLabel:{fontSize:9,color:'#8faeb7',fontWeight:'900',letterSpacing:1},
dashboardLive:{fontSize:10,fontWeight:'900'},
dashboardMainReadout:{alignItems:'center',paddingVertical:12,borderBottomWidth:1,borderBottomColor:'#25414b'},
dashboardMainTime:{fontSize:43,fontWeight:'900',fontVariant:['tabular-nums'],color:'#a7f3d0',letterSpacing:2},
dashboardMainCaption:{fontSize:9,fontWeight:'800',color:'#8faeb7',letterSpacing:1.2},
dashboardReadouts:{flexDirection:'row',justifyContent:'space-between',paddingTop:12,gap:5},
dashboardReadout:{flex:1,alignItems:'center'},
dashboardValue:{fontSize:16,fontWeight:'900',fontVariant:['tabular-nums'],color:'#e4f6ee'},
dashboardCaption:{fontSize:8,fontWeight:'800',color:'#8faeb7',textAlign:'center',marginTop:4},
dashboardButtons:{flexDirection:'row',justifyContent:'space-around',paddingTop:12},
dashboardKey:{width:54,height:38,borderRadius:8,backgroundColor:'#405767',alignItems:'center',justifyContent:'center',borderWidth:1,borderColor:'#78909d'},
dashboardKeySymbol:{fontSize:15,color:'#fff',fontWeight:'900'},
dashboardKeyLabel:{fontSize:7,color:'#dbe7ef',fontWeight:'900'},
dashboardFoot:{fontSize:8,color:'#a8bac4',textAlign:'center',letterSpacing:1.2,marginTop:9},

modalOverlay:{position:'absolute',top:0,bottom:0,left:0,right:0,zIndex:1000,backgroundColor:'rgba(0,0,0,0.72)',justifyContent:'center',padding:18},restChoicePanel:{backgroundColor:'#fff',borderRadius:18,padding:18,gap:10,maxHeight:'90%'},restChoiceButton:{backgroundColor:'#eaf1f7',borderRadius:12,padding:14,borderWidth:1,borderColor:'#cbd5e1'},restChoiceLabel:{fontSize:14,fontWeight:'800',color:'#10243a'},restChoiceDetail:{fontSize:12,color:'#475569',marginTop:4},
root:{flex:1,backgroundColor:'#eef2f6'},header:{backgroundColor:'#10243a',paddingTop:Platform.OS==='android'?42:54,paddingBottom:18,paddingHorizontal:20},headerRow:{flexDirection:'row',alignItems:'center',justifyContent:'space-between'},settingsButton:{backgroundColor:'#29445f',paddingVertical:11,paddingHorizontal:13,borderRadius:10},settingsButtonText:{color:'#fff',fontSize:11,fontWeight:'900'},settingsPanel:{backgroundColor:'#fff',borderRadius:14,padding:15,elevation:3,marginBottom:15},settingsTitleRow:{flexDirection:'row',justifyContent:'space-between',alignItems:'center',marginBottom:12},settingsTitle:{fontSize:15,fontWeight:'900',color:'#10243a'},settingsClose:{fontSize:10,fontWeight:'900',color:'#64748b'},settingsLabel:{fontSize:10,fontWeight:'900',color:'#536273',marginTop:8,marginBottom:4},optionRow:{flexDirection:'row',alignItems:'center',paddingVertical:12,borderBottomWidth:1,borderBottomColor:'#edf0f3'},optionText:{flex:1,fontSize:12,fontWeight:'700',color:'#344256'},optionCheck:{fontSize:18,color:'#1769aa',fontWeight:'900'},switchText:{fontSize:10,fontWeight:'900'},settingsDivider:{height:1,backgroundColor:'#dfe5eb',marginVertical:8},testAlertButton:{backgroundColor:'#1769aa',padding:13,borderRadius:9,alignItems:'center',marginTop:8},testAlertText:{color:'#fff',fontWeight:'900',fontSize:11},brand:{color:'#fff',fontSize:29,fontWeight:'900',letterSpacing:1},subtitle:{color:'#a9bfd3',fontSize:10,fontWeight:'700',letterSpacing:1.1,marginTop:3},
content:{padding:15,paddingBottom:40},
tachoFace:{backgroundColor:'#263746',borderRadius:22,padding:13,borderWidth:2,borderColor:'#637887',elevation:5,marginBottom:15},
tachoTop:{flexDirection:'row',justifyContent:'space-between',alignItems:'center',paddingHorizontal:4,paddingBottom:10},
tachoBrand:{fontSize:10,fontWeight:'900',letterSpacing:1.5,color:'#dbe7ef'},
tachoCard:{fontSize:9,fontWeight:'900',color:'#9de7c2'},
tachoScreen:{backgroundColor:'#071b24',borderRadius:12,borderWidth:2,borderColor:'#5c7781',padding:13},
tachoScreenHead:{flexDirection:'row',justifyContent:'space-between',alignItems:'center'},
tachoScreenLabel:{fontSize:9,color:'#8faeb7',fontWeight:'900',letterSpacing:1},
tachoLive:{fontSize:10,fontWeight:'900'},
tachoMainReadout:{alignItems:'center',paddingVertical:12,borderBottomWidth:1,borderBottomColor:'#25414b'},
tachoMainTime:{fontSize:43,fontWeight:'900',fontVariant:['tabular-nums'],color:'#a7f3d0',letterSpacing:2},
tachoMainCaption:{fontSize:9,fontWeight:'800',color:'#8faeb7',letterSpacing:1.2},
tachoReadouts:{flexDirection:'row',justifyContent:'space-between',paddingTop:12,gap:5},
tachoReadout:{flex:1,alignItems:'center'},
tachoValue:{fontSize:16,fontWeight:'900',fontVariant:['tabular-nums'],color:'#e4f6ee'},
tachoCaption:{fontSize:8,fontWeight:'800',color:'#8faeb7',textAlign:'center',marginTop:4},
tachoButtons:{flexDirection:'row',justifyContent:'space-around',paddingTop:12},
tachoKey:{width:54,height:38,borderRadius:8,backgroundColor:'#405767',alignItems:'center',justifyContent:'center',borderWidth:1,borderColor:'#78909d'},
tachoKeySymbol:{fontSize:15,color:'#fff',fontWeight:'900'},
tachoKeyLabel:{fontSize:7,color:'#dbe7ef',fontWeight:'900'},
tachoFoot:{fontSize:8,color:'#a8bac4',textAlign:'center',letterSpacing:1.2,marginTop:9},cardPanel:{backgroundColor:'#fff',borderRadius:15,padding:15,marginTop:16,elevation:2},cardTitle:{fontSize:13,fontWeight:'900',color:'#23364b'},cardStatus:{fontSize:12,fontWeight:'900',color:'#16834a',marginTop:8},cardActions:{flexDirection:'row',gap:8,marginTop:12},cardButton:{flex:1,backgroundColor:'#16834a',padding:13,borderRadius:9,alignItems:'center'},cardRemove:{backgroundColor:'#1769aa'},cardDisabled:{opacity:.35},cardButtonText:{color:'#fff',fontWeight:'900',fontSize:10,textAlign:'center'},cardPurpose:{fontSize:11,fontWeight:'900',color:'#1769aa',marginTop:10},statusCard:{backgroundColor:'#fff',borderRadius:18,padding:18,alignItems:'center',elevation:3},tachoBezel:{width:'100%',backgroundColor:'#243746',borderRadius:18,padding:12,borderWidth:3,borderColor:'#9aa9b5',elevation:5},tachoScreen:{backgroundColor:'#b9d1b5',borderRadius:8,padding:10,borderWidth:3,borderColor:'#526c61'},tachoScreenTop:{flexDirection:'row',justifyContent:'space-between',alignItems:'center'},tachoScreenLabel:{fontSize:9,fontWeight:'900',color:'#263d35'},tachoScreenClock:{fontSize:16,fontWeight:'900',color:'#152b22',fontVariant:['tabular-nums']},tachoScreenMain:{flexDirection:'row',justifyContent:'space-between',alignItems:'center',paddingVertical:8,borderBottomWidth:1,borderTopWidth:1,borderColor:'#78917f',marginTop:6},tachoScreenMode:{fontSize:12,fontWeight:'900',color:'#142b22'},tachoScreenSymbol:{fontSize:27},tachoScreenStats:{flexDirection:'row',justifyContent:'space-between',paddingVertical:8},tachoScreenStat:{alignItems:'center',flex:1},tachoScreenTiny:{fontSize:7,fontWeight:'900',color:'#40594b'},tachoScreenValue:{fontSize:14,fontWeight:'900',color:'#10271d',fontVariant:['tabular-nums'],marginTop:3},tachoScreenBottom:{flexDirection:'row',justifyContent:'space-between',borderTopWidth:1,borderColor:'#78917f',paddingTop:6},tachoKeys:{flexDirection:'row',justifyContent:'space-around',paddingTop:10},tachoKey:{width:24,height:8,borderRadius:4,backgroundColor:'#b7c5cf',borderWidth:1,borderColor:'#536778'},smallTitle:{fontSize:11,color:'#718096',fontWeight:'800',letterSpacing:1},activitySymbol:{fontSize:45,fontWeight:'900',marginTop:6},activityName:{fontSize:16,fontWeight:'900',color:'#172033'},timer:{fontSize:42,fontWeight:'900',color:'#10243a',fontVariant:['tabular-nums'],marginTop:5},gps:{fontSize:10,color:'#64748b',fontWeight:'700',marginTop:6,textAlign:'center'},stopButton:{backgroundColor:'#e9eef4',paddingVertical:12,paddingHorizontal:24,borderRadius:10,marginTop:15,width:'100%',alignItems:'center'},stopText:{fontWeight:'900',color:'#26384a',fontSize:12},
section:{fontSize:13,fontWeight:'900',color:'#23364b',marginTop:22,marginBottom:10,letterSpacing:.5},activityGrid:{flexDirection:'row',flexWrap:'wrap',gap:9},activityButton:{width:'48%',minHeight:100,borderWidth:1.5,borderRadius:13,alignItems:'center',justifyContent:'center',padding:10},buttonSymbol:{fontSize:31,fontWeight:'900'},buttonLabel:{fontSize:11,fontWeight:'900',textAlign:'center',marginTop:5},autoButton:{backgroundColor:'#1769aa',borderRadius:12,padding:15,alignItems:'center',marginTop:14},autoOn:{backgroundColor:'#16834a'},autoText:{color:'#fff',fontWeight:'900',fontSize:12},
hint:{fontSize:11,color:'#64748b',lineHeight:16,marginTop:9},report:{backgroundColor:'#fff',borderRadius:14,padding:15,elevation:2},statRow:{flexDirection:'row',alignItems:'center',paddingVertical:8},dot:{width:8,height:8,borderRadius:4,marginRight:9},statLabel:{flex:1,fontSize:12,color:'#344256',fontWeight:'700'},statValue:{fontSize:13,color:'#10243a',fontWeight:'900',fontVariant:['tabular-nums'],textAlign:'right',maxWidth:'48%'},separator:{height:1,backgroundColor:'#e6ebf0',marginVertical:6},meterWrap:{marginBottom:5},limitTrack:{height:8,backgroundColor:'#e8edf2',borderRadius:8,overflow:'hidden',marginTop:4},limitFill:{height:8,backgroundColor:'#1769aa',borderRadius:8},
dateLabel:{fontSize:10,fontWeight:'900',color:'#536273',marginTop:12,marginBottom:5},dateInput:{borderWidth:1,borderColor:'#cbd5e1',borderRadius:8,padding:11,fontSize:14,color:'#10243a',marginBottom:5},addIntervalButton:{backgroundColor:'#16834a',padding:13,borderRadius:9,alignItems:'center',marginTop:9},quickRow:{flexDirection:'row',gap:7,marginTop:14},quickButton:{flex:1,backgroundColor:'#eaf1f7',borderRadius:10,paddingVertical:12,alignItems:'center'},quickNumber:{fontSize:20,fontWeight:'900',color:'#1769aa'},quickLabel:{fontSize:8,fontWeight:'800',color:'#536273',marginTop:3,textAlign:'center'},manualToggle:{backgroundColor:'#10243a',padding:12,borderRadius:9,alignItems:'center',marginTop:12},manualToggleText:{color:'#fff',fontWeight:'900',fontSize:11},manualRow:{flexDirection:'row',alignItems:'center',gap:8,marginTop:12},hoursInput:{width:75,borderWidth:1,borderColor:'#cbd5e1',borderRadius:8,padding:10,fontSize:18,color:'#10243a',textAlign:'center'},manualUnit:{flex:1,fontSize:11,color:'#526173'},addButton:{backgroundColor:'#16834a',padding:12,borderRadius:8},addButtonText:{color:'#fff',fontWeight:'900',fontSize:11},
graphLegend:{flexDirection:'row',flexWrap:'wrap',gap:12,marginBottom:12},legendItem:{flexDirection:'row',alignItems:'center',gap:5},legendDot:{width:10,height:10,borderRadius:2},legendText:{fontSize:10,color:'#344256',fontWeight:'700'},graphDay:{flexDirection:'row',alignItems:'center',gap:7,marginVertical:4},graphDayLabel:{width:39,fontSize:10,color:'#536273',fontWeight:'800'},graphTrack:{flex:1,height:13,backgroundColor:'#edf1f5',borderRadius:3,overflow:'hidden',flexDirection:'row'},graphTotal:{width:43,textAlign:'right',fontSize:9,color:'#10243a',fontWeight:'800'},historyRow:{paddingVertical:9,borderBottomWidth:1,borderBottomColor:'#edf0f3'},historyTitle:{fontSize:11,fontWeight:'900',color:'#26384a'},historyTime:{fontSize:10,color:'#64748b',marginTop:3},historyDuration:{fontSize:12,fontWeight:'900',color:'#1769aa',marginTop:3},footer:{padding:14,marginTop:18,backgroundColor:'#fff',borderRadius:12},footerText:{fontSize:10,color:'#6b7280',lineHeight:15,textAlign:'center'}
});