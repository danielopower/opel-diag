"use strict";
/* Opel Diag — native Android. Same OP-COM protocol as the Windows/web apps, but the
   low-level USB goes through the native bridge (window.AndroidUSB), which uses Android's
   usb-serial library to take the FTDI chip directly. Read-only except guarded clear. */
const $=id=>document.getElementById(id), $$=s=>[...document.querySelectorAll(s)];
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const hex=b=>[...b].map(x=>x.toString(16).padStart(2,"0")).join("");
const u=(b,i=0,n=b.length-i)=>{let v=0;for(let k=0;k<n;k++)v=v*256+b[i+k];return v;};
const bytesFromHex=h=>{const o=[];h=h.replace(/\s/g,"");for(let i=0;i<h.length;i+=2)o.push(parseInt(h.substr(i,2),16));return o;};
const fmt=x=>(typeof x==="number")?(Math.abs(x)>=100?Math.round(x):Math.round(x*10)/10):x;
function log(m){const el=$("log");if(el){el.textContent+=`[${new Date().toLocaleTimeString()}] ${m}\n`;el.scrollTop=el.scrollHeight;}}
function toast(m){const t=$("toast");t.textContent=m;t.classList.add("show");clearTimeout(t._h);t._h=setTimeout(()=>t.classList.remove("show"),2600);}
function setLed(cls,txt){const l=$("led");l.className="led"+(cls?" "+cls:"");$("ledtxt").textContent=txt;}
function step(n,s,sub){const d=$("d-"+n),m={run:"…",ok:"✓",fail:"✗"};d.className="dot2"+(s?" "+s:"");if(m[s])d.textContent=m[s];if(sub!=null)$("s-"+n).textContent=sub;}
function verdict(k,t){const v=$("verdict");v.className="verdict"+(k?" "+k:"");v.querySelector(".ico").textContent=({ok:"✓",err:"✗",run:"…"})[k]||"○";$("verdictTxt").textContent=t;}

/* ---------- parameters ---------- */
const REQ_ID=0x7E0,REP_ID=0x7E8,BYTE_GAP=2;
const ADAPTER_CMDS=new Set([0xAB,0xAA,0xAC,0x74,0x73,0x8E,0x84,0x20,0x81,0x82,0x83,0x90]);
const READ_SERVICES=new Set([0x01,0x03,0x09,0x22]), WRITE_SERVICES=new Set([0x04,0x14]);
// key, label, request, fn(dataBytes), unit, category, confirmed
const PARAMS=[
 // Engine
 ["rpm","Engine speed","010C",d=>u(d,0,2)/4,"rpm","Engine",1],
 ["speed","Vehicle speed","010D",d=>d[0],"km/h","Engine",1],
 ["load","Engine load","0104",d=>d[0]*100/255,"%","Engine",1],
 ["absload","Absolute load","0143",d=>u(d,0,2)*100/255,"%","Engine",0],
 ["coolant","Coolant temp","0105",d=>d[0]-40,"°C","Engine",1],
 ["oil","Oil temp","015C",d=>d[0]-40,"°C","Engine",0],
 ["runtime","Run time","011F",d=>u(d,0,2),"s","Engine",0],
 ["distclr","Distance since codes cleared","0131",d=>u(d,0,2),"km","Engine",0],
 // Fuel
 ["railp","Fuel rail pressure","0123",d=>u(d,0,2)*10,"kPa","Fuel",0],
 ["railprel","Rail pressure (rel)","0122",d=>u(d,0,2)*0.079,"kPa","Fuel",0],
 ["fuelrate","Fuel rate","015E",d=>u(d,0,2)/20,"L/h","Fuel",0],
 ["fuellevel","Fuel level","012F",d=>d[0]*100/255,"%","Fuel",0],
 // Air & turbo
 ["maf","Air flow (MAF)","0110",d=>u(d,0,2)/100,"g/s","Air & turbo",0],
 ["map","Manifold pressure","010B",d=>d[0],"kPa","Air & turbo",1],
 ["baro","Barometric pressure","0133",d=>d[0],"kPa","Air & turbo",0],
 ["intake","Intake air temp","010F",d=>d[0]-40,"°C","Air & turbo",1],
 ["ambient","Ambient air temp","0146",d=>d[0]-40,"°C","Air & turbo",0],
 ["cmdthr","Commanded throttle","014C",d=>d[0]*100/255,"%","Air & turbo",0],
 // EGR
 ["egrcmd","Commanded EGR","012C",d=>d[0]*100/255,"%","EGR",0],
 ["egrerr","EGR error","012D",d=>(d[0]-128)*100/128,"%","EGR",0],
 // DPF & exhaust
 ["dpf","DPF soot load","223275",d=>d[0],"%","DPF & exhaust",0],
 ["dpf_alt","DPF soot (alt code)","22336A",d=>d[0]*100/255,"%","DPF & exhaust",0],
 ["regen","Regeneration state","223274",d=>d[0],"","DPF & exhaust",0],
 ["regenkm","Distance since regen","223277",d=>u(d),"km","DPF & exhaust",0],
 ["dpfkm","Distance since DPF change","223276",d=>u(d),"km","DPF & exhaust",0],
 ["dpfp","DPF differential pressure","223273",d=>d[0],"kPa","DPF & exhaust",0],
 ["dpftemp","DPF temperature","017C",d=>u(d,0,2)/10-40,"°C","DPF & exhaust",0],
 ["egt1","Exhaust temp (pre-DPF)","223425",d=>u(d,0,2)/10-40,"°C","DPF & exhaust",0],
 // Electrical
 ["volt","Module voltage","0142",d=>u(d,0,2)/1000,"V","Electrical",1],
 // Pedals & switches
 ["throttle","Throttle position","0111",d=>d[0]*100/255,"%","Pedals",1],
 ["pedal","Accelerator pedal D","0149",d=>d[0]*100/255,"%","Pedals",0],
 ["pedalE","Accelerator pedal E","014A",d=>d[0]*100/255,"%","Pedals",0],
 // Lambda
 ["lambda","Commanded equiv ratio","0144",d=>u(d,0,2)*2/65536,"","Lambda",0],
];
const CATEGORIES=["Engine","Fuel","Air & turbo","EGR","DPF & exhaust","Electrical","Pedals","Lambda"];
const P=Object.fromEntries(PARAMS.map(p=>[p[0],p]));
const RANGES={coolant:[70,105,"Coolant outside the normal 70–105 °C band"],
  volt:[12.2,15,"Charging voltage looks off (≈12.4 V off, ≈14 V running)"],
  dpf:[0,95,"DPF soot load very high — a regeneration is due or not completing"],
  dpfp:[0,30,"High DPF back-pressure — filter may be clogging"],
  egt1:[0,750,"Exhaust gas temperature high"]};
const DTC_DESC={P2002:"DPF efficiency below threshold",P2452:"DPF pressure sensor circuit",P2453:"DPF pressure sensor range/performance",
  P0401:"EGR flow insufficient",P0402:"EGR flow excessive",P0113:"Intake air temp sensor high",P0088:"Fuel rail pressure too high",
  P0299:"Turbo underboost",P0234:"Turbo overboost",P0670:"Glow plug module circuit"};
function decodeDtc(raw){return "PCBU"[(raw>>14)&3]+((raw>>12)&3)+((raw>>8)&0xF).toString(16).toUpperCase()+((raw>>4)&0xF).toString(16).toUpperCase()+(raw&0xF).toString(16).toUpperCase();}

/* ---------- native USB transport ---------- */
const hasBridge=()=>typeof window!=="undefined" && !!window.AndroidUSB;
class NativeLink{
  async open(){ try{ return JSON.parse(AndroidUSB.open()); }catch(e){ return {ok:false,error:e.message}; } }
  requestPermission(){ try{ AndroidUSB.requestPermission(); }catch(e){} }
  writeFrame(bytes){ AndroidUSB.writeFrame(hex(bytes), BYTE_GAP); }   // native paces each byte
  read(){ const h=AndroidUSB.read(); return h ? bytesFromHex(h) : []; }
  close(){ try{ AndroidUSB.close(); }catch(e){} }
}

/* ---------- OP-COM protocol over a byte link ---------- */
class OpCom{
  constructor(link){ this.link=link; this.rx=[]; this.can=[]; this.running=false; }
  startReader(){ this.running=true; (async()=>{ while(this.running){
    try{ const b=this.link.read(); if(b.length) this.rx.push(...b); }catch(e){ log("read: "+e.message); }
    await sleep(6);
  }})(); }
  sendRaw(payload){ const n=payload.length,body=[n&255,(n>>8)&255,...payload]; let cs=0; for(const x of body)cs=(cs+x)&255; body.push(cs); this.link.writeFrame(body); }
  nextPacket(deadline){ return new Promise(async res=>{ while(true){
    while(this.rx.length>=3){ const n=this.rx[0]|(this.rx[1]<<8);
      if(n<1||n>64){ this.rx.shift(); continue; } if(this.rx.length<n+3) break;
      const pkt=this.rx.slice(0,n+3); let cs=0; for(let i=0;i<n+2;i++)cs=(cs+pkt[i])&255; this.rx.splice(0,n+3);
      if(cs===pkt[n+2]) return res(pkt.slice(2,n+2)); }
    if(performance.now()>=deadline) return res(null); await sleep(3);
  }}); }
  async cmd(payload,timeout=700){ if(!ADAPTER_CMDS.has(payload[0])) throw new Error("blocked cmd");
    this.sendRaw(payload); const want=(payload[0]+0x40)&255, dl=performance.now()+timeout;
    while(true){ const p=await this.nextPacket(dl); if(p===null) return null; if(p[0]===want) return p;
      if(p[0]===0x7F) throw new Error("rejected "+hex(payload)); this.keepCan(p); } }
  keepCan(p){ if(p[0]===0x91&&p.length>=6&&u(p,1,4)===REP_ID){ const dlc=Math.min(p[5],8); this.can.push(p.slice(6,6+dlc)); } }
  async nextCan(dl){ while(this.can.length===0){ const p=await this.nextPacket(dl); if(p===null) return null; this.keepCan(p); } return this.can.shift(); }
  async must(h){ const b=bytesFromHex(h); for(let i=0;i<4;i++){ if(await this.cmd(b,1000)!==null) return; await sleep(70); } throw new Error("no answer to "+h); }
  async soft(h){ try{ await this.cmd(bytesFromHex(h),1000); }catch(e){} }  // tolerate a lost ack
  async identify(){ for(let i=0;i<3;i++){ try{
      const id=await this.cmd([0xAB],1000), fw=await this.cmd([0xAA],1000);
      if(id&&fw&&fw.length>=3) return {name:String.fromCharCode(...id.slice(1)).replace(/[^\x20-\x7e]/g,"").trim(), ver:fw[1].toString(16)+"."+fw[2].toString(16).padStart(2,"0")};
    }catch(e){ log("identify retry: "+e.message); } } return null; }
  async openBus(){ this.can=[]; this.rx.length=0; await sleep(300);   // settle after identify
    // interface config + HS-CAN select must succeed
    for(const c of ["ac01","74","730100fb","730230ec","7303","8e02","8402","2022","2023","8e01","8102"]) await this.must(c);
    // config mode, filters, enable receive: tolerate a lost ack — the bus can still come up
    await this.soft("8202");
    for(let s=1;s<=8;s++){ const id=s<=2?0x7FF:REP_ID; await this.soft(hex([0x83,s,id&255,(id>>8)&255,(id>>16)&255,(id>>24)&255])); }
    await this.soft("8201"); }
  async frame(data){ const d=data.slice(0,8); while(d.length<8)d.push(0); await this.cmd([0x90,REQ_ID&255,(REQ_ID>>8)&255,0,0,8,...d],700); }
  async request(req,allowWrite=false){ const svc=req[0];
    if(WRITE_SERVICES.has(svc)){ if(!allowWrite) throw new Error("write blocked"); } else if(!READ_SERVICES.has(svc)) throw new Error("service blocked");
    this.can=[]; await this.frame([req.length,...req]); let dl=performance.now()+1200;
    while(true){ const f=await this.nextCan(dl); if(f===null) return {data:null,note:"no answer"}; if(f.length===0) continue;
      const kind=f[0]>>4; let msg;
      if(kind===0) msg=f.slice(1,1+(f[0]&15));
      else if(kind===1){ const total=((f[0]&15)<<8)|f[1]; msg=f.slice(2); await this.frame([0x30,0,0x0a]); let seq=1;
        while(msg.length<total){ const c=await this.nextCan(performance.now()+1200); if(c===null||c[0]!==(0x20|seq)) return {data:null,note:"incomplete"}; msg=msg.concat(c.slice(1)); seq=(seq+1)&15; }
        msg=msg.slice(0,total); }
      else continue;
      if(msg.length>=3&&msg[0]===0x7F&&msg[1]===svc){ if(msg[2]===0x78){ dl=performance.now()+5000; continue; } return {data:null,note:"rejected "+msg[2].toString(16)}; }
      if(msg[0]===((svc+0x40)&255)){ const echo=(svc===0x01||svc===0x22); let ok=true; if(echo)for(let i=1;i<req.length;i++)ok=ok&&msg[i]===req[i]; if(ok) return {data:msg.slice(echo?req.length:1),note:""}; } } }
  async readParam(key){ const p=P[key]; const{data,note}=await this.request(bytesFromHex(p[2])); if(!data||!data.length) return {value:null,note}; try{ return {value:p[3](data),note:""}; }catch(e){ return {value:null,note:"bad data"}; } }
  async readDtcs(){ const{data,note}=await this.request([0x03]); if(data===null) return {codes:[],note}; const body=(data.length%2===1)?data.slice(1):data; const codes=[];
    for(let i=0;i<body.length-1;i+=2){ const raw=(body[i]<<8)|body[i+1]; if(raw)codes.push(decodeDtc(raw)); } return {codes,note:""}; }
  async clearDtcs(){ const{data}=await this.request([0x04],true); return data!==null; }
  close(){ this.running=false; try{ this.link.close(); }catch(e){} }
}

/* ---------- demo ---------- */
class Demo{ constructor(){this.t0=Date.now();}
  async identify(){return{name:"OPSIM-DEMO",ver:"1.66"};} async openBus(){}
  async readParam(key){const t=(Date.now()-this.t0)/1000,s=Math.sin;
    const V={rpm:850+450*(1+s(t/3)),speed:0,load:25+15*(1+s(t/5)),coolant:60+30*(1+s(t/9))/2,intake:28+4*s(t/6),
      map:100+40*(1+s(t/4))/2,throttle:18+20*(1+s(t/5))/2,volt:14.2+0.3*s(t/7),dpf:24+10*(1+s(t/11)),regen:0,regenkm:378,dpfkm:530,dpfp:5+3*(1+s(t/8))/2,egt1:180+300*(1+s(t/4))/2};
    const v=V[key];return{value:v==null?null:v,note:v==null?"n/a":""};}
  async readDtcs(){return{codes:["P0113"],note:""};} async clearDtcs(){return true;} close(){} }

/* ---------- state + flow ---------- */
let DEV=null, demo=false, polling=false, recording=false, recStart=0, recKeys=[], hist=[], supported={}, latest={}, lastReport="", link=null;

$$("#nav a").forEach(a=>a.onclick=()=>{
  $$("#nav a").forEach(x=>x.classList.remove("active"));a.classList.add("active");
  $$(".page").forEach(p=>p.classList.remove("active"));
  const pg=document.getElementById("page-"+a.dataset.page); if(pg)pg.classList.add("active");
});
function goto(page){const a=document.querySelector('#nav a[data-page="'+page+'"]');if(a)a.click();}

$("btnTest").onclick=connectReal;
$("btnDemo").onclick=connectDemo;

async function connectReal(){
  demo=false; resetSteps(); verdict("run","Opening USB…"); setLed("busy","…"); $("demoBanner").classList.add("hidden");
  step("usb","run","checking");
  if(!hasBridge()){ step("usb","fail","not the app"); verdict("err","Open the installed Opel Diag app, not a browser."); setLed("err","no USB"); return; }
  step("usb","ok","ready");
  step("open","run","opening interface");
  link=new NativeLink();
  let r=await link.open();
  if(!r.ok && r.error==="no_permission"){
    log("requesting USB permission"); link.requestPermission();
    for(let i=0;i<30 && !r.ok;i++){ await sleep(500); r=await link.open(); if(r.ok||r.error!=="no_permission") break; }
  }
  if(!r.ok){ step("open","fail",r.error||"no device");
    verdict("err", r.error==="no_permission" ? "Permission denied. Unplug/replug and tap Allow." : (r.error||"No interface found. Check the OTG cable."));
    setLed("err","no device"); log("open: "+JSON.stringify(r)); return; }
  step("open","ok", r.name||"FTDI");
  DEV=new OpCom(link); DEV.startReader();
  step("resp","run","asking…");
  let info; try{ info=await DEV.identify(); }catch(e){ log("identify: "+e.message); }
  if(!info){ step("resp","fail","no reply"); verdict("err","Opened but not answering. Unplug USB, wait 5s, replug, test again."); setLed("err","no reply"); return; }
  step("resp","ok","ID "+(info.name||"?")+" · fw "+info.ver); setLed("on",(info.name||"OP-COM")+" · fw "+info.ver);
  log("interface "+(info.name||"?")+" firmware "+info.ver);
  step("bus","run","opening bus…");
  try{ await DEV.openBus(); const{value}=await DEV.readParam("rpm");
    if(value!=null){ step("bus","ok","engine — "+Math.round(value)+" rpm"); verdict("ok","All good — opening the dashboard."); }
    else { step("bus","fail","no answer — ignition ON?"); verdict("ok","Interface works. Turn the ignition ON for live data."); }
  }catch(e){ step("bus","fail",e.message); log("bus: "+e.message); }
  await afterConnect();
}
async function connectDemo(){ demo=true; DEV=new Demo(); resetSteps(); ["usb","open","resp","bus"].forEach(s=>step(s,"ok","demo"));
  verdict("ok","Demo mode — exploring with a fake car."); setLed("on","Demo · fw 1.66"); $("demoBanner").classList.remove("hidden"); await afterConnect(); }
async function afterConnect(){ await discover(); buildTiles(); buildChips(); startPoll(); goto("dash"); toast(demo?"Demo ready":"Connected"); }
function resetSteps(){["usb","open","resp","bus"].forEach(s=>step(s,"",""));}

async function discover(){ supported={}; for(const p of PARAMS){ try{ const{value}=await DEV.readParam(p[0]); supported[p[0]]=value!=null; }catch(e){ supported[p[0]]=false; } } }

async function startPoll(){ if(polling)return; polling=true; pollLoop(); }
async function pollLoop(){ while(polling&&DEV){
  const keys=PARAMS.filter(p=>supported[p[0]]!==false).map(p=>p[0]);
  for(const k of keys){ if(!polling)break;
    try{ const{value}=await DEV.readParam(k); if(value!=null){ latest[k]={value:Math.round(value*10)/10,unit:P[k][4]}; updateTile(k); updateGauge(k,value); updateDataVal(k,value); if(k==="dpf")updateRing(value,latest.regen?latest.regen.value:null);} }catch(e){} }
  tripTick();
  if(recording){ const row={t:(Date.now()-recStart)/1000}; for(const k of recKeys)if(latest[k])row[k]=latest[k].value; hist.push(row); if(hist.length>5000)hist.shift(); drawChart();
    const s=Math.floor(row.t); $("recTime").textContent=`${String(Math.floor(s/60)).padStart(2,"0")}:${String(s%60).padStart(2,"0")}`; }
  await sleep(demo?120:30);
} }

function updateRing(val,regen){ const C=2*Math.PI*86,pct=val==null?0:Math.max(0,Math.min(100,val));
  $("ringFill").style.opacity=val==null?0:1; $("ringFill").style.strokeDashoffset=C*(1-pct/100);
  $("dpfVal").textContent=val==null?"--":Math.round(val);
  let s="—"; if(val!=null)s=val>=90?"Regeneration due soon":val>=45?"Normal — filling":"Clean"; if(regen)s="⚠ Regenerating — keep driving"; $("dpfState").textContent=s; }
function buildTiles(){ const order=dashKeys(),host=$("tiles"); host.innerHTML="";
  for(const k of order){ const p=P[k]; if(!p)continue; const d=document.createElement("div"); d.className="tile"+(supported[k]?"":" off"); d.id="tile-"+k;
    d.innerHTML=`<div class="k">${p[1]}</div><div class="v"><span>--</span> <small>${p[4]||""}</small></div>`; host.appendChild(d); } }
function updateTile(k){ const el=$("tile-"+k); if(!el)return; const g=latest[k],v=el.querySelector(".v span"); if(g){ el.classList.remove("off"); v.textContent=g.value; } else { el.classList.add("off"); v.textContent="--"; } }

function buildChips(){ const host=$("recChips"); host.innerHTML=""; const def=new Set(["rpm","coolant","dpf","dpfp","load","volt"]);
  PARAMS.forEach(p=>{ if(supported[p[0]]===false)return; const c=document.createElement("span"); c.className="chip"+(def.has(p[0])?" on":""); c.textContent=p[1]; c.dataset.key=p[0];
    c.onclick=()=>{ if(recording)return; c.classList.toggle("on"); }; host.appendChild(c); }); }
$("btnRec").onclick=()=>{ if(!DEV){toast("Connect first");return;}
  if(!recording){ recKeys=$$("#recChips .chip.on").map(c=>c.dataset.key); if(!recKeys.length){toast("Pick a channel");return;}
    recording=true; recStart=Date.now(); hist=[]; $("btnRec").textContent=t("recStop"); $("btnRec").classList.remove("primary"); $("btnRec").classList.add("warn"); toast(t("recording")); }
  else { recording=false; $("btnRec").textContent=t("recStart"); $("btnRec").classList.add("primary"); $("btnRec").classList.remove("warn");
    const{findings,report}=analyze(); renderFindings(findings,report); $("analysis").classList.remove("hidden"); $("analysis").scrollIntoView({behavior:"smooth"}); toast(t("savedAnalysed")); } };
const cv=$("chart"),ctx=cv.getContext("2d");
function drawChart(){ const dpr=devicePixelRatio||1,W=cv.clientWidth,H=cv.clientHeight; if(cv.width!==W*dpr){cv.width=W*dpr;cv.height=H*dpr;} ctx.setTransform(dpr,0,0,dpr,0,0); ctx.clearRect(0,0,W,H);
  const pad={l:40,r:10,t:12,b:20},data=hist; if(data.length<2)return; const t0=data[0].t,span=Math.max(1,data[data.length-1].t-t0);
  ctx.strokeStyle="#1d2731"; ctx.lineWidth=1; for(let i=0;i<=4;i++){ const y=pad.t+(H-pad.t-pad.b)*i/4; ctx.beginPath(); ctx.moveTo(pad.l,y); ctx.lineTo(W-pad.r,y); ctx.stroke(); }
  const COLORS=["#35d6e8","#ffb627","#3fd77a","#9b8cff","#ff5a5a","#5fb0ff","#ff9f68"];
  recKeys.forEach((k,ci)=>{ const pts=data.filter(r=>k in r).map(r=>({t:r.t,v:r[k]})); if(pts.length<2)return;
    let lo=Math.min(...pts.map(p=>p.v)),hi=Math.max(...pts.map(p=>p.v)); if(hi-lo<1e-6){lo-=1;hi+=1;}
    ctx.strokeStyle=COLORS[ci%COLORS.length]; ctx.lineWidth=2; ctx.beginPath();
    pts.forEach((p,i)=>{ const x=pad.l+(W-pad.l-pad.r)*(p.t-t0)/span,y=pad.t+(H-pad.t-pad.b)*(1-(p.v-lo)/(hi-lo)); i?ctx.lineTo(x,y):ctx.moveTo(x,y); });
    ctx.stroke(); ctx.fillStyle=COLORS[ci%COLORS.length]; ctx.font="10px sans-serif"; ctx.fillText((P[k]?P[k][1]:k).slice(0,10),pad.l+ci*86,H-6); }); }
addEventListener("resize",()=>{ if(recording)drawChart(); });

function analyze(){ const findings=[],ser=k=>hist.filter(r=>k in r).map(r=>r[k]);
  for(const k of recKeys){ const s=ser(k); if(!s.length)continue; const lo=Math.min(...s),hi=Math.max(...s),rng=RANGES[k];
    if(rng&&rng[2]&&(hi>rng[1]||lo<rng[0])){ const sev=(hi>rng[1]*1.1||lo<rng[0]*0.9)?"problem":"warn";
      findings.push({severity:sev,param:P[k][1],detail:`${rng[2]} (seen ${Math.round(lo*10)/10}–${Math.round(hi*10)/10} ${P[k][4]})`}); } }
  const dpf=ser("dpf"); if(dpf.length){ const peak=Math.max(...dpf);
    if(peak>=90)findings.push({severity:"warn",param:"DPF",detail:`Soot reached ${Math.round(peak)}% — plan a motorway run so it can regenerate.`});
    else if(peak<80&&dpf.length>5&&dpf[dpf.length-1]<dpf[0])findings.push({severity:"ok",param:"DPF",detail:"Soot fell during the recording — a regeneration looks to be working."}); }
  if(!findings.length)findings.push({severity:"ok",param:"Overall",detail:"Nothing out of range in this recording."});
  const L=["Opel Diag recording report","="+"=".repeat(39),`When: ${new Date().toLocaleString()}`,`Interface: ${$("ledtxt").textContent}`,`Samples: ${hist.length}`,"","Findings:"];
  findings.forEach(f=>L.push(`  [${f.severity.toUpperCase()}] ${f.param}: ${f.detail}`));
  L.push("","Channel summary (min / avg / max):");
  for(const k of recKeys){ const s=ser(k); if(s.length)L.push(`  ${P[k][1]}: ${Math.min(...s).toFixed(1)} / ${(s.reduce((a,b)=>a+b,0)/s.length).toFixed(1)} / ${Math.max(...s).toFixed(1)} ${P[k][4]}`); }
  L.push("","Paste this into a chat with Claude for a deeper look.");
  return {findings,report:L.join("\n")}; }
function renderFindings(findings,report){ lastReport=report; const host=$("findings");
  host.innerHTML=findings.map(f=>`<div class="finding ${f.severity}"><span class="b">${f.severity}</span><div class="txt"><b>${f.param}</b>${f.detail}</div></div>`).join("");
  $("btnReport").disabled=!report; $("btnCsv").disabled=!hist.length; }
$("btnReport").onclick=async()=>{ try{ await navigator.clipboard.writeText(lastReport); toast("Report copied — paste to Claude"); }catch(e){ try{AndroidUSB.copy&&AndroidUSB.copy(lastReport);toast("Report copied");}catch(_){toast("Copy failed");} } };
$("btnCsv").onclick=()=>{ if(!hist.length)return; const cols=recKeys;
  const rows=[["t_sec",...cols.map(k=>P[k][1])].join(",")].concat(hist.map(r=>[r.t,...cols.map(k=>r[k]??"")].join(",")));
  try{ if(window.AndroidUSB&&AndroidUSB.saveCsv){ const name=AndroidUSB.saveCsv(rows.join("\n")); toast("Saved: "+name); return; } }catch(e){}
  const blob=new Blob([rows.join("\n")],{type:"text/csv"}); const a=document.createElement("a"); a.href=URL.createObjectURL(blob); a.download="recording.csv"; a.click(); toast("CSV saved"); };

$("btnScan").onclick=async()=>{ if(!DEV){toast("Connect first");return;} $("dtcList").innerHTML='<div class="empty">Scanning…</div>';
  try{ const{codes}=await DEV.readDtcs(); if(!codes.length){ $("dtcList").innerHTML='<div class="empty">✓ No stored fault codes.</div>'; return; }
    $("dtcList").innerHTML=codes.map(c=>`<div class="dtc"><span class="code">${c}</span><span class="desc">${DTC_DESC[c]||"(unknown — ask Claude)"}</span></div>`).join(""); }
  catch(e){ $("dtcList").innerHTML='<div class="empty">Error: '+e.message+'</div>'; } };
$("btnClear").onclick=async()=>{ if(!DEV){toast("Connect first");return;} if(!$("setClear").checked){toast("Enable clearing in More first");return;}
  if(!confirm("Clear all stored fault codes?\n\nThis erases the car's record of past faults. A real fault usually comes back. Continue?"))return;
  try{ const ok=await DEV.clearDtcs(); toast(ok?"Codes cleared":"Could not clear"); if(ok)$("dtcList").innerHTML='<div class="empty">Cleared. Scan again to confirm.</div>'; }catch(e){ toast("Error: "+e.message); } };

$("btnCopyLog").onclick=async()=>{ try{ await navigator.clipboard.writeText($("log").textContent); toast("Log copied"); }catch(e){ toast("Copy failed"); } };
$("setWake")&&($("setWake").onchange=()=>{ try{ AndroidUSB.keepAwake&&AndroidUSB.keepAwake($("setWake").checked); }catch(e){} });

/* ---------- theme ---------- */
function applyTheme(t){
  if(t==="dark") document.documentElement.removeAttribute("data-theme");
  else document.documentElement.setAttribute("data-theme",t);
  try{ localStorage.setItem("theme",t); }catch(e){}
  $$("#themeSel .btn").forEach(b=>b.classList.toggle("on", b.dataset.theme===t));
}
(function initTheme(){
  let t="dark"; try{ t=localStorage.getItem("theme")||"dark"; }catch(e){}
  applyTheme(t);
  $$("#themeSel .btn").forEach(b=>b.onclick=()=>applyTheme(b.dataset.theme));
})();

/* ---------- auto-update ---------- */
let UPD=null;
window.onUpdateResult=(r)=>{
  if(!r||!r.available) return; UPD=r;
  if(hasBridge() && AndroidUSB.getAutoUpdate()){ toast("Updating to v"+r.latest+"…"); setTimeout(doUpdate,400); }
  else showUpdateBar(r);
};
function showUpdateBar(r){ $("updateMsg").textContent="Opel Diag v"+r.latest+" available"; $("updateBar").classList.remove("hidden"); }
function doUpdate(){ if(!UPD)return; toast("Downloading update…"); try{ const s=AndroidUSB.downloadAndInstall(UPD.url); if(s&&s.indexOf("error")===0) toast(s); else $("updateBar").classList.add("hidden"); }catch(e){ toast("Update failed: "+e.message); } }
$("updBtn")&&($("updBtn").onclick=doUpdate);
$("updDismiss")&&($("updDismiss").onclick=()=>$("updateBar").classList.add("hidden"));
if(hasBridge()){
  try{ $("setAuto").checked=AndroidUSB.getAutoUpdate(); }catch(e){}
  $("setAuto")&&($("setAuto").onchange=()=>{ try{ AndroidUSB.setAutoUpdate($("setAuto").checked); }catch(e){} });
  setTimeout(()=>{ try{ AndroidUSB.checkUpdateAsync(); }catch(e){} }, 1500);
}

/* ---------- v1.3: language, gauges, custom dashboard, trip ---------- */
const I18N={
 en:{navConnect:"Connect",navDash:"Dash",navTrip:"Trip",navRecord:"Record",navFaults:"Faults",navMore:"More",
  connectTitle:"Connect",stUsb:"Browser can use USB",stOpen:"Interface connected",stResp:"Interface responds",stBus:"Engine computer answers",btnTest:"Test & connect",btnDemo:"Try demo (no interface)",
  demoBanner:"Demo mode — fake car, for exploring.",viewTiles:"Tiles",viewGauges:"Gauges",dpfSoot:"DPF soot load",
  tripTitle:"Trip computer",tripStart:"Start trip",tripStop:"Stop trip",tripReset:"Reset",tDist:"Distance",tTime:"Duration",tAvg:"Avg speed",tMax:"Max speed",tFuel:"Fuel used",tCons:"Avg consumption",tripHint:"Distance and fuel are worked out live from the car's speed and fuel-rate while a trip is running.",
  recTitle:"Recording",channels:"Channels:",analysisTitle:"Analysis",copyClaude:"Copy for Claude",saveCsv:"Save CSV",
  faultsTitle:"Fault codes",scan:"Scan",clear:"Clear",noScan:"No scan yet.",
  moreTitle:"Settings",sClear:"Allow clearing fault codes",sClearSub:"The only thing that writes to the car. Always asks first.",sWake:"Keep screen awake",sWakeSub:"Stops the screen sleeping while connected.",sAuto:"Update automatically",sAutoSub:"Install new versions from GitHub when the app opens.",sLang:"Language",sLangSub:"App language.",sColour:"App colour",sColourSub:"Pick the look. Saved on this device.",themeBlueBlack:"Blue-black",themeBlack:"Full black",themeWhite:"White",sDash:"Custom dashboard",sDashSub:"Choose which tiles show on the dashboard.",moreHint:"Read-only except the guarded Clear button — it never writes firmware or codes modules, so it cannot brick the interface.",
  recStart:"● Start",recStop:"■ Stop",recording:"Recording…",savedAnalysed:"Saved & analysed",tripRunning:"Trip started",tripPaused:"Trip paused"},
 hu:{navConnect:"Kapcsolat",navDash:"Műszerfal",navTrip:"Út",navRecord:"Rögzítés",navFaults:"Hibák",navMore:"Egyéb",
  connectTitle:"Csatlakozás",stUsb:"A böngésző használhatja az USB-t",stOpen:"Interfész csatlakoztatva",stResp:"Interfész válaszol",stBus:"A motorvezérlő válaszol",btnTest:"Teszt és csatlakozás",btnDemo:"Demó kipróbálása (interfész nélkül)",
  demoBanner:"Demó mód — szimulált autó a próbához.",viewTiles:"Csempék",viewGauges:"Órák",dpfSoot:"DPF koromszint",
  tripTitle:"Út-számítógép",tripStart:"Út indítása",tripStop:"Út leállítása",tripReset:"Nullázás",tDist:"Táv",tTime:"Idő",tAvg:"Átlagsebesség",tMax:"Max sebesség",tFuel:"Felhasznált üzemanyag",tCons:"Átlagfogyasztás",tripHint:"A táv és az üzemanyag élőben számolódik az autó sebességéből és fogyasztásából, amíg az út fut.",
  recTitle:"Rögzítés",channels:"Csatornák:",analysisTitle:"Elemzés",copyClaude:"Másolás Claude-nak",saveCsv:"CSV mentése",
  faultsTitle:"Hibakódok",scan:"Keresés",clear:"Törlés",noScan:"Még nincs keresés.",
  moreTitle:"Beállítások",sClear:"Hibakódok törlésének engedélyezése",sClearSub:"Az egyetlen dolog, ami ír az autóba. Mindig rákérdez.",sWake:"Képernyő ébren tartása",sWakeSub:"Megakadályozza a képernyő elalvását csatlakozáskor.",sAuto:"Automatikus frissítés",sAutoSub:"Új verziók telepítése a GitHubról indításkor.",sLang:"Nyelv",sLangSub:"Alkalmazás nyelve.",sColour:"Alkalmazás színe",sColourSub:"Válassz kinézetet. Elmentve ezen az eszközön.",themeBlueBlack:"Kékes-fekete",themeBlack:"Teljes fekete",themeWhite:"Fehér",sDash:"Egyéni műszerfal",sDashSub:"Válaszd ki, mely csempék jelenjenek meg.",moreHint:"Csak olvasás, kivéve a védett Törlés gombot — soha nem ír firmware-t és nem kódol modulokat, így nem teheti tönkre az interfészt.",
  recStart:"● Indítás",recStop:"■ Leállítás",recording:"Rögzítés…",savedAnalysed:"Mentve és elemezve",tripRunning:"Út elindítva",tripPaused:"Út szüneteltetve"}
};
Object.assign(I18N.en,{viewData:"Data",sortGroup:"Group",sortAz:"A–Z",suppOnly:"Supported",searchPh:"Search readings…"});
Object.assign(I18N.hu,{viewData:"Adatok",sortGroup:"Csoport",sortAz:"A–Z",suppOnly:"Elérhető",searchPh:"Keresés…"});
let LANG="en";
let trip={on:false,dist:0,fuel:0,maxSpeed:0,dur:0,last:0};
function t(k){ return (I18N[LANG]&&I18N[LANG][k]) || I18N.en[k] || k; }
function refreshDynamic(){
  if($("btnRec")) $("btnRec").textContent = recording? t("recStop"): t("recStart");
  if($("btnTrip")) $("btnTrip").textContent = trip.on? t("tripStop"): t("tripStart");
}
function applyI18n(){ document.querySelectorAll("[data-i18n]").forEach(e=>{ const v=t(e.getAttribute("data-i18n")); if(v) e.textContent=v; });
  document.querySelectorAll("[data-i18n-ph]").forEach(e=>{ const v=t(e.getAttribute("data-i18n-ph")); if(v) e.setAttribute("placeholder",v); }); refreshDynamic(); }
function setLang(l){ LANG=l; try{localStorage.setItem("lang",l);}catch(e){} $$("#langSel .btn").forEach(b=>b.classList.toggle("on",b.dataset.lang===l)); applyI18n(); }
(function initLang(){ let l="en"; try{ l=localStorage.getItem("lang") || ((navigator.language||"").slice(0,2)==="hu"?"hu":"en"); }catch(e){}
  $$("#langSel .btn").forEach(b=>b.onclick=()=>setLang(b.dataset.lang)); setLang(l); })();

/* dash view: tiles / gauges */
$$("#viewSel .btn").forEach(b=>b.onclick=()=>{ const v=b.dataset.view;
  $$("#viewSel .btn").forEach(x=>x.classList.toggle("on",x===b));
  $("viewTiles").classList.toggle("hidden",v!=="tiles"); $("viewGauges").classList.toggle("hidden",v!=="gauges"); $("viewData").classList.toggle("hidden",v!=="data");
  if(v==="gauges") buildGauges(); if(v==="data") buildData(); });

const GSPEC={rpm:[0,5000],speed:[0,200],coolant:[40,120],map:[0,300],dpf:[0,100],volt:[10,16],throttle:[0,100],load:[0,100],dpfp:[0,50],egt1:[0,800]};
const GCIRC=2*Math.PI*34;
function buildGauges(){ const host=$("gauges"); if(!host) return;
  const keys=Object.keys(GSPEC).filter(k=>supported[k]!==false && P[k]);
  host.innerHTML=keys.map(k=>`<div class="gauge"><svg width="90" height="90" viewBox="0 0 90 90">
     <circle cx="45" cy="45" r="34" fill="none" stroke="var(--panel)" stroke-width="8"/>
     <circle id="gf-${k}" class="gfill" cx="45" cy="45" r="34" fill="none" stroke-width="8" stroke-dasharray="${GCIRC.toFixed(1)}" stroke-dashoffset="${GCIRC.toFixed(1)}"/>
     </svg><div class="gv"><span id="gv-${k}">--</span> <small>${P[k][4]||""}</small></div><div class="gl">${P[k][1]}</div></div>`).join("");
  keys.forEach(k=>{ if(latest[k]) updateGauge(k,latest[k].value); }); }
function updateGauge(k,val){ const f=document.getElementById("gf-"+k), v=document.getElementById("gv-"+k); if(!f||!v) return;
  const s=GSPEC[k]; if(!s) return; const fr=Math.max(0,Math.min(1,(val-s[0])/(s[1]-s[0])));
  f.style.strokeDashoffset=GCIRC*(1-fr); v.textContent=(Math.abs(val)>=100?Math.round(val):Math.round(val*10)/10); }

/* custom dashboard */
const DEFAULT_TILES=["rpm","speed","load","coolant","intake","map","throttle","volt","regenkm","dpfp","egt1","railp"];
function dashKeys(){ let a; try{ a=JSON.parse(localStorage.getItem("dashKeys")||"null"); }catch(e){}
  if(!Array.isArray(a)||!a.length) a=DEFAULT_TILES.slice();
  return a.filter(k=>P[k] && supported[k]!==false); }
function saveDashKeys(a){ try{ localStorage.setItem("dashKeys",JSON.stringify(a)); }catch(e){} }
function buildDashSel(){ const host=$("dashSel"); if(!host) return;
  let cur; try{ cur=JSON.parse(localStorage.getItem("dashKeys")||"null"); }catch(e){} if(!Array.isArray(cur)) cur=DEFAULT_TILES.slice();
  const cand=PARAMS.map(p=>p[0]).filter(k=>k!=="dpf_alt");
  host.innerHTML=cand.map(k=>`<span class="chip${cur.includes(k)?' on':''}" data-key="${k}">${P[k][1]}</span>`).join("");
  host.querySelectorAll(".chip").forEach(c=>c.onclick=()=>{ c.classList.toggle("on");
    const sel=[...host.querySelectorAll(".chip.on")].map(x=>x.dataset.key); saveDashKeys(sel); buildTiles(); }); }

/* trip computer */
function tripTick(){ if(!trip.on) return; const now=Date.now(); let dt=(now-trip.last)/1000; trip.last=now; if(dt<0||dt>5) dt=0;
  const sp=latest.speed?latest.speed.value:0, fr=latest.fuelrate?latest.fuelrate.value:0;
  trip.dist+=sp*dt/3600; trip.fuel+=fr*dt/3600; trip.dur+=dt; if(sp>trip.maxSpeed) trip.maxSpeed=sp; updateTripUI(); }
function updateTripUI(){ if(!$("tDist")) return; const s=Math.floor(trip.dur);
  $("tDist").textContent=trip.dist.toFixed(1); $("tTime").textContent=`${String(Math.floor(s/60)).padStart(2,"0")}:${String(s%60).padStart(2,"0")}`;
  $("tAvg").textContent=trip.dur>2?Math.round(trip.dist/(trip.dur/3600)):0; $("tMax").textContent=Math.round(trip.maxSpeed);
  $("tFuel").textContent=trip.fuel.toFixed(2); $("tCons").textContent=trip.dist>0.1?(trip.fuel/trip.dist*100).toFixed(1):"0.0"; }
$("btnTrip")&&($("btnTrip").onclick=()=>{ trip.on=!trip.on; if(trip.on) trip.last=Date.now(); refreshDynamic(); toast(trip.on?t("tripRunning"):t("tripPaused")); });
$("btnTripReset")&&($("btnTripReset").onclick=()=>{ trip={on:false,dist:0,fuel:0,maxSpeed:0,dur:0,last:0}; updateTripUI(); refreshDynamic(); });

buildDashSel();
try{ $("verLabel").textContent = (hasBridge()&&AndroidUSB.currentVersion)? (AndroidUSB.currentVersion()||"1.5") : "1.5"; }catch(e){}

/* ---------- v1.4: live data list ---------- */
let dataSort="group", dataSupp=false, dataQuery="";
function buildData(){ const host=$("dataList"); if(!host) return;
  const q=dataQuery.trim().toLowerCase();
  const list=PARAMS.filter(p=>{ if(dataSupp && supported[p[0]]===false) return false;
    if(q && !(p[1].toLowerCase().includes(q)||p[2].toLowerCase().includes(q))) return false; return true; });
  const pinned=new Set(dashKeys());
  const row=p=>{ const k=p[0], sup=supported[k]!==false, lv=latest[k];
    return `<div class="drow${sup?'':' off'}"><div class="dl">${p[1]}</div>`+
      `<div><span class="dv" id="dv-${k}">${lv?fmt(lv.value):'--'}</span><span class="du">${p[4]||''}</span></div>`+
      `<button class="pin${pinned.has(k)?' on':''}" data-key="${k}">★</button></div>`; };
  let html="";
  if(dataSort==="az"){ html=list.slice().sort((a,b)=>a[1].localeCompare(b[1])).map(row).join(""); }
  else { for(const cat of CATEGORIES){ const inc=list.filter(p=>p[5]===cat); if(!inc.length) continue; html+=`<div class="dgroup">${cat}</div>`+inc.map(row).join(""); } }
  host.innerHTML=html||`<div class="dempty">—</div>`;
  host.querySelectorAll(".pin").forEach(b=>b.onclick=()=>togglePin(b.dataset.key,b));
}
function updateDataVal(k,val){ const el=document.getElementById("dv-"+k); if(el) el.textContent=fmt(val); }
function togglePin(k,btn){ let cur; try{cur=JSON.parse(localStorage.getItem("dashKeys")||"null");}catch(e){} if(!Array.isArray(cur)) cur=DEFAULT_TILES.slice();
  if(cur.includes(k)){ cur=cur.filter(x=>x!==k); btn.classList.remove("on"); } else { cur.push(k); btn.classList.add("on"); }
  saveDashKeys(cur); buildTiles(); buildDashSel(); }
$("dataSearch")&&($("dataSearch").oninput=e=>{ dataQuery=e.target.value; buildData(); });
$("dsGroup")&&($("dsGroup").onclick=()=>{ dataSort="group"; $("dsGroup").classList.add("on"); $("dsAz").classList.remove("on"); buildData(); });
$("dsAz")&&($("dsAz").onclick=()=>{ dataSort="az"; $("dsAz").classList.add("on"); $("dsGroup").classList.remove("on"); buildData(); });
$("dsSupp")&&($("dsSupp").onclick=()=>{ dataSupp=!dataSupp; $("dsSupp").classList.toggle("on",dataSupp); buildData(); });

if(!hasBridge()) log("Note: USB only works in the installed app. Use Demo in a browser.");
else log("Ready. Plug in the interface and tap Test & connect.");
