"use strict";
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const api = (path, body) => fetch(path, {method:"POST", headers:{"Content-Type":"application/json"},
  body: JSON.stringify(body||{})}).then(r=>r.json());
function toast(msg){ const t=$("#toast"); t.textContent=msg; t.classList.add("show"); clearTimeout(t._h); t._h=setTimeout(()=>t.classList.remove("show"),2600); }

let STATE = { connected:false, params:[], supported:{}, recording:false, recKeys:[], recStart:0, hist:[] };
const COLORS = ["#35d6e8","#ffb627","#3fd77a","#9b8cff","#ff5a5a","#5fb0ff","#ff9f68","#6ee7b7"];

/* ---------- navigation ---------- */
$$("#nav a").forEach(a=>a.onclick=()=>{
  $$("#nav a").forEach(x=>x.classList.remove("active")); a.classList.add("active");
  $$(".page").forEach(p=>p.classList.remove("active")); $("#page-"+a.dataset.page).classList.add("active");
});

/* ---------- connect ---------- */
$("#btnConnect").onclick = async ()=>{
  setLed("busy","Connecting…"); $("#btnConnect").disabled=true;
  const r = await api("/api/connect", {sim:$("#setSim").checked, allow_clear:$("#setClear").checked});
  if(!r.ok){ setLed("","Not connected"); $("#btnConnect").disabled=false; toast(r.error||"Connect failed"); return; }
  STATE.connected=true; STATE.params=r.params; STATE.supported=r.supported;
  setLed("on", `${r.name} · fw ${r.fw}`);
  $("#btnDisconnect").disabled=false; $("#btnRec").disabled=false; $("#btnScan").disabled=false;
  $("#btnClear").disabled=!$("#setClear").checked;
  $("#hint0").style.display="none"; $("#simBanner").style.display = r.sim ? "flex":"none";
  buildTiles(); buildChips();
  await api("/api/poll/start");
  openStream();
  toast("Connected");
};
$("#btnDisconnect").onclick = async ()=>{
  await api("/api/disconnect"); STATE.connected=false; closeStream();
  setLed("","Not connected"); $("#btnConnect").disabled=false;
  ["#btnDisconnect","#btnRec","#btnScan","#btnClear"].forEach(s=>$(s).disabled=true);
};
function setLed(cls,txt){ const l=$("#led"); l.className="led"+(cls?" "+cls:""); $("#ledtxt").textContent=txt; }

/* ---------- live stream ---------- */
let ES=null;
function openStream(){ closeStream(); ES=new EventSource("/api/stream"); ES.onmessage=e=>onTick(JSON.parse(e.data)); }
function closeStream(){ if(ES){ ES.close(); ES=null; } }

function onTick(d){
  const v=d.values||{};
  // DPF ring
  const dpf = v.dpf ? v.dpf.value : null;
  updateRing(dpf, v.regen ? v.regen.value : null);
  // tiles
  for(const p of STATE.params){
    const el=document.getElementById("tile-"+p.key); if(!el) continue;
    const got=v[p.key];
    const vEl=el.querySelector(".v span");
    if(got){ el.classList.remove("off"); vEl.textContent=fmt(got.value); }
    else { el.classList.add("off"); vEl.textContent="--"; }
  }
  // recording history + chart + timer
  if(d.recording){
    const row={t:(Date.now()-STATE.recStart)/1000};
    for(const k of STATE.recKeys) if(v[k]) row[k]=v[k].value;
    STATE.hist.push(row); if(STATE.hist.length>4000) STATE.hist.shift();
    drawChart();
    const s=Math.floor(row.t); $("#recTime").textContent=`${String(Math.floor(s/60)).padStart(2,"0")}:${String(s%60).padStart(2,"0")}`;
  }
}
function fmt(x){ return (typeof x==="number") ? (Math.abs(x)>=100?Math.round(x):Math.round(x*10)/10) : x; }

/* ---------- dashboard ---------- */
function updateRing(val,regen){
  const C=2*Math.PI*100;
  const pct = (val==null)?0:Math.max(0,Math.min(100,val));
  $("#ringFill").style.opacity = (val==null)?0:1;
  $("#ringFill").style.strokeDashoffset = C*(1-pct/100);
  $("#dpfVal").textContent = (val==null)?"--":Math.round(val);
  let s="—";
  if(val!=null){ s = val>=90?"Regeneration due soon":val>=45?"Normal — filling":"Clean"; }
  if(regen) s = (regen>0)?"⚠ Regenerating — keep driving":s;
  $("#dpfState").textContent=s;
}
function buildTiles(){
  const order=["rpm","speed","load","coolant","intake","map","throttle","volt","regenkm","dpfp","maf","railp"];
  const host=$("#tiles"); host.innerHTML="";
  for(const key of order){
    const p=STATE.params.find(x=>x.key===key); if(!p) continue;
    const sup=STATE.supported[key];
    const d=document.createElement("div");
    d.className="tile"+(sup?"":" off"); d.id="tile-"+key;
    d.innerHTML=`<div class="k">${p.label}</div><div class="v"><span>--</span> <small>${p.unit||""}</small></div>`;
    host.appendChild(d);
  }
}

/* ---------- recording ---------- */
function buildChips(){
  const host=$("#recChips"); host.innerHTML="";
  const def=new Set(["rpm","coolant","dpf","dpfp","load","volt"]);
  STATE.params.forEach(p=>{
    if(!STATE.supported[p.key]) return;
    const c=document.createElement("span");
    c.className="chip"+(def.has(p.key)?" on":""); c.textContent=p.label; c.dataset.key=p.key;
    c.onclick=()=>{ if(STATE.recording) return; c.classList.toggle("on"); };
    host.appendChild(c);
  });
}
$("#btnRec").onclick = async ()=>{
  if(!STATE.recording){
    const keys=$$("#recChips .chip.on").map(c=>c.dataset.key);
    if(!keys.length){ toast("Pick at least one channel"); return; }
    const r=await api("/api/record/start",{keys});
    STATE.recording=true; STATE.recKeys=keys; STATE.recStart=Date.now(); STATE.hist=[];
    $("#btnRec").textContent="■ Stop recording"; $("#btnRec").classList.remove("primary"); $("#btnRec").classList.add("warn");
    $("#recPath").textContent=r.path||"";
    toast("Recording…");
  } else {
    const r=await api("/api/record/stop");
    STATE.recording=false;
    $("#btnRec").textContent="● Start recording"; $("#btnRec").classList.add("primary"); $("#btnRec").classList.remove("warn");
    renderFindings(r.findings||[], r.report||"");
    $$("#nav a").forEach(x=>x.classList.remove("active")); $('#nav a[data-page="analysis"]').classList.add("active");
    $$(".page").forEach(p=>p.classList.remove("active")); $("#page-analysis").classList.add("active");
    toast("Recording saved & analysed");
  }
};

/* custom offline line chart */
const cv=$("#chart"); const ctx=cv.getContext("2d");
function drawChart(){
  const dpr=window.devicePixelRatio||1, W=cv.clientWidth, H=cv.clientHeight;
  if(cv.width!==W*dpr){ cv.width=W*dpr; cv.height=H*dpr; }
  ctx.setTransform(dpr,0,0,dpr,0,0); ctx.clearRect(0,0,W,H);
  const pad={l:44,r:12,t:14,b:22}, keys=STATE.recKeys, data=STATE.hist;
  if(data.length<2) return;
  const t0=data[0].t, t1=data[data.length-1].t, span=Math.max(1,t1-t0);
  // grid
  ctx.strokeStyle="#1d2731"; ctx.lineWidth=1; ctx.font="11px ui-monospace,monospace"; ctx.fillStyle="#5f7286";
  for(let i=0;i<=4;i++){ const y=pad.t+(H-pad.t-pad.b)*i/4; ctx.beginPath(); ctx.moveTo(pad.l,y); ctx.lineTo(W-pad.r,y); ctx.stroke(); }
  // each series auto-scaled to its own range
  keys.forEach((k,ci)=>{
    const pts=data.filter(r=>k in r).map(r=>({t:r.t,v:r[k]})); if(pts.length<2) return;
    let lo=Math.min(...pts.map(p=>p.v)), hi=Math.max(...pts.map(p=>p.v)); if(hi-lo<1e-6){lo-=1;hi+=1;}
    ctx.strokeStyle=COLORS[ci%COLORS.length]; ctx.lineWidth=2; ctx.beginPath();
    pts.forEach((p,i)=>{
      const x=pad.l+(W-pad.l-pad.r)*(p.t-t0)/span;
      const y=pad.t+(H-pad.t-pad.b)*(1-(p.v-lo)/(hi-lo));
      i?ctx.lineTo(x,y):ctx.moveTo(x,y);
    });
    ctx.stroke();
    // legend
    ctx.fillStyle=COLORS[ci%COLORS.length];
    const lx=pad.l+ci*120, ly=H-6;
    ctx.fillRect(lx,ly-8,10,3);
    ctx.fillStyle="#8fa3b6"; const p=STATE.params.find(x=>x.key===k);
    ctx.fillText((p?p.label:k).slice(0,12), lx+14, ly);
  });
}
window.addEventListener("resize",()=>{ if(STATE.recording) drawChart(); });

/* ---------- faults ---------- */
$("#btnScan").onclick = async ()=>{
  $("#dtcNote").textContent="scanning…";
  const r=await api("/api/dtc/scan");
  $("#dtcNote").textContent=r.note||"";
  const host=$("#dtcList");
  if(!r.codes || !r.codes.length){ host.innerHTML='<div class="empty">✓ No stored fault codes.</div>'; return; }
  host.innerHTML=r.codes.map(c=>`<div class="dtc"><span class="code">${c.code}</span><span class="desc">${c.desc||"(unknown code — ask Claude)"}</span></div>`).join("");
};
$("#btnClear").onclick = async ()=>{
  if(!confirm("Clear all stored fault codes from the engine computer?\n\nThis erases the car's record of past faults. A real fault will usually come back. Continue?")) return;
  const r=await api("/api/dtc/clear");
  toast(r.ok ? "Fault codes cleared" : ("Could not clear: "+(r.error||r.note||"")));
  if(r.ok) $("#dtcList").innerHTML='<div class="empty">Codes cleared. Scan again to confirm.</div>';
};

/* ---------- analysis ---------- */
let LAST_REPORT="";
function renderFindings(findings, report){
  LAST_REPORT=report;
  const host=$("#findings");
  if(!findings.length){ host.innerHTML='<div class="empty">No findings.</div>'; }
  else host.innerHTML=findings.map(f=>`<div class="finding ${f.severity}">
     <span class="b">${f.severity}</span><div class="txt"><b>${f.param}</b>${f.detail}</div></div>`).join("");
  $("#btnReport").disabled = !report;
}
$("#btnReport").onclick = async ()=>{
  try{ await navigator.clipboard.writeText(LAST_REPORT); toast("Report copied — paste it to Claude"); }
  catch(e){ toast("Copy failed — open the report file in your OpelDiag folder"); }
};

/* settings: toggling clear enables/disables the button live */
$("#setClear").onchange = ()=>{ if(STATE.connected) $("#btnClear").disabled=!$("#setClear").checked; };

/* on load: reflect whether the app was launched in simulator mode */
fetch("/api/status").then(r=>r.json()).then(s=>{ $("#setSim").checked=!!s.sim; }).catch(()=>{});
