/* Windows bridge: provides window.AndroidUSB (same interface the shared app.js uses),
   backed by the local Python server. Lets the exact same UI/protocol run on Windows. */
(function(){
  "use strict";
  function syncPost(path, body){
    const x = new XMLHttpRequest(); x.open("POST", path, false);
    x.setRequestHeader("Content-Type", "application/json");
    try { x.send(JSON.stringify(body || {})); } catch(e){ return "{}"; }
    return x.responseText || "{}";
  }
  function syncGet(path){
    const x = new XMLHttpRequest(); x.open("GET", path, false);
    try { x.send(); } catch(e){ return ""; }
    return x.responseText || "";
  }
  function newer(a,b){
    const pa=(a||"").split("."), pb=(b||"").split(".");
    for(let i=0;i<Math.max(pa.length,pb.length);i++){ const x=parseInt(pa[i]||"0")||0, y=parseInt(pb[i]||"0")||0; if(x!==y) return x>y; }
    return false;
  }

  let opened=false, outQ=[], inBuf="";
  async function pump(){
    while(opened){
      while(outQ.length){ const f=outQ.shift();
        try{ await fetch("/usb/writeframe",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(f)}); }catch(e){} }
      try{ const r=await fetch("/usb/read"); const j=await r.json(); if(j.hex) inBuf+=j.hex; }catch(e){}
      await new Promise(r=>setTimeout(r,8));
    }
  }

  window.AndroidUSB = {
    open(){
      const res = syncPost("/usb/open", {});
      try{ const j=JSON.parse(res); if(j.ok){ opened=true; outQ=[]; inBuf=""; pump(); } return res; }
      catch(e){ return JSON.stringify({ok:false,error:"server not responding"}); }
    },
    requestPermission(){ /* not needed on Windows */ },
    writeFrame(hex, gap){ outQ.push({hex:hex, gap:gap}); },
    read(){ const h=inBuf; inBuf=""; return h; },
    close(){ opened=false; try{ syncPost("/usb/close", {}); }catch(e){} },
    currentVersion(){ try{ return JSON.parse(syncGet("/version")).version || "1.4"; }catch(e){ return "1.4"; } },
    getAutoUpdate(){ try{ return localStorage.getItem("autoUpdate")==="1"; }catch(e){ return false; } },
    setAutoUpdate(on){ try{ localStorage.setItem("autoUpdate", on?"1":"0"); }catch(e){} },
    keepAwake(){ /* n/a on desktop */ },
    copy(text){ try{ navigator.clipboard && navigator.clipboard.writeText(text); }catch(e){} },
    checkUpdateAsync(){
      (async()=>{
        try{
          const r = await fetch("https://api.github.com/repos/danielopower/opel-diag/releases/latest",{headers:{"Accept":"application/vnd.github+json"}});
          const rel = await r.json();
          const tag = (rel.tag_name||"").replace(/^v/i,"");
          let exe=""; (rel.assets||[]).forEach(a=>{ if(a.name && a.name.toLowerCase().endsWith(".exe")) exe=a.browser_download_url; });
          const cur = window.AndroidUSB.currentVersion();
          if(window.onUpdateResult) window.onUpdateResult({available: !!(exe && newer(tag,cur)), latest: tag, current: cur, url: exe});
        }catch(e){}
      })();
    },
    downloadAndInstall(url){
      fetch("/update/install",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({url})}).catch(()=>{});
      return "ok";
    }
  };
})();
