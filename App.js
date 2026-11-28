import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Alert, AppState, Platform, ScrollView, StyleSheet, Text, TouchableOpacity, View, Vibration } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Location from 'expo-location';
import * as Notifications from 'expo-notifications';
import { StatusBar } from 'expo-status-bar';

Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowAlert: true, shouldPlaySound: true, shouldSetBadge: false,
  }),
});

const KEY = 'tachoro_state_v1';
const TYPES = [
  { id: 'drive', label: 'CONDUS', symbol: '◉', color: '#1769aa' },
  { id: 'work', label: 'ALTE ACTIVITĂȚI', symbol: '⚒', color: '#8b5a2b' },
  { id: 'available', label: 'DISPONIBILITATE', symbol: '◩', color: '#6b7280' },
  { id: 'rest', label: 'REPAUS', symbol: '▱', color: '#16834a' },
];
const now = () => Date.now();
const dayStart = (t) => { const d = new Date(t); d.setHours(0,0,0,0); return d.getTime(); };
const fmt = (ms) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return String(h).padStart(2,'0') + ':' + String(m).padStart(2,'0');
};
const weekStart = (t) => {
  const d = new Date(t); d.setHours(0,0,0,0);
  const day = (d.getDay() + 6) % 7; d.setDate(d.getDate() - day); return d.getTime();
};
const durationAt = (sessions, type, from, to) => sessions.reduce((sum, s) => {
  if (s.type !== type) return sum;
  const a = Math.max(s.start, from), b = Math.min(s.end || to, to);
  return sum + Math.max(0, b - a);
}, 0);

export default function App() {
  const [sessions, setSessions] = useState([]);
  const [active, setActive] = useState(null);
  const [tick, setTick] = useState(now());
  const [auto, setAuto] = useState(false);
  const [gps, setGps] = useState('GPS neactiv');
  const [loaded, setLoaded] = useState(false);
  const [alerted, setAlerted] = useState({});
  const watch = useRef(null);
  const activeRef = useRef(null);
  const sessionsRef = useRef([]);
  activeRef.current = active; sessionsRef.current = sessions;

  useEffect(() => {
    (async () => {
      try {
        const raw = await AsyncStorage.getItem(KEY);
        if (raw) {
          const data = JSON.parse(raw);
          setSessions(Array.isArray(data.sessions) ? data.sessions : []);
          setActive(data.active || null);
          setAlerted(data.alerted || {});
        }
        if (Platform.OS === 'android') {
          await Notifications.setNotificationChannelAsync('tachoro-alerts', {
            name: 'Alerte TachoRO', importance: Notifications.AndroidImportance.MAX,
            sound: 'default', vibrationPattern: [0, 500, 250, 500],
          });
        }
        await Notifications.requestPermissionsAsync();
      } catch (e) {}
      setLoaded(true);
    })();
  }, []);

  useEffect(() => {
    if (!loaded) return;
    AsyncStorage.setItem(KEY, JSON.stringify({ sessions, active, alerted })).catch(() => {});
  }, [sessions, active, alerted, loaded]);

  useEffect(() => {
    const id = setInterval(() => setTick(now()), 1000);
    return () => clearInterval(id);
  }, []);

  const all = useMemo(() => active ? [...sessions, active] : sessions, [sessions, active]);
  const todayDrive = durationAt(all, 'drive', dayStart(tick), tick);
  const weekDrive = durationAt(all, 'drive', weekStart(tick), tick);
  const currentDrive = active?.type === 'drive' ? tick - active.start : 0;
  const drivingSinceBreak = useMemo(() => {
    let total = 0, lastBreak = null;
    const sorted = [...all].sort((a,b) => a.start-b.start);
    for (const s of sorted) {
      const end = s.end || tick;
      if (s.type === 'rest') {
        if (end - s.start >= 45*60000) { total = 0; lastBreak = s.start; }
      } else if (s.type === 'drive') {
        total += Math.max(0, end - Math.max(s.start, lastBreak || 0));
      }
    }
    return total;
  }, [all, tick]);

  const notify = async (title, body, key) => {
    if (alerted[key]) return;
    setAlerted(v => ({...v, [key]: true}));
    Vibration.vibrate([0,700,300,700]);
    try {
      await Notifications.scheduleNotificationAsync({
        content: { title, body, sound: 'default', channelId: 'tachoro-alerts' },
        trigger: null,
      });
    } catch (e) { Alert.alert(title, body); }
  };

  useEffect(() => {
    if (!loaded) return;
    const checks = [
      [drivingSinceBreak >= 4.25*3600000, 'drive415', 'Atenție: 4h15 de condus', 'În curând trebuie efectuată pauza regulamentară.'],
      [drivingSinceBreak >= 4.5*3600000, 'drive430', 'Limită 4h30 condus', 'Oprește și efectuează pauza necesară.'],
      [todayDrive >= 9*3600000, 'daily9', 'Atenție: 9 ore de condus azi', 'Verifică limita zilnică și eventualele prelungiri permise.'],
      [weekDrive >= 56*3600000, 'week56', 'Limită săptămânală 56 ore', 'Verifică timpul de condus săptămânal.'],
      [weekDrive >= 90*3600000, 'fortnight90', 'Limită 90 ore în două săptămâni', 'Verifică totalul pe două săptămâni.'],
    ];
    checks.forEach(([yes, key, title, body]) => { if (yes) notify(title, body, key); });
  }, [drivingSinceBreak, todayDrive, weekDrive, loaded]);

  const changeActivity = (type) => {
    const t = now();
    setSessions(prev => activeRef.current ? [...prev, {...activeRef.current, end:t}] : prev);
    setActive({ type, start:t });
    setAlerted({});
  };

  const stop = () => {
    const t = now();
    if (activeRef.current) setSessions(prev => [...prev, {...activeRef.current, end:t}]);
    setActive(null);
  };

  useEffect(() => {
    if (!auto || !loaded) {
      if (watch.current) { watch.current.remove(); watch.current = null; }
      if (!auto) setGps('GPS neactiv');
      return;
    }
    let cancelled = false;
    (async () => {
      const perm = await Location.requestForegroundPermissionsAsync();
      if (perm.status !== 'granted') { setGps('Permisiune GPS refuzată'); setAuto(false); return; }
      setGps('Se detectează deplasarea…');
      watch.current = await Location.watchPositionAsync(
        { accuracy: Location.Accuracy.Balanced, timeInterval: 5000, distanceInterval: 15 },
        (loc) => {
          if (cancelled) return;
          const speed = loc.coords.speed || 0;
          if (speed >= 2.2 && activeRef.current?.type !== 'drive') {
            setGps('Deplasare detectată — CONDUS');
            changeActivity('drive');
          } else if (speed < 1 && activeRef.current?.type === 'drive') {
            setGps('Vehicul oprit — confirmă manual activitatea');
            Vibration.vibrate(250);
            Alert.alert('Vehicul oprit', 'GPS-ul nu poate stabili dacă este repaus, disponibilitate sau alte activități. Selectează manual activitatea corectă.');
          } else {
            setGps(speed >= 2.2 ? 'Deplasare detectată' : 'Vehicul staționar');
          }
        }
      );
    })().catch(() => setGps('Eroare GPS'));
    return () => { cancelled = true; if (watch.current) { watch.current.remove(); watch.current = null; } };
  }, [auto, loaded]);

  const currentType = TYPES.find(x => x.id === active?.type);
  const todayRest = durationAt(all, 'rest', dayStart(tick), tick);
  const todayWork = durationAt(all, 'work', dayStart(tick), tick);
  const todayAvail = durationAt(all, 'available', dayStart(tick), tick);
  const totalToday = todayDrive + todayRest + todayWork + todayAvail;
  const status = (type, ms) => (
    <View style={styles.statRow} key={type.id}>
      <View style={[styles.dot,{backgroundColor:type.color}]} />
      <Text style={styles.statLabel}>{type.symbol}  {type.label}</Text>
      <Text style={styles.statValue}>{fmt(ms)}</Text>
    </View>
  );

  return (
    <View style={styles.root}>
      <StatusBar style="light" />
      <View style={styles.header}>
        <Text style={styles.brand}>TachoRO</Text>
        <Text style={styles.subtitle}>JURNAL TIMPI ȘI ACTIVITĂȚI • CAMION</Text>
      </View>
      <ScrollView contentContainerStyle={styles.content}>
        <View style={styles.statusCard}>
          <Text style={styles.smallTitle}>ACTIVITATE CURENTĂ</Text>
          <Text style={[styles.activitySymbol,{color:currentType?.color || '#64748b'}]}>{currentType?.symbol || '—'}</Text>
          <Text style={styles.activityName}>{currentType?.label || 'Nicio activitate selectată'}</Text>
          <Text style={styles.timer}>{active ? fmt(tick-active.start) : '00:00'}</Text>
          <Text style={styles.gps}>{auto ? '● MOD AUTOMAT ASISTAT' : '● MOD MANUAL'} · {gps}</Text>
          <TouchableOpacity style={styles.stopButton} onPress={stop}><Text style={styles.stopText}>ÎNCHEIE ACTIVITATEA</Text></TouchableOpacity>
        </View>

        <Text style={styles.section}>SELECTEAZĂ ACTIVITATEA</Text>
        <View style={styles.activityGrid}>
          {TYPES.map(type => (
            <TouchableOpacity key={type.id} style={[styles.activityButton,{borderColor:type.color,backgroundColor:active?.type===type.id ? type.color : '#fff'}]} onPress={() => changeActivity(type.id)}>
              <Text style={[styles.buttonSymbol,{color:active?.type===type.id?'#fff':type.color}]}>{type.symbol}</Text>
              <Text style={[styles.buttonLabel,{color:active?.type===type.id?'#fff':'#172033'}]}>{type.label}</Text>
            </TouchableOpacity>
          ))}
        </View>

        <TouchableOpacity style={[styles.autoButton,auto && styles.autoOn]} onPress={() => setAuto(v=>!v)}>
          <Text style={styles.autoText}>{auto ? '● OPREȘTE MODUL AUTOMAT' : '◎ PORNEȘTE MODUL AUTOMAT GPS'}</Text>
        </TouchableOpacity>
        <Text style={styles.hint}>Modul automat detectează deplasarea. La oprire trebuie să confirmi manual dacă este repaus, disponibilitate sau altă activitate.</Text>

        <Text style={styles.section}>RAPORTUL DE ASTĂZI</Text>
        <View style={styles.report}>
          {status(TYPES[0],todayDrive)}
          {status(TYPES[1],todayWork)}
          {status(TYPES[2],todayAvail)}
          {status(TYPES[3],todayRest)}
          <View style={styles.separator}/>
          <View style={styles.statRow}><Text style={styles.statLabel}>TOTAL ÎNREGISTRAT</Text><Text style={styles.statValue}>{fmt(totalToday)}</Text></View>
        </View>

        <Text style={styles.section}>INDICATORI DE CONDUS</Text>
        <View style={styles.report}>
          <View style={styles.statRow}><Text style={styles.statLabel}>Condus de la ultima pauză de 45 min</Text><Text style={styles.statValue}>{fmt(drivingSinceBreak)}</Text></View>
          <View style={styles.statRow}><Text style={styles.statLabel}>Condus săptămâna curentă</Text><Text style={styles.statValue}>{fmt(weekDrive)}</Text></View>
          <View style={styles.limitTrack}><View style={[styles.limitFill,{width:Math.min(100,drivingSinceBreak/(4.5*3600000)*100)+'%'}]}/></View>
          <Text style={styles.hint}>Referințe orientative: 4h30 între pauze, 9h condus zilnic (10h de cel mult două ori pe săptămână), 56h săptămânal și 90h în două săptămâni.</Text>
        </View>
        <View style={styles.footer}><Text style={styles.footerText}>TachoRO este o aplicație auxiliară, nu un tahograf omologat. Nu înlocuiește tahograful vehiculului, cardul șoferului sau verificarea legală a înregistrărilor. GPS-ul nu poate determina singur activitatea legală la oprire.</Text></View>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  root:{flex:1,backgroundColor:'#eef2f6'},
  header:{backgroundColor:'#10243a',paddingTop:Platform.OS==='android'?42:54,paddingBottom:18,paddingHorizontal:20},
  brand:{color:'#fff',fontSize:29,fontWeight:'900',letterSpacing:1},
  subtitle:{color:'#a9bfd3',fontSize:10,fontWeight:'700',letterSpacing:1.2,marginTop:3},
  content:{padding:15,paddingBottom:35},
  statusCard:{backgroundColor:'#fff',borderRadius:18,padding:18,alignItems:'center',elevation:3},
  smallTitle:{fontSize:11,color:'#718096',fontWeight:'800',letterSpacing:1},
  activitySymbol:{fontSize:45,fontWeight:'900',marginTop:6},
  activityName:{fontSize:16,fontWeight:'900',color:'#172033'},
  timer:{fontSize:42,fontWeight:'900',color:'#10243a',fontVariant:['tabular-nums'],marginTop:5},
  gps:{fontSize:10,color:'#64748b',fontWeight:'700',marginTop:6,textAlign:'center'},
  stopButton:{backgroundColor:'#e9eef4',paddingVertical:12,paddingHorizontal:24,borderRadius:10,marginTop:15,width:'100%',alignItems:'center'},
  stopText:{fontWeight:'900',color:'#26384a',fontSize:12},
  section:{fontSize:13,fontWeight:'900',color:'#23364b',marginTop:22,marginBottom:10,letterSpacing:.5},
  activityGrid:{flexDirection:'row',flexWrap:'wrap',gap:9},
  activityButton:{width:'48%',minHeight:100,borderWidth:1.5,borderRadius:13,alignItems:'center',justifyContent:'center',padding:10},
  buttonSymbol:{fontSize:31,fontWeight:'900'},
  buttonLabel:{fontSize:11,fontWeight:'900',textAlign:'center',marginTop:5},
  autoButton:{backgroundColor:'#1769aa',borderRadius:12,padding:15,alignItems:'center',marginTop:14},
  autoOn:{backgroundColor:'#16834a'},
  autoText:{color:'#fff',fontWeight:'900',fontSize:12},
  hint:{fontSize:11,color:'#64748b',lineHeight:16,marginTop:9},
  report:{backgroundColor:'#fff',borderRadius:14,padding:15,elevation:2},
  statRow:{flexDirection:'row',alignItems:'center',paddingVertical:8},
  dot:{width:8,height:8,borderRadius:4,marginRight:9},
  statLabel:{flex:1,fontSize:12,color:'#344256',fontWeight:'700'},
  statValue:{fontSize:14,color:'#10243a',fontWeight:'900',fontVariant:['tabular-nums']},
  separator:{height:1,backgroundColor:'#e6ebf0',marginVertical:6},
  limitTrack:{height:9,backgroundColor:'#e8edf2',borderRadius:8,overflow:'hidden',marginTop:9},
  limitFill:{height:9,backgroundColor:'#1769aa',borderRadius:8},
  footer:{padding:14,marginTop:18,backgroundColor:'#fff',borderRadius:12},
  footerText:{fontSize:10,color:'#6b7280',lineHeight:15,textAlign:'center'},
});
