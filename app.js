/* ===================== Portafilter — vanilla JS PWA =====================
   Ported from the DialIn SwiftUI app (renamed Portafilter); restyled to the
   black/cream/burnt-orange design system in handoff/HANDOFF.md + DialIn Screens.dc.html.
   ==================================================================== */

/* Bump this string with every change that gets shipped, so the Setup screen always
   shows which build is actually running — the fastest way to tell whether an update
   to app.js actually reached this device (vs. still loading a cached/old copy). */
const APP_VERSION = 'v21 · 2026-12-18';

/* ---------- Storage ---------- */
const STORE_KEY = 'dialin_v1';
function uid(){ return 'id_' + Date.now().toString(36) + Math.random().toString(36).slice(2,9); }
function defaultDB(){ return { beans:[], shots:[], recipes:[], machines:[], grinders:[], customFlavorTags:[], customProcessTags:[] }; }
// True only when a saved database was actually read back and parsed. The unused-photo
// clean-up in initPhotos() refuses to run otherwise, so a failed read can never be
// mistaken for "there are no bags, so every stored photo is unused".
let DBLoadedOK = false;
// Set when a saved record exists but couldn't be read and couldn't be copied aside either.
// save() then refuses to write, so the unreadable record is never overwritten by an empty
// database. Importing a backup or "Erase all data" clears it, since both replace it on purpose.
let SaveBlocked = false;
function loadDB(){
  let raw = null;
  try{ raw = localStorage.getItem(STORE_KEY); if(!raw) return defaultDB();
    const d = JSON.parse(raw);
    DBLoadedOK = true;
    return Object.assign(defaultDB(), d);
  }catch(e){
    console.error('loadDB() failed:', e);
    // Previously this just started empty, and the very next save() replaced the unreadable
    // record for good. Keep a copy under its own key first, so nothing is lost silently.
    if(raw){
      try{ localStorage.setItem(STORE_KEY + '_unreadable_' + Date.now(), raw); }
      catch(err){ SaveBlocked = true; }
      setTimeout(()=>alert(SaveBlocked
        ? "Your saved data couldn't be read. To protect it, Portafilter won't save anything until you import a backup (Setup → Import backup)."
        : "Your saved data couldn't be read, so Portafilter started empty. A copy of the old data was kept on this device."), 0);
    }
    return defaultDB();
  }
}
let DB = loadDB();
/* Returns false instead of throwing when the write fails. It used to throw — and since
   nearly every caller saves *before* closing its sheet or re-rendering, a single
   QuotaExceededError (Safari's ~5 MB localStorage cap, reached once enough bag photos were
   stored inline in this record) left the open sheet frozen, and every later save threw
   too. The only way out was killing the app, which also lost the unsaved change. */
let SaveWarnedAt = 0;
function save(){
  if(SaveBlocked){ console.error('save() skipped: saved data unreadable, not overwriting it'); return false; }
  try{ localStorage.setItem(STORE_KEY, JSON.stringify(DB)); return true; }
  catch(err){
    console.error('save() failed:', err);
    if(Date.now() - SaveWarnedAt > 10000){
      SaveWarnedAt = Date.now();
      setTimeout(()=>alert("Couldn't save your last change: this device's storage for Portafilter is full.\n\nExport a backup in Setup so nothing gets lost."), 0);
    }
    return false;
  }
}

/* ---------- Photo storage (IndexedDB) ----------
   Bag photos used to live inline, as JPEG data URLs of roughly 150–400 KB each, inside the
   single localStorage record above. Safari caps localStorage at about 5 MB per site, so
   after a few dozen bags with photos every save failed. Photos now live in IndexedDB
   (which Safari lets grow far larger), keyed by bean.photoId; the localStorage record only
   keeps that id. bean.photoData is still read as a fallback (old data, or a device where
   IndexedDB can't be opened), and backups keep the old format: export puts photoData back
   inline, import moves it out again. */
const PhotoStore = (()=>{
  const NAME = 'portafilter-photos', STORE = 'photos';
  let opening = null;
  function open(){
    if(!opening) opening = new Promise((resolve,reject)=>{
      if(!window.indexedDB) return reject(new Error('IndexedDB not available'));
      const req = indexedDB.open(NAME, 1);
      req.onupgradeneeded = ()=>{ req.result.createObjectStore(STORE); };
      req.onsuccess = ()=>{
        const db = req.result;
        // Let go if another tab/window needs to upgrade or delete this database, instead
        // of leaving that request (and every open() queued behind it) hanging.
        db.onversionchange = ()=>{ db.close(); opening = null; };
        resolve(db);
      };
      req.onerror = ()=>reject(req.error);
      req.onblocked = ()=>reject(new Error('IndexedDB open blocked'));
    });
    return opening;
  }
  // Resolves only once the transaction has committed, not when the request succeeds.
  async function run(mode, fn){
    const db = await open();
    return new Promise((resolve,reject)=>{
      const tx = db.transaction(STORE, mode);
      let result;
      fn(tx.objectStore(STORE), v=>{ result = v; });
      tx.oncomplete = ()=>resolve(result);
      tx.onerror = ()=>reject(tx.error);
      tx.onabort = ()=>reject(tx.error || new Error('IndexedDB transaction aborted'));
    });
  }
  return {
    open,
    putMany: entries => run('readwrite', s=>{ entries.forEach(([id,data])=>s.put(data,id)); }),
    getMany: ids => run('readonly', (s,set)=>{ const m=new Map(); set(m); ids.forEach(id=>{ s.get(id).onsuccess = e=>{ m.set(id, e.target.result); }; }); }),
    getAll: () => run('readonly', (s,set)=>{ const m=new Map(); set(m);
      s.openCursor().onsuccess = e=>{ const c=e.target.result; if(c){ m.set(c.key, c.value); c.continue(); } }; }),
    deleteMany: ids => run('readwrite', s=>{ ids.forEach(id=>s.delete(id)); }),
    clear: () => run('readwrite', s=>{ s.clear(); }),
  };
})();
const PhotoCache = new Map();   // photoId -> data URL, everything in PhotoStore, kept in memory for render()
let PhotoStoreOK = false;

function photoSrc(o){ return o ? ((o.photoId && PhotoCache.get(o.photoId)) || o.photoData || null) : null; }

/* Stores a newly taken/picked photo; returns the fields to put on a bean or draft. */
async function storePhoto(dataUrl){
  if(PhotoStoreOK){
    try{
      const id = 'photo_' + uid();
      await PhotoStore.putMany([[id, dataUrl]]);
      PhotoCache.set(id, dataUrl);
      return {photoId:id, photoData:null};
    }catch(err){ console.error('Storing photo in IndexedDB failed, keeping it inline:', err); }
  }
  return {photoId:null, photoData:dataUrl};
}

/* Moves every inline bean.photoData into PhotoStore. Each photo is written, then read
   back and compared, before its inline copy is dropped — so if anything fails part-way,
   the affected bags simply keep their inline photo exactly as before. Returns how many
   photos were moved; the caller saves DB afterwards. */
async function moveInlinePhotosToStore(){
  const beans = DB.beans.filter(b=>typeof b.photoData==='string' && b.photoData);
  if(!beans.length) return 0;
  const entries = beans.map(b=>['photo_'+uid(), b.photoData]);
  await PhotoStore.putMany(entries);
  const readBack = await PhotoStore.getMany(entries.map(e=>e[0]));
  let moved = 0;
  beans.forEach((b,i)=>{
    const [id,data] = entries[i];
    if(readBack.get(id) === data){ PhotoCache.set(id, data); b.photoId = id; b.photoData = null; moved++; }
  });
  return moved;
}

async function initPhotos(){
  try{ await PhotoStore.open(); PhotoStoreOK = true; }
  catch(err){ console.error('IndexedDB unavailable, photos stay inline:', err); return; }
  // Ask the browser not to evict this site's storage under disk pressure (best effort;
  // home-screen apps on iOS generally get this anyway).
  try{ if(navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(()=>{}); }catch(e){}
  try{
    const stored = await PhotoStore.getAll();
    stored.forEach((v,k)=>PhotoCache.set(k,v));
    if(await moveInlinePhotosToStore()) save();
    // Drop stored photos no bag points at any more (photo replaced, bag deleted, or picked
    // in a sheet that was then cancelled). Only ids that existed before this launch are
    // candidates, and only when the bag list was genuinely loaded.
    if(DBLoadedOK && DB.beans.length){
      const used = new Set(DB.beans.map(b=>b.photoId).filter(Boolean));
      const unused = [...stored.keys()].filter(k=>!used.has(k));
      if(unused.length){ await PhotoStore.deleteMany(unused); unused.forEach(k=>PhotoCache.delete(k)); }
    }
  }catch(err){ console.error('Photo setup failed:', err); }
}

function findBean(id){ return DB.beans.find(b=>b.id===id); }
function findShot(id){ return DB.shots.find(s=>s.id===id); }
function findGrinder(id){ return DB.grinders.find(g=>g.id===id); }
function findMachine(id){ return DB.machines.find(m=>m.id===id); }
function findRecipe(id){ return DB.recipes.find(r=>r.id===id); }
function activeGrinder(){ return DB.grinders.find(g=>g.isActive) || DB.grinders[0] || null; }
function shotsForBean(beanId){ return DB.shots.filter(s=>s.beanId===beanId).sort((a,b)=>new Date(b.date)-new Date(a.date)); }
/* Grams left in a bag: bag size minus every dose logged from it, plus a manual correction
   (bean.gramsLeftAdjust) set via "Grams left" in Edit bag. Stored as an offset rather than a
   fixed number, so shots logged after the correction still count down from it. Returns null
   when the bag has no size. bagSize can be passed to preview an unsaved bag-size edit. */
function gramsUsed(beanId){ return DB.shots.filter(s=>s.beanId===beanId).reduce((sum,s)=>sum+(s.doseGrams||0),0); }
function gramsLeftFor(bean, bagSize){
  const size = bagSize!==undefined ? bagSize : bean.bagSizeGrams;
  if(!size) return null;
  return Math.max(0, Math.round((size - gramsUsed(bean.id) + (bean.gramsLeftAdjust||0))*10)/10);
}
function activeBeans(){ return DB.beans.filter(b=>!b.isArchived).sort((a,b)=>b.createdAt-a.createdAt); }
function archivedBeans(){ return DB.beans.filter(b=>b.isArchived).sort((a,b)=>b.createdAt-a.createdAt); }

/* ---------- Derived / wording helpers (unchanged) ---------- */
function daysOffRoast(bean){
  const roast = new Date(bean.roastDate + 'T00:00:00');
  const now = new Date();
  const d0 = new Date(roast.getFullYear(), roast.getMonth(), roast.getDate());
  const d1 = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((d1 - d0) / 86400000);
}
function restStateLabel(days){ if(days<14) return 'Resting'; if(days<40) return 'Ready'; return 'Fading'; }
function freshnessLabel(days){ if(days<14) return 'Too fresh (resting)'; if(days<40) return 'Peak freshness'; if(days<55) return 'Past peak'; return 'Likely stale'; }
function ratio(shot){ return shot.doseGrams>0 ? shot.yieldGrams/shot.doseGrams : 0; }
function ratioLabel(shot){ return '1:' + ratio(shot).toFixed(1); }
function extractionWording(v){
  if(v<=3) return 'Sour';
  if(v<=7) return 'Balanced';
  return 'Bitter';
}
const DRINK_TYPES = [
  {id:'espresso', label:'Espresso', short:'Esp', hint:'straight'},
  {id:'cappuccino', label:'Cappuccino', short:'Cap', hint:'with milk'},
  {id:'cortado', label:'Cortado', short:'Cor', hint:'short milk'}
];
const BUILTIN_FLAVORS = ['Chocolate','Nutty','Caramel','Fruity','Floral','Berry','Citrus','Winey'];
const BUILTIN_PROCESSES = ['Washed','Natural','Honey','Anaerobic'];
const ROAST_LEVELS = ['Light','Medium-Light','Medium','Medium-Dark','Dark'];

function allFlavorNames(){
  const seen = new Set(); const names = [];
  [...BUILTIN_FLAVORS, ...DB.customFlavorTags.map(t=>t.name)].forEach(n=>{
    const k = n.toLowerCase(); if(!seen.has(k)){ seen.add(k); names.push(n); }
  });
  return names;
}
function allProcessNames(){
  const seen = new Set(); const names = [];
  [...BUILTIN_PROCESSES, ...DB.customProcessTags.map(t=>t.name)].forEach(n=>{
    const k = n.toLowerCase(); if(!seen.has(k)){ seen.add(k); names.push(n); }
  });
  return names;
}
function avgBeanRating(beanId){
  const vals = shotsForBean(beanId).map(s=>{
    const top = s.ratings.reduce((m,r)=>Math.max(m,r.stars||0),0);
    return top;
  }).filter(v=>v>0);
  if(!vals.length) return null;
  return vals.reduce((a,b)=>a+b,0)/vals.length;
}
/* Best = highest-rated shot (its top drink rating, same measure as avgBeanRating); on a tie
   the most recent one wins. Used to be simply the lowest ratio, ignoring ratings entirely.
   Returns null until at least one shot of the bag has been rated. */
function topStars(shot){ return shot.ratings.reduce((m,r)=>Math.max(m,r.stars||0),0); }
function bestShot(beanId){
  let best = null;
  shotsForBean(beanId).forEach(s=>{ const t = topStars(s); if(t>0 && (!best || t>topStars(best))) best = s; });
  return best;
}

/* ---------- Misc utils (unchanged) ---------- */
function escapeHtml(s){ if(s===undefined||s===null) return ''; return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
function fmtNum(v,decimals){ return Number(v).toFixed(decimals===undefined?1:decimals); }
function isToday(iso){ const d=new Date(iso), n=new Date(); return d.toDateString()===n.toDateString(); }
function isYesterday(iso){ const d=new Date(iso); const y=new Date(); y.setDate(y.getDate()-1); return d.toDateString()===y.toDateString(); }
function timestampLabel(iso){ if(isToday(iso)) return 'Today'; if(isYesterday(iso)) return 'Yesterday'; return new Date(iso).toLocaleDateString('en-US',{weekday:'short'}); }
function fmtRoastDate(iso){ const d=new Date(iso+'T00:00:00'); return d.toLocaleDateString('en-US',{day:'numeric',month:'short'}); }
// Tested directly on-device (iOS 18.7, real Safari and standalone): no haptic feedback
// path exists here. navigator.vibrate() was never implemented by WebKit, and the
// checkbox-switch trick some sites describe (creating a hidden <input type="checkbox"
// switch> and toggling it) produced nothing either. Removed rather than left in as
// dead code that looks like it's doing something.
function todayISO(){ const d=new Date(); return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0'); }

/* Piecewise fraction mapping — kept per HANDOFF ("keep the piecewise screenFrac/valForFrac
   mapping"); no longer used by grind/dose/yield/time (those use the a8() gear-drag gesture
   below) but retained for any simple linear-position use elsewhere. */
function screenFrac(val, range, sr){
  if(!sr) return (val-range[0])/(range[1]-range[0]);
  const s=3.0, pre=Math.max(0,sr[0]-range[0]), sen=sr[1]-sr[0], post=Math.max(0,range[1]-sr[1]);
  const total=pre+s*sen+post, preS=pre/total, senS=s*sen/total;
  if(val<=sr[0]) return pre===0?0:(val-range[0])/pre*preS;
  if(val<=sr[1]) return preS+(val-sr[0])/sen*senS;
  const postS=post/total; return preS+senS+(post===0?0:(val-sr[1])/post*postS);
}
function valForFrac(frac, range, sr){
  if(!sr) return range[0]+frac*(range[1]-range[0]);
  const s=3.0, pre=Math.max(0,sr[0]-range[0]), sen=sr[1]-sr[0], post=Math.max(0,range[1]-sr[1]);
  const total=pre+s*sen+post, preS=pre/total, senS=s*sen/total, postS=post/total;
  if(frac<=preS) return preS===0?range[0]:range[0]+(frac/preS)*pre;
  if(frac<=preS+senS) return senS===0?sr[0]:sr[0]+((frac-preS)/senS)*sen;
  return postS===0?sr[1]:sr[1]+((frac-preS-senS)/postS)*post;
}

/* ---------- Photo helper: resize + compress to JPEG dataURL (unchanged) ---------- */
function fileToCompressedDataURL(file, maxDim, quality){
  maxDim = maxDim || 900; quality = quality || 0.8;
  return new Promise((resolve,reject)=>{
    const reader = new FileReader();
    reader.onerror = reject;
    reader.onload = () => {
      const img = new Image();
      img.onerror = reject;
      img.onload = () => {
        let w = img.width, h = img.height;
        if(w>maxDim || h>maxDim){ if(w>h){ h=Math.round(h*maxDim/w); w=maxDim; } else { w=Math.round(w*maxDim/h); h=maxDim; } }
        const canvas = document.createElement('canvas');
        canvas.width=w; canvas.height=h;
        canvas.getContext('2d').drawImage(img,0,0,w,h);
        resolve(canvas.toDataURL('image/jpeg', quality));
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

/* ===================== Navigation / App State (unchanged) ===================== */
let Nav = {
  tab: 0,
  stacks: [[],[],[],[],[]],
  modal: null,
  confirm: null,
  toast: null,
};
let Registry = { validators:{}, dragFields:{} };

/* Ephemeral view-state that isn't part of the data model (sort/filter/segment
   selection). Base tab-level screens get fresh params on every render, so this
   lives outside Nav/params instead. */
let UIState = { shelfSeg:'Active', historySort:'Recent', historyFilter:'All', historyPage:1, historyPageSize:8,
  recipePage:1, recipePageBreaks:[0], addingRpm:false, newRpmText:'' };

/* Buttons whose enabled state depends on live text-field values register a check here. */
function regValidate(btnId, checkFn){ Registry.validators[btnId] = checkFn; }
function revalidateAll(){
  Object.keys(Registry.validators).forEach(id=>{
    const el = document.getElementById(id);
    if(el) el.disabled = !Registry.validators[id]();
  });
}

function onboardingNeeded(){ return DB.machines.length===0 || DB.grinders.length===0; }
function baseScreenFor(tab){
  switch(tab){
    case 0: return {screen:'dial-home', params:{}};
    case 1: return {screen:'bean-shelf', params:{}};
    case 2: return {screen:'shot-history', params:{beanId:null}};
    case 3: return {screen:'recipes-list', params:{}};
    default: return {screen:'settings', params:{}};
  }
}
function currentTop(){
  const st = Nav.stacks[Nav.tab];
  return st.length ? st[st.length-1] : baseScreenFor(Nav.tab);
}
function activeParams(){
  if(Nav.modal) return Nav.modal.params;
  return currentTop().params;
}
function pushStack(screen, params){ Nav.stacks[Nav.tab].push({screen, params}); render(); }
function popStack(){ Nav.stacks[Nav.tab].pop(); render(); }
function openModal(screen, params){ Nav.modal = {screen, params}; render(); }
function closeModal(){ Nav.modal = null; render(); }
function confirmDialog(title, message, confirmLabel, destructive, onConfirm){
  Nav.confirm = {title, message, confirmLabel, destructive, onConfirm}; render();
}
function toast(msg){ Nav.toast = msg; }

/* ===================== Render engine ===================== */
function render(){
  try{
    renderInner();
  }catch(err){
    // A broken modal/confirm left in Nav would otherwise throw again on every future
    // render (since this same function re-renders it each time), which locks up every
    // action in the app — not just the one that failed — until a full page reload
    // resets Nav from scratch. Clearing the stuck state here means one bad screen can't
    // take the rest of the app down with it.
    console.error('render() failed, resetting modal/confirm state:', err);
    Nav.modal = null; Nav.confirm = null;
    try{ renderInner(); }catch(err2){ console.error('render() failed again:', err2); }
  }
}
function renderInner(){
  Registry = { validators:{}, dragFields:{} };
  const app = document.getElementById('app');
  let html;
  if(onboardingNeeded()){
    html = OnboardingScreen();
  } else {
    const top = currentTop();
    const isBase = Nav.stacks[Nav.tab].length===0;
    const noScroll = top.screen==='shot-history' || top.screen==='recipes-list';
    html = `<div class="screen${noScroll?' no-scroll':''}">${renderScreen(top.screen, top.params)}</div>` + (isBase ? TabBar() : '');
  }
  app.innerHTML = html;
  if(Nav.modal){ app.insertAdjacentHTML('beforeend', renderModal()); }
  if(Nav.confirm){ app.insertAdjacentHTML('beforeend', renderConfirm()); }
  if(Nav.toast){
    const msg = Nav.toast; Nav.toast = null;
    app.insertAdjacentHTML('beforeend', `<div class="toast">${escapeHtml(msg)}</div>`);
    setTimeout(()=>{ const t=document.querySelector('.toast'); if(t) t.remove(); }, 1800);
  }
  wireAll();
}

function renderScreen(screen, params){
  switch(screen){
    case 'dial-home': return DialHomeScreen();
    case 'log-shot': return LogShotScreen(params);
    case 'bean-shelf': return BeanShelfScreen();
    case 'bag-detail': return BagDetailScreen(params);
    case 'shot-history': return ShotHistoryScreen(params);
    case 'recipes-list': return RecipesListScreen();
    case 'edit-recipe': return EditRecipeScreen(params);
    case 'settings': return SettingsScreen();
    case 'grinder-detail': return GrinderDetailScreen(params);
    case 'machine-detail': return MachineDetailScreen(params);
    default: return '';
  }
}

function renderModal(){
  const m = Nav.modal;
  let inner;
  switch(m.screen){
    case 'add-edit-bean': inner = AddEditBeanModal(m.params); break;
    case 'add-recipe': inner = AddRecipeModal(m.params); break;
    case 'grinder-setup': inner = GrinderSetupModal(m.params); break;
    case 'add-machine': inner = AddMachineModal(m.params); break;
    case 'add-grinder': inner = AddGrinderModal(m.params); break;
    case 'finish-bean': inner = FinishBeanModal(m.params); break;
    case 'flavour-wheel': inner = FlavourWheelModal(m.params); break;
    default: inner = '';
  }
  return `<div class="overlay" onclick="if(event.target===this) A.closeModal()"><div class="sheet">${inner}</div></div>`;
}

function renderConfirm(){
  const c = Nav.confirm;
  return `<div class="confirm-overlay"><div class="confirm-box">
    <div class="body">
      <div class="t">${escapeHtml(c.title)}</div>
      <div class="m">${escapeHtml(c.message)}</div>
    </div>
    <div class="btnrow">
      <button onclick="A.confirmNo()">Cancel</button>
      <button class="${c.destructive?'destructive':''}" onclick="A.confirmYes()">${escapeHtml(c.confirmLabel)}</button>
    </div>
  </div></div>`;
}

/* Tab bar only appears on the five tab-level screens (behaviour note 10);
   render() only calls this when the current stack is empty. */
function TabBar(){
  const tabs = ['Dial','Shelf','History','Recipes','Setup'];
  return `<div class="tab-bar"><div class="tab-row">
    ${tabs.map((t,i)=>`<button class="tab-btn ${i===Nav.tab?'active':''}" onclick="A.switchTab(${i})">${t}</button>`).join('')}
  </div></div>`;
}

function chevronLeft(){ return '‹'; }
/* Pushed-detail-screen header: back chevron, title, right-aligned meta. */
function detailHeader(title, meta, onBack, saveAction){
  return `<div class="header-row">
    <button class="link-back" onclick="${onBack||'A.pop()'}">${chevronLeft()}</button>
    <span class="htitle bc">${escapeHtml(title)}</span>
    ${saveAction ? `<button class="bsc" style="margin-left:auto;color:var(--accent);font-weight:600;font-size:13px;letter-spacing:.08em;text-transform:uppercase;" onclick="${saveAction}">Save</button>`
      : (meta?`<span class="hmeta">${escapeHtml(meta)}</span>`:'')}
  </div>`;
}
/* Modal header per behaviour note 11: Cancel (dim) — centred title — Save (accent),
   a not-yet-valid Save renders faint with a one-line hint instead of being hidden. */
function sheetNav(title, saveLabel, saveBtnId, canSave, saveAction, hint, cancelAction){
  return `<div class="sheet-nav">
      <button onclick="${cancelAction||'A.closeModal()'}">Cancel</button>
      <span class="title">${escapeHtml(title)}</span>
      <button class="save" id="${saveBtnId}" ${canSave?'':'disabled'} onclick="${saveAction}">${escapeHtml(saveLabel||'Save')}</button>
    </div>
    ${(!canSave && hint) ? `<div class="btn-hint">${escapeHtml(hint)}</div>` : ''}`;
}

/* ===================== Drag-field widget engine =====================
   Ports the reference design's a8() gesture exactly (HANDOFF note 2):
   - pointerdown records x0, y0, start value, element rect
   - inert until |dx|>5px; abandoned if |dy|>10px and dominates (lets page scroll)
   - once live: gear = 1 / (1 + dy/22), dy = how far below the start the finger is
   - value = startValue + dx * (range/width) * gear, snapped to the field's step
   - a tap without drag jumps the value to the tapped position
   Each field also gets its own visual treatment (note 4): grind = tick ruler,
   dose = fill bar, yield = hairline scale with ratio captions, time = shot-clock cells. */
const DragGesture = {};

function regDragField(key, cfg){ Registry.dragFields[key] = cfg; }

function dialTicks(){
  const out = [];
  for(let i=0;i<=24;i++) out.push({major: i%6===0, });
  return out;
}

/* The extraction ruler was reusing dialTicks() — a 25-tick grid built for the
   grind ruler's continuous 0–100 range. Extraction only has 10 possible stops
   (1–10, step 1), so those 25 decorative ticks never lined up with where the
   handle could actually land — the handle would rest between gridlines instead
   of on one, which read as "the slider doesn't match the lines". This generates
   exactly one tick per stop (9 even gaps, matching the handle's own left:%),
   so every position the handle can snap to has a line under it. */
function exTicks(){
  const out = [];
  for(let v=1; v<=10; v++) out.push({major: v===1 || v===3 || v===7 || v===10});
  return out;
}

function renderDragField(key, cfg){
  regDragField(key, cfg);
  const v = cfg.get();
  const pct = Math.max(0, Math.min(100, ((v-cfg.min)/(cfg.max-cfg.min))*100));
  const head = `<div class="field-head">
      <span class="flabel">${escapeHtml(cfg.label)}</span>
      <span class="fgear" id="gear-${key}"></span>
      <span class="fval" id="fval-${key}" onclick="A.editDragFieldValue('${key}')">${fmtNum(v,cfg.decimals)}<span class="unit">${escapeHtml(cfg.unit||'')}</span></span>
      ${cfg.kind==='hscale' ? `<span class="bc" style="font-weight:700;font-size:17px;color:var(--accent);padding-left:2px;" id="fratio-${key}">1:${(cfg.ratioOf?cfg.ratioOf():0).toFixed(1)}</span>` : ''}
    </div>`;
  let body = '';
  if(cfg.kind==='ruler'){
    body = `<div class="ruler" id="drag-${key}" data-key="${key}">
        <div class="ticks">${dialTicks().map(t=>`<span style="height:${t.major?'18px':'10px'};background:${t.major?'var(--hair-strong)':'rgba(227,204,174,.2)'}"></span>`).join('')}</div>
        <div class="baseline"></div>
        <div class="handle" id="handle-${key}" style="left:${pct}%"></div>
      </div>`;
  } else if(cfg.kind==='fillbar'){
    body = `<div class="fillbar" id="drag-${key}" data-key="${key}">
        <div class="fill" id="fill-${key}" style="width:${pct}%"></div>
        <div class="edge" id="edge-${key}" style="left:${pct}%"></div>
      </div>
      <div class="field-caps"><span>${fmtNum(cfg.min,0)}</span><span>${escapeHtml(cfg.capsLabel||'')}</span><span>${fmtNum(cfg.max,0)}</span></div>`;
  } else if(cfg.kind==='hscale'){
    const stops = (cfg.stops?cfg.stops():[]);
    body = `<div class="hscale" id="drag-${key}" data-key="${key}">
        <div class="stops">${stops.map(s=>`<span class="stop" style="left:${s.pct}%">${escapeHtml(s.label)}</span>`).join('')}</div>
        <div class="line"></div>
        <div class="caret" id="caret-${key}" style="left:${pct}%"></div>
      </div>`;
  } else if(cfg.kind==='shotclock'){
    const n = 9, span = cfg.max-cfg.min, step5 = span/n;
    let cells = '';
    for(let i=0;i<n;i++){
      const lo = cfg.min + i*step5;
      const on = v >= lo+step5, active = v>=lo && v<lo+step5;
      cells += `<span class="${on?'on':active?'active':''}"></span>`;
    }
    body = `<div class="shotclock" id="drag-${key}" data-key="${key}">${cells}</div>
      <div class="field-caps"><span>${fmtNum(cfg.min,0)}${cfg.unit||''}</span><span>${escapeHtml(cfg.capsLabel||'')}</span><span>${fmtNum(cfg.max,0)}${cfg.unit||''}</span></div>`;
  }
  return `<div class="field-block">${head}${body}</div>`;
}

/* Extraction balance: previously tap-only (click a point on the ruler, then a full
   screen re-render) which felt sticky/unresponsive next to the other fields. Wired
   into the same drag-field engine as grind/dose/yield/time so it now supports a real
   drag (with the same gear/sensitivity feel) and only patches the handle + word label
   in place, instead of tapping-and-re-rendering the whole screen on every move. */
function renderExtractionField(draft, ex, exPct){
  regDragField('extraction', {
    kind:'exscale', min:1, max:10, step:1, decimals:0,
    get:()=>draft.extractionBalance,
    set:v=>{ draft.extractionBalance = v; },
    onPatch:(v)=>{
      const w = document.getElementById('ex-word');
      if(w) w.textContent = extractionWording(v);
    }
  });
  return `<div style="padding:4px 10px 5px;">
    <div class="extraction-nav">
      <button onclick="A.bumpExtraction(-1)">${chevronLeft()} Sour</button>
      <div class="word" id="ex-word">${extractionWording(ex)}</div>
      <button onclick="A.bumpExtraction(1)">Bitter ›</button>
    </div>
    <div class="extraction-ruler" id="drag-extraction" data-key="extraction">
      ${exTicks().map(t=>`<span class="tk" style="height:${t.major?'18px':'10px'};background:${t.major?'var(--hair-strong)':'rgba(227,204,174,.2)'}"></span>`).join('')}
      <span class="handle" id="handle-extraction" style="left:${exPct}%"></span>
    </div>
    <div class="extraction-cap">Extraction</div>
  </div>`;
}

function patchDragField(key, cfg, gear){
  const v = cfg.get();
  const pct = Math.max(0, Math.min(100, ((v-cfg.min)/(cfg.max-cfg.min))*100));
  const fval = document.getElementById('fval-'+key);
  if(fval) fval.innerHTML = fmtNum(v,cfg.decimals) + `<span class="unit">${escapeHtml(cfg.unit||'')}</span>`;
  const gearEl = document.getElementById('gear-'+key);
  if(gearEl) gearEl.textContent = gear ? (gear>=0.95 ? '1:1' : '1:'+Math.round(1/gear)) : '';
  const handle = document.getElementById('handle-'+key); if(handle) handle.style.left = pct+'%';
  const fill = document.getElementById('fill-'+key); if(fill) fill.style.width = pct+'%';
  const edge = document.getElementById('edge-'+key); if(edge) edge.style.left = pct+'%';
  const caret = document.getElementById('caret-'+key); if(caret) caret.style.left = pct+'%';
  const ratioEl = document.getElementById('fratio-'+key); if(ratioEl && cfg.ratioOf) ratioEl.textContent = '1:'+cfg.ratioOf().toFixed(1);
  if(cfg.kind==='shotclock'){
    const track = document.getElementById('drag-'+key);
    if(track){
      const n = 9, span = cfg.max-cfg.min, step5 = span/n;
      Array.from(track.children).forEach((cell,i)=>{
        const lo = cfg.min + i*step5;
        const on = v >= lo+step5, active = v>=lo && v<lo+step5;
        cell.className = on?'on':active?'active':'';
      });
    }
  }
  if(cfg.onPatch) cfg.onPatch(v);
}

function wireDragFields(){
  Object.keys(Registry.dragFields).forEach(key=>{
    const cfg = Registry.dragFields[key];
    const el = document.getElementById('drag-'+key);
    if(!el) return;
    el.addEventListener('pointerdown', e=>{
      const r = el.getBoundingClientRect();
      DragGesture[key] = {left:r.left, width:r.width, x0:e.clientX, y0:e.clientY, v0:cfg.get(), live:false, gear:1, pid:e.pointerId};
    });
    el.addEventListener('pointermove', e=>{
      const st = DragGesture[key]; if(!st) return;
      if(!st.live){
        const dx = Math.abs(e.clientX-st.x0), dy = Math.abs(e.clientY-st.y0);
        if(dy>10 && dy>dx){ DragGesture[key] = null; return; }
        if(dx<5) return;
        st.live = true;
        try{ el.setPointerCapture(st.pid); }catch(err){}
      }
      // Once the drag is committed to horizontal, the finger's vertical position is
      // used on purpose (moving down fine-tunes sensitivity via "gear") — so the page's
      // own vertical scroll must be locked out for the rest of this gesture, or the
      // screen scrolls underneath the same motion and the drag feels like it's fighting
      // the page. touch-action:pan-y still lets a genuinely vertical gesture scroll
      // (handled above, before .live), so only the committed drag gets this treatment.
      e.preventDefault();
      const dy = Math.max(0, e.clientY - st.y0);
      st.gear = 1/(1+dy/22);
      const span = (cfg.max-cfg.min)/st.width;
      const raw = st.v0 + (e.clientX-st.x0)*span*st.gear;
      const snapped = Math.max(cfg.min, Math.min(cfg.max, Number((Math.round(raw/cfg.step)*cfg.step).toFixed(3))));
      if(snapped !== cfg.get()){ cfg.set(snapped); patchDragField(key,cfg,st.gear); }
      else { patchDragField(key,cfg,st.gear); }
    }, {passive:false});
    function finish(e){
      const st = DragGesture[key]; if(!st) return;
      const dx = e.clientX - st.x0, dy = e.clientY - st.y0;
      if(!st.live && Math.abs(dx)<5 && Math.abs(dy)<8){
        // A genuine tap: no meaningful movement happened at all (with or without an
        // intermediate pointermove ever firing), so jump straight to wherever it landed.
        const fr = Math.max(0, Math.min(1, (e.clientX-st.left)/st.width));
        const raw = cfg.min + fr*(cfg.max-cfg.min);
        const snapped = Math.max(cfg.min, Math.min(cfg.max, Number((Math.round(raw/cfg.step)*cfg.step).toFixed(3))));
        cfg.set(snapped);
      } else if(!st.live){
        // A fast flick can end (pointerup) before the browser ever delivers a single
        // pointermove — measured directly: a swipe finished in one tick had start and end
        // events but nothing in between. Without this branch, that gesture fell through
        // to the tap logic above, which ignores where the drag started (this engine lets
        // you start dragging anywhere on the control, not just on the handle) and instead
        // jumps to whatever absolute position the finger physically ended up at — on a
        // fast swipe that can easily be on the opposite side of the starting value from
        // where the finger actually moved, which reads as the slider "reversing". Using
        // the same start-value-anchored relative-motion math as a live drag fixes it,
        // using the total displacement between down and up as the single "move".
        const span = (cfg.max-cfg.min)/st.width;
        const raw = st.v0 + dx*span;
        const snapped = Math.max(cfg.min, Math.min(cfg.max, Number((Math.round(raw/cfg.step)*cfg.step).toFixed(3))));
        cfg.set(snapped);
      }
      DragGesture[key] = null;
      patchDragField(key,cfg,null);
    }
    el.addEventListener('pointerup', finish);
    el.addEventListener('pointercancel', finish);
  });
}

/* Generic long-press: any element with data-longpress="A.someAction(...)" runs that
   action after a ~550ms hold that doesn't move much, and is cancelled by an early
   release or by drifting past a small movement threshold (so it doesn't fire from a
   scroll or a drag). Used to remove custom process/flavour options. */
function wireLongPress(){
  document.querySelectorAll('[data-longpress]').forEach(el=>{
    if(el._longPressWired) return;
    el._longPressWired = true;
    let timer = null, sx = 0, sy = 0;
    const clear = ()=>{ if(timer){ clearTimeout(timer); timer = null; } };
    el.addEventListener('pointerdown', e=>{
      sx = e.clientX; sy = e.clientY;
      clear();
      timer = setTimeout(()=>{
        timer = null;
        const fn = el.getAttribute('data-longpress');
        try{ new Function(fn)(); }catch(err){}
      }, 550);
    });
    el.addEventListener('pointermove', e=>{
      if(timer && (Math.abs(e.clientX-sx)>8 || Math.abs(e.clientY-sy)>8)) clear();
    });
    ['pointerup','pointercancel','pointerleave'].forEach(ev=>el.addEventListener(ev, clear));
    el.addEventListener('contextmenu', e=>e.preventDefault());
  });
}

/* History is meant to never scroll — it should show exactly as many shots as fit the
   device's screen and use Previous/Next to move between pages instead. The available
   height depends on the actual screen (and whatever header/back-button/filter rows are
   above it that day), so it's measured after paint rather than guessed: take the already-
   rendered list viewport's real height, divide by one row's real height, and if that
   doesn't match how many rows this render assumed, re-render once with the corrected
   count. The corrected count then reproduces the same measurement on the next pass
   (row/viewport heights don't depend on how many rows are showing), so this settles
   after a single extra render rather than looping. */
// Real-device root cause of the History page overflowing past the tab bar: this runs on
// the very first paint, before the Barlow webfont (loaded from Google Fonts over the
// network) has actually arrived. That first measurement is taken against the fallback
// system font, which is narrower/shorter than Barlow, so it under-measures row height and
// decides one row more fits than actually will once the real font swaps in and the rows
// grow — a reflow this function never got a chance to re-check. Quick local testing didn't
// catch it because the sandboxed browser had already cached the font by the time it
// measured. Fixed two ways: a small safety buffer on the fit calculation so an off-by-a-
// hair rounding doesn't tip it over, and a re-measure once the browser confirms the
// webfont has actually finished loading (document.fonts.ready), which corrects the count
// if the font swap changed row heights after the fact.
const HISTORY_FIT_SAFETY_PX = 6;
let historyFontsHooked = false;
function adjustHistoryPageSize(){
  const viewport = document.getElementById('history-list-viewport');
  if(!viewport) return;
  const rows = viewport.querySelectorAll('.hist-row');
  if(rows.length===0) return;
  // A row with star ratings renders an extra line (the rating pips) and is taller than
  // one without — measuring only the first row assumed every row was that same height,
  // so a page that happened to start with an unrated shot but include rated ones further
  // down would run taller than calculated and spill past the bottom of the screen. Using
  // the tallest row actually on screen keeps the page a guaranteed fit either way.
  let rowH = 0;
  rows.forEach(r => { rowH = Math.max(rowH, r.getBoundingClientRect().height); });
  if(!rowH) return;
  // This used to hold back one full row of headroom on top of the pixel buffer, because rows
  // with and without ratings had different heights, so a page measured on short rows could
  // overflow on the next page's taller ones. Every row now has the same fixed height (the
  // third line is always rendered at a fixed height, see .hist-row .l3 in style.css), so the
  // measurement is exact and the spare row just left a row-sized gap at the bottom.
  const fit = Math.max(1, Math.floor((viewport.clientHeight - HISTORY_FIT_SAFETY_PX) / rowH));
  if(fit !== UIState.historyPageSize){
    UIState.historyPageSize = fit;
    render();
  }
  if(!historyFontsHooked && document.fonts && document.fonts.ready){
    // Fires once per page load, the first time History is measured. Deliberately never
    // re-arms itself (an earlier version reset the flag inside this same callback before
    // re-measuring, which re-subscribed to a promise that was already settled — since a
    // settled promise's .then() fires on the very next microtask, that re-armed immediately,
    // which re-armed again immediately, forever, freezing the page). One correction after
    // fonts finish loading is all this needs.
    historyFontsHooked = true;
    document.fonts.ready.then(()=>{ adjustHistoryPageSize(); });
  }
}
/* Recipes list paging. Same goal as History (the list fills exactly one screen and never
   scrolls, so the tab bar stays put; Previous/Next move between screens), but recipe cards
   aren't all the same height (notes can wrap over several lines). So instead of one row
   height × N, every card is measured in an off-screen copy of the list at the real width,
   and pages are cut wherever the next card would no longer fit. The resulting page starts
   are kept in UIState.recipePageBreaks; a re-render only happens when they change, and
   they only change when the content or the space for it does, so this settles. */
let recipeFontsHooked = false;
function adjustRecipePages(){
  const viewport = document.getElementById('recipe-list-viewport');
  if(!viewport) return;
  const recipes = sortedRecipes();
  if(!recipes.length) return;
  const probe = document.createElement('div');
  probe.style.cssText = 'position:absolute;left:-10000px;top:0;visibility:hidden;width:' + viewport.clientWidth + 'px;';
  probe.innerHTML = recipes.map(RecipeRow).join('');
  document.body.appendChild(probe);
  const heights = [...probe.children].map(el => el.getBoundingClientRect().height + (parseFloat(getComputedStyle(el).marginBottom)||0));
  probe.remove();
  const avail = viewport.clientHeight - HISTORY_FIT_SAFETY_PX;
  const breaks = [0];
  let used = 0;
  heights.forEach((h,i)=>{ if(used>0 && used+h>avail){ breaks.push(i); used = 0; } used += h; });
  if(breaks.join(',') !== UIState.recipePageBreaks.join(',')){
    UIState.recipePageBreaks = breaks;
    render();
  }
  if(!recipeFontsHooked && document.fonts && document.fonts.ready){
    // One re-measure once the webfont has loaded, same reason and same one-shot pattern
    // as History above.
    recipeFontsHooked = true;
    document.fonts.ready.then(()=>{ adjustRecipePages(); });
  }
}
function wireAll(){
  wireDragFields();
  wireLongPress();
  document.querySelectorAll('textarea[data-autosize]').forEach(t=>{ t.style.height='auto'; t.style.height=t.scrollHeight+'px'; });
  adjustHistoryPageSize();
  adjustRecipePages();
}

/* ===================== Screens: Onboarding ===================== */
/* Trimmed per feedback: the intro paragraph and per-step descriptions were reading
   like marketing copy for a one-person logbook, and the second "I already have beans
   on the shelf" button led to the exact same setup modal as the primary button — a
   second way to do the same thing, not a real choice — so it's gone and the single
   CTA now says what it actually does. */
function OnboardingScreen(){
  return `<div class="screen" style="padding-top:78px;">
    <div class="section-label" style="margin-bottom:14px;">Portafilter</div>
    <div class="bc" style="font-weight:700;font-size:40px;color:var(--ink);text-transform:uppercase;line-height:1.05;margin-bottom:26px;">Dial it in once.<br>Keep the number.</div>
    <div style="margin-bottom:30px;">
      <div class="rule"></div>
      ${obStep('A','Shelve the bag')}
      <div class="rule"></div>
      ${obStep('B','Pull and log the shot')}
      <div class="rule"></div>
      ${obStep('C','Save the keeper')}
      <div class="rule"></div>
    </div>
    <button class="btn-primary" onclick="A.openOnboardingSetup()">Set up machine &amp; grinder</button>
  </div>`;
}
function obStep(letter,title){
  return `<div style="display:flex;align-items:center;gap:12px;padding:13px 0;">
    <div class="bsc" style="width:14px;flex:none;font-weight:600;font-size:11px;letter-spacing:.16em;color:var(--accent);text-transform:uppercase;">${letter}</div>
    <div class="bc" style="font-weight:600;font-size:19px;color:var(--ink);text-transform:uppercase;">${escapeHtml(title)}</div>
  </div>`;
}
function stepperRow(label, val, dec, inc, big){
  return `<div class="row-item">
    <span class="rlabel">${escapeHtml(label)}</span>
    <div class="stepper">
      <button onclick="${dec}">−</button>
      <span class="sval" style="${big?'min-width:74px;':''}">${escapeHtml(val)}</span>
      <button onclick="${inc}">+</button>
    </div>
  </div>`;
}
function GrinderSetupModal(params){
  const d = params.draft;
  regValidate('btn-onboarding-save', ()=> d.machineName.trim().length>0 && d.grinderName.trim().length>0);
  const canSave = d.machineName.trim() && d.grinderName.trim();
  return `<div class="screen-header" style="border-bottom:1px solid var(--ink);"><h1>Setup</h1></div>
    <div style="margin:16px 0 7px;"><span class="section-label" style="margin:0;">Espresso machine</span></div>
    ${nameEditRow('machineName', d.machineName, 'Machine name')}
    ${nameEditRow('machineBrand', d.machineBrand, 'Brand / model (optional)')}
    <div style="margin:18px 0 7px;"><span class="section-label" style="margin:0;">Grinder</span></div>
    ${nameEditRow('grinderName', d.grinderName, 'e.g. Niche Zero')}
    ${nameEditRow('grinderBrand', d.grinderBrand, 'Brand / model (optional)')}
    <div class="row-list" style="margin-top:16px;">
      ${stepperRow('Dial min', d.grindMinText, "A.bumpOnboardDial('grindMinText',-1)", "A.bumpOnboardDial('grindMinText',1)")}
      ${stepperRow('Dial max', d.grindMaxText, "A.bumpOnboardDial('grindMaxText',-1)", "A.bumpOnboardDial('grindMaxText',1)")}
      ${stepperRow('Step', d.grindStepText, "A.bumpOnboardDial('grindStepText',-0.1)", "A.bumpOnboardDial('grindStepText',0.1)")}
    </div>
    <button class="btn-primary" id="btn-onboarding-save" ${canSave?'':'disabled'} onclick="A.saveOnboarding()">Get started</button>
    <button style="width:100%;text-align:center;padding:16px 0 0;color:var(--ink-faint);font-size:11px;letter-spacing:.13em;text-transform:uppercase;" onclick="A.autofillOnboarding()">Autofill test data</button>`;
}
function nameEditRow(field, value, placeholder){
  return `<div class="dashed-field" style="border-style:solid;border-color:var(--hair);margin-top:0;">
    <input type="text" value="${escapeHtml(value)}" placeholder="${escapeHtml(placeholder)}" style="font-family:'Barlow Condensed',sans-serif;font-size:20px;font-weight:600;color:var(--ink);"
      oninput="A.setDraftField('${field}',this.value)"></div>`;
}

/* ===================== Screen: Dial Home (9A) ===================== */
function DialHomeScreen(){
  const beans = activeBeans();
  return `${screenHeader('Dial in','Step 1 / 3')}
    <div class="subhead">Select charge — what is in the hopper</div>
    <div>${beans.map(b=>BeanDialCard(b)).join('')}</div>
    <div class="rule"></div>
    <button class="btn-ghost" onclick="A.openAddBean()">+ Shelve a new bag</button>
    ${beans.length===0 ? '<div class="empty-msg">Add your first bag to start logging shots.</div>' : ''}`;
}
function screenHeader(title, meta){
  return `<div class="screen-header"><h1>${escapeHtml(title)}</h1><span class="meta">${escapeHtml(meta)}</span></div>`;
}
function BeanDialCard(bean){
  const days = daysOffRoast(bean);
  const state = restStateLabel(days);
  const progress = Math.max(0, Math.min(1, days/40)) * 100;
  const shots = shotsForBean(bean.id);
  const last = shots[0];
  const metaLine = [bean.origin, bean.roastLevel, bean.process].filter(Boolean).join(' · ');
  return `<div class="bean-card" onclick="A.openLogShot('${bean.id}')">
    <div class="top">
      ${photoThumb(photoSrc(bean), 46, 60)}
      <div style="flex:1;min-width:0;">
        <div class="meta">${escapeHtml(metaLine||'')}</div>
        <div class="name">${escapeHtml(bean.name)}</div>
        <div class="roaster">${escapeHtml(bean.roaster)}</div>
      </div>
      <div class="days-block">
        <div class="num">${days}</div>
        <div class="label">days off roast</div>
      </div>
    </div>
    <div class="card-footer">
      <span class="verdict-chip">${state}</span>
      <div class="progress-track"><div class="progress-fill" style="width:${progress}%"></div></div>
      ${last ? `<span class="bsc" style="font-weight:600;font-size:11px;letter-spacing:.1em;color:var(--ink-dim);white-space:nowrap;">${fmtNum(last.doseGrams,1)}g · ${escapeHtml(last.grindSetting)}</span>` : ''}
    </div>
  </div>`;
}
function photoThumb(photoData, w, h, onClick){
  const clickable = !!onClick;
  return `<div class="beanphoto${photoData?' has-photo':''}" style="width:${w}px;height:${h}px;${clickable?'cursor:pointer;':''}" ${clickable?`onclick="${onClick}"`:''}>${
    photoData ? `<img src="${photoData}">`
    : (clickable ? `<span class="bsc" style="font-size:9.5px;font-weight:600;letter-spacing:.12em;text-transform:uppercase;color:var(--ink-faint);padding:2px;">+ Photo</span>` : '')
  }</div>`;
}

/* ===================== Screen: Log Shot (9T / 9U) ===================== */
const GRIND_RANGE_FALLBACK = {min:0,max:10,step:0.1};
const DOSE_RANGE = {min:14,max:24,step:0.1};
const YIELD_RANGE = {min:20,max:80,step:0.5};
const TIME_RANGE = {min:5,max:60,step:1};
// Starting point for a bag's first shot (later shots start from the bag's last shot; editing keeps its own values).
const DEFAULT_DOSE = 20;    // grams
const DEFAULT_RATIO = 3;    // yield = dose × ratio, i.e. 1:3 → 60 g

function makeShotDraft(bean, existingShot){
  const grinder = activeGrinder();
  if(existingShot){
    const stars = {};
    existingShot.ratings.forEach(r=>{ stars[r.drinkType] = r.stars; });
    let gv = parseFloat(existingShot.grindSetting); if(isNaN(gv)) gv = 5;
    if(grinder) gv = Math.max(grinder.grindDialMin, Math.min(grinder.grindDialMax, gv));
    return { dose:existingShot.doseGrams, yieldG:existingShot.yieldGrams, time:existingShot.timeSeconds,
      grindValue:gv, grindText:existingShot.grindSetting, recipeName:existingShot.recipeName, notes:existingShot.freeNotes,
      acidity:existingShot.acidity, sweetness:existingShot.sweetness, bitterness:existingShot.bitterness,
      bodyIntensity:existingShot.body, aftertaste:existingShot.aftertaste, extractionBalance:existingShot.extractionBalance,
      flavorTags:[...existingShot.flavorTags], starsByType:stars, addingFlavor:false, newFlavorText:'',
      rpm: existingShot.rpm!=null ? existingShot.rpm : null,
      nextGrind: existingShot.nextGrind!=null ? String(existingShot.nextGrind) : '',
      nextYield: existingShot.nextYield!=null ? String(existingShot.nextYield) : '',
      nextTime: existingShot.nextTime!=null ? String(existingShot.nextTime) : '',
      nextNote: existingShot.nextNote || '' };
  }
  const last = shotsForBean(bean.id)[0];
  let gv = 5;
  if(last){ const p=parseFloat(last.grindSetting); if(!isNaN(p)) gv=p; }
  if(grinder) gv = Math.max(grinder.grindDialMin, Math.min(grinder.grindDialMax, gv));
  // Dose, yield and time start from this bag's last shot; the defaults only apply to a bag's first shot.
  const draft = { dose: last ? last.doseGrams : DEFAULT_DOSE, yieldG: last ? last.yieldGrams : DEFAULT_DOSE*DEFAULT_RATIO,
    time: last ? last.timeSeconds : 20, grindValue:gv, grindText: last?last.grindSetting:'',
    recipeName: last ? (last.recipeName||'') : '', notes:'', acidity:3, sweetness:3, bitterness:3, bodyIntensity:3, aftertaste:3, extractionBalance:5,
    flavorTags:[], starsByType:{}, addingFlavor:false, newFlavorText:'',
    rpm: defaultRpmFor(bean, grinder), nextGrind:'', nextYield:'', nextTime:'', nextNote:'' };
  // "Next time" plan left on this bag's last shot: pre-fill it and show the card on Log shot.
  if(last && hasNextPlan(last)){
    draft.fromLast = {shotId:last.id, applied:false, hidden:false,
      orig:{grindValue:draft.grindValue, grindText:draft.grindText, dose:draft.dose, yieldG:draft.yieldG, time:draft.time}};
    applyNextPlan(draft, last);
  }
  return draft;
}
/* ---------- "Next time" ----------
   On Taste it you can leave a plan for the next shot of the same bag: grind, yield, time
   (each optional) and a note. The next "Log shot" for that bag starts with those values
   filled in and shows a card with last shot's numbers and the note; Undo puts back what
   the shot would otherwise have started with. Once that next shot is saved it becomes the
   bag's latest shot, so the plan naturally stops showing. */
function parseNum(v){ const n=parseFloat(String(v==null?'':v).replace(',','.')); return isNaN(n)?null:n; }
function hasNextPlan(shot){ return (shot.nextGrind!=null && shot.nextGrind!=='') || shot.nextYield!=null || shot.nextTime!=null || !!(shot.nextNote||'').trim(); }
function applyNextPlan(draft, shot){
  const grinder = activeGrinder();
  if(shot.nextGrind!=null && shot.nextGrind!==''){
    if(!grinder || grinder.useDialForGrind){
      const g=parseNum(shot.nextGrind);
      if(g!=null) draft.grindValue = grinder ? Math.max(grinder.grindDialMin, Math.min(grinder.grindDialMax, g)) : g;
    } else draft.grindText = String(shot.nextGrind);
  }
  if(shot.nextYield!=null) draft.yieldG = shot.nextYield;
  if(shot.nextTime!=null) draft.time = shot.nextTime;
  draft.fromLast.applied = true;
}
function NextPlanCard(draft){
  const fl = draft.fromLast; if(!fl || fl.hidden) return '';
  const last = findShot(fl.shotId); if(!last) return '';
  const set = [];
  if(last.nextGrind!=null && last.nextGrind!=='') set.push(`Grind <b>${escapeHtml(String(last.nextGrind))}</b>`);
  if(last.nextYield!=null) set.push(`Yield <b>${fmtNum(last.nextYield,1)} g</b>`);
  if(last.nextTime!=null) set.push(`Time <b>${last.nextTime} s</b>`);
  return `<div class="next-card">
      <div class="nc-top"><span class="nc-k">From last time</span>
        <span class="nc-last">Grind ${escapeHtml(last.grindSetting)} · ${fmtNum(last.doseGrams,1)} → ${fmtNum(last.yieldGrams,1)} g · ${last.timeSeconds} s</span>
        <button class="nc-x" onclick="A.hideNextPlan()" aria-label="Hide">×</button></div>
      ${(last.nextNote||'').trim() ? `<div class="nc-note">“${escapeHtml(last.nextNote.trim())}”</div>` : ''}
      ${set.length ? `<div class="nc-set"><span>${fl.applied ? 'Set' : 'Not applied'}: ${set.join(' · ')}</span>
        <button onclick="A.toggleNextPlan()">${fl.applied ? 'Undo' : 'Apply'}</button></div>` : ''}
    </div>`;
}
/* ---------- Grinder RPM presets ----------
   A grinder can carry a list of motor speeds (grinder.rpmPresets, e.g. a variable-speed
   Lagom P80). When the active grinder has any, Log shot shows an RPM field next to the
   recipe name; ‹ › step through the presets, tapping the number types any other value.
   A new shot starts at the RPM of this bag's last shot (like grind), else the first preset.
   The recipe name / machine profile also carries over from the bag's last shot. */
function rpmPresets(grinder){ return grinder && Array.isArray(grinder.rpmPresets) ? [...grinder.rpmPresets].sort((a,b)=>a-b) : []; }
function defaultRpmFor(bean, grinder){
  const presets = rpmPresets(grinder);
  if(!presets.length) return null;
  const last = shotsForBean(bean.id).find(s=>s.rpm!=null);
  return last ? last.rpm : presets[0];
}
function RpmField(draft){
  const presets = rpmPresets(activeGrinder());
  const v = draft.rpm;
  const canDown = presets.some(r=> v==null || r<v), canUp = presets.some(r=> v==null || r>v);
  return `<div class="dashed-field rpm-field">
      <span class="dlabel">RPM</span>
      <span class="rpm-ctl">
        <button class="rpm-step" ${canDown?'':'disabled'} onclick="A.stepRpm(-1)">‹</button>
        <span class="rpm-val bc" id="rpm-val" onclick="A.editRpm()">${v!=null?escapeHtml(String(v)):'—'}</span>
        <button class="rpm-step" ${canUp?'':'disabled'} onclick="A.stepRpm(1)">›</button>
      </span>
    </div>`;
}
function rpmLabel(shot){ return shot.rpm!=null ? ` · ${escapeHtml(String(shot.rpm))} rpm` : ''; }
function LogShotScreen(params){
  const bean = findBean(params.beanId);
  if(!bean) return `<div class="empty-msg">Bag not found.</div>`;
  return params.step===2 ? TasteStepView(bean, params) : GrindParamsStepView(bean, params);
}
function GrindParamsStepView(bean, params){
  const draft = params.draft;
  const grinder = activeGrinder();
  const days = daysOffRoast(bean);
  const usesDial = grinder ? grinder.useDialForGrind : true;
  const gMin = grinder ? grinder.grindDialMin : GRIND_RANGE_FALLBACK.min;
  const gMax = grinder ? grinder.grindDialMax : GRIND_RANGE_FALLBACK.max;
  const gStep = grinder ? grinder.grindDialStep : GRIND_RANGE_FALLBACK.step;

  const grindField = usesDial ? renderDragField('grind', {
      kind:'ruler', label:'Grind', min:gMin, max:gMax, step:gStep, decimals:1, unit:'',
      get:()=>draft.grindValue, set:v=>{draft.grindValue=v;}
    }) : `<div class="field-block">
      <div class="dashed-field" style="margin-top:0;">
        <span class="dlabel">Grind</span>
        <input type="text" value="${escapeHtml(draft.grindText)}" placeholder="Grind setting" style="color:var(--ink);"
          oninput="A.setDraftField('grindText',this.value)">
      </div></div>`;

  const doseField = renderDragField('dose', {
    kind:'fillbar', label:'Dose', min:DOSE_RANGE.min, max:DOSE_RANGE.max, step:DOSE_RANGE.step, decimals:1, unit:'g',
    capsLabel:'basket capacity', get:()=>draft.dose, set:v=>{draft.dose=v;}
  });
  const yieldField = renderDragField('yieldg', {
    kind:'hscale', label:'Yield', min:YIELD_RANGE.min, max:YIELD_RANGE.max, step:YIELD_RANGE.step, decimals:1, unit:'g',
    get:()=>draft.yieldG, set:v=>{draft.yieldG=v;},
    ratioOf:()=> draft.dose>0 ? draft.yieldG/draft.dose : 0,
    stops:()=>[2,2.5,3].map(r=>{
      const val = draft.dose*r;
      return {pct:Math.max(0,Math.min(100,((val-YIELD_RANGE.min)/(YIELD_RANGE.max-YIELD_RANGE.min))*100)), label:'1:'+r};
    })
  });
  const timeField = renderDragField('time', {
    kind:'shotclock', label:'Time', min:TIME_RANGE.min, max:TIME_RANGE.max, step:TIME_RANGE.step, decimals:0, unit:'s',
    capsLabel:'shot clock', get:()=>draft.time, set:v=>{draft.time=v;}
  });

  const recipes = DB.recipes;
  const sorted = shotsForBean(bean.id);

  return `
    ${detailHeader('Log shot', escapeHtml(bean.name)+' · day '+days, 'A.popShotFlow()')}
    ${params.shotId ? '' : NextPlanCard(draft)}
    <div style="display:flex;justify-content:space-between;align-items:baseline;margin-top:9px;">
      <span class="section-label" style="margin:0;">Recipe</span>
      <span class="bsc" style="font-size:10px;letter-spacing:.14em;text-transform:uppercase;color:var(--ink-dim);">drag · pull down to refine</span>
    </div>
    ${grindField}
    <div style="border-top:1px solid var(--hair);"></div>
    ${doseField}
    <div style="border-top:1px solid var(--hair);"></div>
    ${yieldField}
    <div style="border-top:1px solid var(--hair);"></div>
    ${timeField}
    ${(rpmPresets(grinder).length || draft.rpm!=null) ? `<div class="name-rpm-row">
      <div class="dashed-field">
        <span class="dlabel">Name</span>
        <input type="text" value="${escapeHtml(draft.recipeName)}" placeholder="Recipe (opt.)" style="color:var(--ink);"
          oninput="A.setDraftField('recipeName',this.value)">
      </div>
      ${RpmField(draft)}
    </div>` : `<div class="dashed-field">
      <span class="dlabel">Name</span>
      <input type="text" value="${escapeHtml(draft.recipeName)}" placeholder="Recipe name (optional)" style="color:var(--ink);"
        oninput="A.setDraftField('recipeName',this.value)">
    </div>`}
    <div style="margin:12px 0 6px;"><span class="section-label" style="margin:0;">Machine profile</span></div>
    <div class="chip-row">
      ${recipes.map(rec=>`<button class="chip ${draft.recipeName===rec.name?'selected':''}" onclick="A.pickRecipeChip('${rec.id}')">${escapeHtml(rec.name)}</button>`).join('')}
    </div>
    <div class="screen-body"></div>
    <button class="btn-primary" onclick="A.gotoTasteStep()">Now taste it</button>
    ${sorted.length ? `<span class="section-label" style="margin-top:24px;">Shot log</span>${sorted.map(s=>HistoryShotRow(s)).join('')}` : ''}
  `;
}

function TasteStepView(bean, params){
  const draft = params.draft;
  const tg = activeGrinder();
  const curGrind = (!tg || tg.useDialForGrind) ? fmtNum(draft.grindValue,1) : (draft.grindText||'');
  const days = daysOffRoast(bean);
  const tastes = [
    {key:'acidity', label:'Acidity'},
    {key:'sweetness', label:'Sweetness'},
    {key:'bitterness', label:'Bitterness'},
    {key:'bodyIntensity', label:'Body'},
    {key:'aftertaste', label:'Aftertaste'}
  ];
  const flavorNames = allFlavorNames();
  const customNames = new Set(DB.customFlavorTags.map(t=>t.name));
  const ex = draft.extractionBalance;
  const exPct = Math.max(0,Math.min(100, ((ex-1)/9)*100));

  return `
    <div class="screen no-scroll" style="padding:0;flex:1;display:flex;flex-direction:column;">
    <div style="position:sticky;top:0;z-index:2;display:flex;align-items:center;gap:10px;margin:0 -16px;padding:0 16px 9px;background:var(--ground);border-bottom:1px solid var(--hair);">
      <button class="link-back" onclick="A.backToStep1()">${chevronLeft()}</button>
      <span class="htitle bc">Taste it</span>
      <span class="hmeta">${escapeHtml(bean.name)} · day ${days}</span>
    </div>
    <div style="margin:6px 0 4px;"><span class="section-label" style="margin:0;">Tasting notes</span></div>
    <div class="taste-panel">
      ${tastes.map(t=>TasteRow(t,draft)).join('')}
      ${renderExtractionField(draft, ex, exPct)}
    </div>
    <div style="margin:6px 0 4px;"><span class="section-label" style="margin:0;">Flavour</span></div>
    <div class="bsc" style="font-size:11px;color:var(--ink-faint);margin:-2px 0 6px;">Hold a custom flavour to remove it</div>
    <div class="chip-row">
      ${flavorNames.map(name=>{
        const sel = draft.flavorTags.some(f=>f.toLowerCase()===name.toLowerCase());
        const isCustom = customNames.has(name);
        return `<button class="chip ${sel?'selected':''}" onclick="A.toggleFlavor('${escapeHtml(name).replace(/'/g,"\\'")}')" ${isCustom?`data-longpress="A.confirmRemoveFlavor('${escapeHtml(name).replace(/'/g,"\\'")}')"`:''}>${escapeHtml(name)}</button>`;
      }).join('')}
      ${draft.flavorTags.filter(f=>!flavorNames.some(n=>n.toLowerCase()===f.toLowerCase())).map(f=>
        `<button class="chip selected" onclick="A.toggleFlavor('${escapeHtml(f).replace(/'/g,"\\'")}')">${escapeHtml(f)}</button>`).join('')}
      <button class="chip dashed" onclick="A.openFlavourWheel()">◎ Wheel</button>
      ${draft.addingFlavor
        ? `<div class="chip-input"><input type="text" autofocus value="${escapeHtml(draft.newFlavorText)}" placeholder="New tag" oninput="A.setDraftField('newFlavorText',this.value)" onkeydown="if(event.key==='Enter')A.commitNewFlavor()"><button onclick="A.commitNewFlavor()">✓</button></div>`
        : `<button class="chip dashed" onclick="A.setDraftFlag('addingFlavor',true)">+ Add</button>`}
    </div>
    <div style="margin:6px 0 4px;"><span class="section-label" style="margin:0;">Rate the shot</span></div>
    <div class="panel">
      ${DRINK_TYPES.map(t=>DrinkRatingRow(t,draft)).join('')}
    </div>
    <div class="dashed-field" style="margin-top:7px;">
      <span class="dlabel">Note</span>
      <input type="text" value="${escapeHtml(draft.notes)}" placeholder="Anything else worth remembering" style="color:var(--ink);"
        oninput="A.setDraftField('notes',this.value)">
    </div>
    <div style="margin:16px 0 6px;"><span class="section-label" style="margin:0;">Next time</span></div>
    <div class="bsc" style="font-size:11px;color:var(--ink-faint);margin:-2px 0 6px;">Pre-filled on the next Log shot of this bag. Leave empty to keep.</div>
    <div class="plate-grid-row" style="border:1px solid var(--hair);">
      <div class="field-plate"><div class="fl">Grind</div><input type="text" inputmode="decimal" value="${escapeHtml(draft.nextGrind)}" placeholder="${escapeHtml(curGrind)}" oninput="A.setDraftField('nextGrind',this.value)"></div>
      <div class="field-plate"><div class="fl">Yield g</div><input type="text" inputmode="decimal" value="${escapeHtml(draft.nextYield)}" placeholder="${fmtNum(draft.yieldG,1)}" oninput="A.setDraftField('nextYield',this.value)"></div>
      <div class="field-plate"><div class="fl">Time s</div><input type="text" inputmode="numeric" value="${escapeHtml(draft.nextTime)}" placeholder="${Math.round(draft.time)}" oninput="A.setDraftField('nextTime',this.value)"></div>
    </div>
    <div class="dashed-field" style="margin-top:7px;">
      <span class="dlabel">Note</span>
      <input type="text" value="${escapeHtml(draft.nextNote)}" placeholder="e.g. ran fast, go finer" style="color:var(--ink);"
        oninput="A.setDraftField('nextNote',this.value)">
    </div>
    <button class="btn-primary" style="margin-top:12px;" onclick="A.saveShotAction()">${params.shotId?'Save changes':'Save shot'}</button>
    ${params.shotId ? `<button class="btn-danger-outline" onclick="A.deleteShotConfirm('${params.shotId}')">Delete shot</button>` : ''}
    </div>
  `;
}
function TasteRow(t, draft){
  const v = draft[t.key];
  let cells = '';
  for(let i=1;i<=5;i++){ cells += `<button class="taste-cell ${i<=v?'on':''}" onclick="A.setTaste('${t.key}',${i})"></button>`; }
  return `<div class="taste-row"><span class="tlabel bc">${t.label}</span><div class="taste-cells">${cells}</div></div>`;
}
function DrinkRatingRow(type, draft){
  const v = draft.starsByType[type.id] || 0;
  let pips = '';
  for(let i=1;i<=5;i++){ pips += `<button class="pip ${i<=v?'on':''}" onclick="A.setDrinkStar('${type.id}',${i})"></button>`; }
  return `<div class="drink-row">
    <div style="flex:1;min-width:0;">
      <div class="dname bc">${type.label}</div>
      <div class="dhint bsc">${type.hint}</div>
    </div>
    <div class="pip-row">${pips}</div>
  </div>`;
}
function HistoryShotRow(shot, showBean){
  const pips = DRINK_TYPES.map(t=>{
    const r = shot.ratings.find(x=>x.drinkType===t.id && x.stars>0);
    if(!r) return null;
    return `<span class="rate">${t.short} <span class="glyph">${'◆'.repeat(r.stars)}${'◇'.repeat(5-r.stars)}</span></span>`;
  }).filter(Boolean);
  // The bag's photo (left) and name (right-aligned under the recipe/date). Both are left out
  // in a single bag's own history, where every row would repeat the bag in the screen title.
  const bean = showBean ? findBean(shot.beanId) : null;
  return `<button class="hist-row${showBean ? ' with-photo' : ''}" onclick="A.openShotFromHistory('${shot.beanId}','${shot.id}')">
    ${showBean ? photoThumb(photoSrc(bean), 34, 44) : ''}
    <div class="hist-body">
    <div class="l1">
      <span class="num">${fmtNum(shot.doseGrams,1)} → ${fmtNum(shot.yieldGrams,1)}</span>
      <span class="ratio">${ratioLabel(shot)}</span>
      <span class="verdict">${extractionWording(shot.extractionBalance)}</span>
    </div>
    <div class="l2">
      <span>Grind ${escapeHtml(shot.grindSetting)}${rpmLabel(shot)} · ${shot.timeSeconds}s</span>
      <span class="when">${escapeHtml(shot.recipeName||'')} ${timestampLabel(shot.date)}</span>
    </div>
    <div class="l3">${pips.join('')}${bean ? `<span class="bean">${escapeHtml(bean.name)}</span>` : ''}</div>
    </div>
  </button>`;
}

/* ===================== Modal: Flavour wheel =====================
   Zoom wheel: the first ring shows the flavour families; tapping one zooms into its
   sub-categories, and those that have flavours zoom in once more. Tapping a flavour (or a
   sub-category without flavours) picks or unpicks it. The centre (or a swipe
   right) goes back. Picks go straight into the shot draft's flavorTags as plain names,
   like the chips, so backups and history need no change. Cancel restores the tags the
   sheet was opened with. */
// Family -> sub-category -> flavour. A sub-category given as a plain string has no
// flavours of its own and is picked directly (e.g. "Black Tea").
const FLAVOUR_WHEEL = [
  {n:'Floral', c:'#A9607F', k:['Black Tea', {n:'Floral', k:['Chamomile','Rose','Jasmine']}]},
  {n:'Fruity', c:'#B4472F', k:[
    {n:'Berry', k:['Blackberry','Raspberry','Blueberry','Strawberry']},
    {n:'Dried Fruit', k:['Raisin','Prune']},
    {n:'Other Fruit', k:['Coconut','Cherry','Pomegranate','Pineapple','Grape','Apple','Peach','Pear']},
    {n:'Citrus Fruit', k:['Grapefruit','Orange','Lemon','Lime']}]},
  {n:'Sour / Fermented', c:'#7F5482', k:[
    {n:'Sour', k:['Sour Aromatics','Acetic Acid','Butyric Acid','Isovaleric Acid','Citric Acid','Malic Acid']},
    {n:'Alcohol / Fermented', k:['Winey','Whiskey','Fermented','Overripe']}]},
  {n:'Green / Vegetative', c:'#5E7A3C', k:['Olive Oil','Raw',
    {n:'Green / Vegetative', k:['Under-ripe','Peapod','Fresh','Dark Green','Vegetative','Hay-like','Herb-like']}, 'Beany']},
  {n:'Other', c:'#56636B', k:[
    {n:'Papery / Musty', k:['Stale','Cardboard','Papery','Woody','Moldy / Damp','Musty / Dusty','Musty / Earthy','Animalic','Meaty / Brothy','Phenolic']},
    {n:'Chemical', k:['Bitter','Salty','Medicinal','Petroleum','Skunky','Rubber']}]},
  {n:'Roasted', c:'#6A5442', k:['Pipe Tobacco','Tobacco',
    {n:'Burnt', k:['Acrid','Ashy','Smoky','Brown, Roast']},
    {n:'Cereal', k:['Grain','Malt']}]},
  {n:'Spices', c:'#963B28', k:['Pungent','Pepper', {n:'Brown Spice', k:['Anise','Nutmeg','Cinnamon','Clove']}]},
  {n:'Nutty / Cocoa', c:'#7C4C2C', k:[{n:'Nutty', k:['Peanuts','Hazelnut','Almond']}, {n:'Cocoa', k:['Chocolate','Dark Chocolate']}]},
  {n:'Sweet', c:'#C68A2C', k:[{n:'Brown Sugar', k:['Molasses','Maple Syrup','Caramelized','Honey']}, 'Vanilla','Vanillin','Overall Sweet','Sweet Aromatics']}
];
// Every pickable name under a node (a family, a sub-category, or a plain string itself).
function wheelLeaves(node){ return typeof node==='string' ? [node] : node.k.flatMap(wheelLeaves); }
function wheelPt(c,r,a){ const t=(a-90)*Math.PI/180; return [c+r*Math.cos(t), c+r*Math.sin(t)]; }
function wheelArc(c,r0,r1,a0,a1){
  const L=(a1-a0)>180?1:0, [x0,y0]=wheelPt(c,r1,a0),[x1,y1]=wheelPt(c,r1,a1),[x2,y2]=wheelPt(c,r0,a1),[x3,y3]=wheelPt(c,r0,a0);
  return `M${x0} ${y0}A${r1} ${r1} 0 ${L} 1 ${x1} ${y1}L${x2} ${y2}A${r0} ${r0} 0 ${L} 0 ${x3} ${y3}Z`;
}
// Text along the slice's radius, flipped on the left half so it never reads upside down.
// Names with " / " go on two lines; the size shrinks until the longest line fits the ring.
function wheelLabel(c,r,a,txt,size,fill){
  const [x,y]=wheelPt(c,r,a), n=((a%360)+360)%360, rot = n<180 ? n-90 : n+90;
  const lines = txt.includes(' / ') ? txt.split(' / ').map((l,i,arr)=> i<arr.length-1 ? l+' /' : l) : [txt];
  const fs = Math.min(size, 84/(Math.max(...lines.map(l=>l.length))*0.55));
  const spans = lines.map((l,i)=>`<tspan x="${x}" dy="${i===0 ? -(lines.length-1)*0.55 : 1.1}em">${escapeHtml(l)}</tspan>`).join('');
  return `<text x="${x}" y="${y}" font-size="${fs.toFixed(1)}" fill="${fill}" text-anchor="middle" dominant-baseline="central" transform="rotate(${rot} ${x} ${y})">${spans}</text>`;
}
function wheelShade(hex,t){ const n=parseInt(hex.slice(1),16), m=v=>Math.round(v*(1-t)); return `rgb(${m(n>>16)},${m(n>>8&255)},${m(n&255)})`; }
const jsq = s => escapeHtml(s).replace(/'/g,"\\'");
function hasTag(draft,name){ return draft.flavorTags.some(f=>f.toLowerCase()===name.toLowerCase()); }
function recentFlavours(){
  const out=[];
  [...DB.shots].sort((a,b)=>new Date(b.date)-new Date(a.date)).forEach(s=>(s.flavorTags||[]).forEach(f=>{
    if(out.length<8 && !out.some(o=>o.toLowerCase()===f.toLowerCase())) out.push(f); }));
  return out;
}
function FlavourWheelSvg(params){
  const draft=params.draft, W=330, c=W/2, r0=62, r1=158, path=params.path;
  const fam = path.length ? FLAVOUR_WHEEL[path[0]] : null;
  const sub = path.length>1 ? fam.k[path[1]] : null;
  const node = sub || fam;
  const items = node ? node.k : FLAVOUR_WHEEL;
  const N=items.length, step=360/N;
  let s='';
  items.forEach((it,i)=>{
    const a0=i*step, a1=a0+step, mid=a0+step/2;
    const leaf = typeof it==='string';
    const name = leaf ? it : it.n;
    const on = leaf && hasTag(draft,it);
    const colour = fam ? fam.c : it.c;
    // Slices that open further are drawn in the full family colour, pickable ones darker.
    const fill = on ? 'var(--accent)' : (leaf ? wheelShade(colour,.38) : colour);
    const act = leaf ? `A.wheelToggle('${jsq(it)}')` : `A.wheelOpen(${i})`;
    s += `<path class="wslice" d="${wheelArc(c,r0,r1,a0+.3,a1-.3)}" fill="${fill}" onclick="${act}"/>`;
    s += wheelLabel(c,(r0+r1)/2+6,mid,(on?'✓ ':'')+name,N>8?12:13.5,on?'#000':'#F3E6D3');
    if(!leaf){
      const k = wheelLeaves(it).filter(n=>hasTag(draft,n)).length;
      if(k){ const [x,y]=wheelPt(c,r1-16,mid+Math.min(step*0.3,14)); s += `<circle cx="${x}" cy="${y}" r="9" fill="var(--accent)"/><text x="${x}" y="${y}" font-size="11" fill="#000" text-anchor="middle" dominant-baseline="central">${k}</text>`; }
    }
  });
  const centre = node
    ? `<g onclick="A.wheelBack()" style="cursor:pointer"><circle cx="${c}" cy="${c}" r="${r0-6}" fill="#000" stroke="${fam.c}" stroke-width="2"/>
        <text x="${c}" y="${c-14}" font-size="22" fill="var(--accent)" text-anchor="middle" dominant-baseline="central">‹</text>
        ${node.n.toUpperCase().split(' / ').map((l,i,arr)=>`<text x="${c}" y="${c+10+i*14}" font-size="${node.n.length>14?9.5:11}" fill="var(--ink)" text-anchor="middle" dominant-baseline="central" letter-spacing="1.2">${escapeHtml(l)}${i<arr.length-1?' /':''}</text>`).join('')}</g>`
    : `<circle cx="${c}" cy="${c}" r="${r0-6}" fill="#000" stroke="var(--hair)"/>
       <text x="${c}" y="${c-8}" font-size="11.5" fill="var(--ink-dim)" text-anchor="middle" letter-spacing="2">PICK A</text>
       <text x="${c}" y="${c+9}" font-size="11.5" fill="var(--ink-dim)" text-anchor="middle" letter-spacing="2">FAMILY</text>`;
  const crumb = node ? ['All', fam.n, sub && sub.n].filter(Boolean).map(escapeHtml).join(' › ') : 'Tap a family, then its flavours';
  const hint = !node ? 'Numbers show what you picked in a family'
    : items.some(x=>typeof x!=='string') && items.some(x=>typeof x==='string') ? 'Bright slices open · dark ones are picked directly'
    : 'Tap the centre or swipe right to go back';
  return `<div class="wheel-crumb">${crumb}</div>
    <svg class="flavour-wheel" id="flavour-wheel" viewBox="0 0 ${W} ${W}"><g class="${params.zoomed?'wzoom':''}">${s}</g>${centre}</svg>
    <div class="wheel-hint">${hint}</div>`;
}
function FlavourWheelResults(params){
  const draft=params.draft, t=(params.q||'').trim().toLowerCase();
  const chip = n=>`<button class="chip ${hasTag(draft,n)?'selected':''}" onclick="A.wheelToggle('${jsq(n)}')">${escapeHtml(n)}</button>`;
  const groups = FLAVOUR_WHEEL.map(f=>({n:f.n, hits:[...new Set(f.n.toLowerCase().includes(t) ? wheelLeaves(f)
      : f.k.flatMap(x=> typeof x==='string' ? (x.toLowerCase().includes(t)?[x]:[]) : x.n.toLowerCase().includes(t) ? x.k : x.k.filter(n=>n.toLowerCase().includes(t))))]})).filter(g=>g.hits.length);
  const custom = allFlavorNames().filter(n=>n.toLowerCase().includes(t) && !FLAVOUR_WHEEL.some(f=>wheelLeaves(f).some(k=>k.toLowerCase()===n.toLowerCase())));
  if(custom.length) groups.push({n:'Your tags', hits:custom});
  const exact = groups.some(g=>g.hits.some(n=>n.toLowerCase()===t));
  return groups.map(g=>`<div class="wheel-group">${escapeHtml(g.n)}</div><div class="chip-row">${g.hits.map(chip).join('')}</div>`).join('')
    + (exact ? '' : `<div class="chip-row" style="margin-top:14px;"><button class="chip dashed" onclick="A.wheelAddCustom()">+ Add “${escapeHtml(params.q.trim())}” as your own</button></div>`);
}
function FlavourWheelBody(params){ return (params.q||'').trim() ? FlavourWheelResults(params) : FlavourWheelSvg(params); }
function FlavourWheelModal(params){
  const draft=params.draft, recent=recentFlavours();
  return `<div class="sheet-nav">
      <button onclick="A.wheelCancel()">Cancel</button>
      <span class="title">Flavour wheel</span>
      <button class="save" onclick="A.closeModal()">Done</button>
    </div>
    <div class="dashed-field" style="margin-top:0;"><span class="dlabel">Find</span>
      <input type="search" id="wheel-q" value="${escapeHtml(params.q||'')}" placeholder="Search all flavours" style="color:var(--ink);" oninput="A.wheelSearch(this.value)"></div>
    ${recent.length ? `<div class="wheel-recent"><span class="k">Recent</span>${recent.map(n=>`<button class="chip ${hasTag(draft,n)?'selected':''}" onclick="A.wheelToggle('${jsq(n)}')">${escapeHtml(n)}</button>`).join('')}</div>` : ''}
    <div id="wheel-body">${FlavourWheelBody(params)}</div>
    <div class="wheel-tray"><div class="k">Picked · ${draft.flavorTags.length}</div>
      <div class="chip-row">${draft.flavorTags.length ? draft.flavorTags.map(n=>`<button class="chip selected" onclick="A.wheelToggle('${jsq(n)}')">${escapeHtml(n)} ×</button>`).join('') : '<span class="wheel-empty">Nothing picked yet</span>'}</div></div>`;
}

/* ===================== Screen: Bean Shelf (9B) ===================== */
function BeanShelfScreen(){
  const seg = UIState.shelfSeg;
  const rows = seg==='Active' ? activeBeans() : archivedBeans();
  return `${screenHeader('Shelf', rows.length + (seg==='Active'?' active':' finished'))}
    <div class="seg-row">
      <button class="seg-btn ${seg==='Active'?'on':''}" onclick="A.setShelfSeg('Active')">Active</button>
      <button class="seg-btn ${seg==='Finished'?'on':''}" onclick="A.setShelfSeg('Finished')">Finished</button>
    </div>
    <div style="margin-top:16px;border-top:1px solid var(--hair);">
      ${rows.map(b=>ShelfRow(b, seg)).join('')}
    </div>
    <button class="btn-ghost" onclick="A.openAddBean()">+ Shelve a new bag</button>
    ${rows.length===0 ? `<div class="empty-msg">${seg==='Active'?'No bags on the shelf yet.':'Nothing finished yet.'}</div>` : ''}
  `;
}
function ShelfRow(bean, seg){
  const days = daysOffRoast(bean);
  const shots = shotsForBean(bean.id);
  const avg = avgBeanRating(bean.id);
  const t1 = seg==='Active' ? `Day ${days}` : 'Finished';
  const t2 = `${shots.length} shot${shots.length===1?'':'s'}`;
  const t3 = avg!==null ? `${avg.toFixed(1)} avg` : '';
  return `<button class="shelf-row" style="width:100%;" onclick="A.openBagDetail('${bean.id}')">
    ${photoThumb(photoSrc(bean), 34, 44)}
    <div style="flex:1;min-width:0;">
      <div class="name">${escapeHtml(bean.name)}</div>
      <div class="sub">${escapeHtml(bean.roaster)}${bean.origin?` · ${escapeHtml(bean.origin)}`:''}</div>
      <div class="tags"><span>${t1}</span><span>${t2}</span>${t3?`<span class="acc">${t3}</span>`:''}</div>
    </div>
    <span class="chev">›</span>
  </button>`;
}

/* ===================== Screen: Bag Detail (9C) ===================== */
function BagDetailScreen(params){
  const bean = findBean(params.beanId);
  if(!bean) return `<div class="empty-msg">Bag not found.</div>`;
  const days = daysOffRoast(bean);
  const shots = shotsForBean(bean.id);
  const best = bestShot(bean.id);
  const avg = avgBeanRating(bean.id);
  const gramsLeft = gramsLeftFor(bean);
  return `
    ${detailHeader(bean.name, escapeHtml(bean.roaster)+' · day '+days)}
    <div style="display:flex;gap:12px;margin-top:14px;align-items:flex-start;">
      <div>
        ${photoThumb(photoSrc(bean), 64, 84, `A.pickPhotoForBean('${bean.id}')`)}
        <button class="bsc" style="color:var(--accent);font-size:9.5px;font-weight:600;letter-spacing:.1em;text-transform:uppercase;margin-top:5px;display:block;width:64px;text-align:center;" onclick="A.takePhotoForBean('${bean.id}')">${photoSrc(bean)?'Retake':'Camera'}</button>
      </div>
      <div style="flex:1;">
        <div class="bsc" style="font-weight:600;font-size:10.5px;letter-spacing:.18em;text-transform:uppercase;color:var(--ink-dim);">${[bean.origin,bean.roastLevel,bean.process].filter(Boolean).join(' · ')}</div>
        <div style="font-size:13.5px;color:var(--ink-dim);margin-top:4px;line-height:1.45;">Roasted ${fmtRoastDate(bean.roastDate)}.${bean.notes?' '+escapeHtml(bean.notes):''}${bean.price?` · ${escapeHtml(bean.price)}`:''}</div>
      </div>
    </div>
    <div class="finish-plate">
      <div class="plate-cell"><div class="pl">Shots</div><div class="pv">${shots.length}</div></div>
      <div class="plate-cell"><div class="pl">Avg rating</div><div class="pv">${avg!==null?avg.toFixed(1):'—'}</div></div>
      ${gramsLeft!==null ? `<div class="plate-cell"><div class="pl">Grams left</div><div class="pv">${gramsLeft}g</div></div>` : ''}
    </div>
    ${BeanRatingRow(bean)}
    ${best ? `<div style="border:1px solid var(--accent);padding:12px;margin-top:4px;">
        <div class="section-label" style="margin:0 0 6px;">Best shot so far</div>
        <div style="display:flex;align-items:baseline;gap:8px;">
          <span class="bc" style="font-weight:700;font-size:26px;">${fmtNum(best.doseGrams,1)} → ${fmtNum(best.yieldGrams,1)}</span>
          <span class="bc" style="font-weight:600;font-size:20px;color:var(--accent);">${ratioLabel(best)}</span>
        </div>
        <div style="margin-top:5px;" class="bsc">Grind ${escapeHtml(best.grindSetting)}${rpmLabel(best)} · ${best.timeSeconds}s${best.recipeName?` · ${escapeHtml(best.recipeName)}`:''}</div>
      </div>` : ''}
    <span class="section-label">Notes</span>
    <textarea data-autosize rows="1" class="dashed-note" placeholder="Tasting notes, observations…"
      oninput="A.setBeanNotes('${bean.id}',this.value)">${escapeHtml(bean.notes)}</textarea>
    ${shots.length ? `<span class="section-label">Shot log</span><div style="border-top:1px solid var(--hair);">${shots.slice(0,6).map(s=>HistoryShotRow(s)).join('')}</div>
      ${shots.length>6?`<button class="btn-ghost" onclick="A.openShotHistoryForBean('${bean.id}')">All ${shots.length} shots</button>`:''}` : ''}
    <button class="btn-primary" onclick="A.openLogShot('${bean.id}')">Log a shot</button>
    ${!bean.isArchived
      ? `<button class="btn-danger-outline" onclick="A.openFinishBean('${bean.id}')">Finish this bag</button>`
      : `<button class="btn-ghost" style="text-align:center;" onclick="A.unarchiveBean('${bean.id}')">Move back to shelf</button>`}
    <button class="btn-ghost" style="text-align:center;color:var(--ink-dim);" onclick="A.openEditBean('${bean.id}')">Edit bag details</button>
    <button class="btn-danger-outline" onclick="A.deleteBeanConfirm('${bean.id}')">Delete bag</button>
  `;
}
function BeanRatingRow(bean){
  const v = bean.rating || 0;
  let diamonds = '';
  for(let i=1;i<=5;i++){ diamonds += `<button class="pip ${i<=v?'on':''}" onclick="A.setBeanRating('${bean.id}',${i})"></button>`; }
  return `<div style="margin:16px 0;"><span class="section-label" style="margin:0 0 8px;">Rating</span><div class="pip-row">${diamonds}</div></div>`;
}

/* ===================== Modal: Finish Bag (9R) ===================== */
function FinishBeanModal(params){
  const bean = findBean(params.beanId);
  const d = params.draft;
  const shots = shotsForBean(bean.id);
  const best = bestShot(bean.id);
  const avg = avgBeanRating(bean.id);
  return `<div class="sheet-nav">
      <span onclick="A.closeModal()" style="color:var(--ink-dim);cursor:pointer;">Cancel</span>
      <span class="title">Finish bag</span>
      <span onclick="A.confirmFinishBean()" style="color:var(--accent);cursor:pointer;">Done</span>
    </div>
    <div class="bc" style="margin-top:18px;font-size:30px;font-weight:700;text-transform:uppercase;line-height:1.05;">${escapeHtml(bean.name)} is finished</div>
    <div style="margin-top:8px;font-size:15px;color:var(--ink-dim);line-height:1.5;">${shots.length} shot${shots.length===1?'':'s'} over ${daysOffRoast(bean)} days. It moves to the finished shelf and stays searchable.</div>
    <div class="finish-plate">
      <div class="plate-cell"><div class="pl">Shots</div><div class="pv">${shots.length}</div></div>
      <div class="plate-cell"><div class="pl">Best</div><div class="pv">${best?ratioLabel(best):'—'}</div></div>
      <div class="plate-cell fill"><div class="pl">Avg</div><div class="pv">${avg!==null?avg.toFixed(1):'—'}</div></div>
    </div>
    <span class="section-label">Rating</span>
    <div class="pip-row" style="margin-bottom:24px;">
      ${[1,2,3,4,5].map(i=>`<button class="pip" style="width:30px;height:30px;font-size:20px;${i<=d.rating?'background:var(--accent);border-color:var(--accent);':''}" onclick="A.setFinishDraftRating(${i})"></button>`).join('')}
    </div>
    <span class="section-label">Notes</span>
    <textarea data-autosize rows="3" class="dashed-note" placeholder="How did the bag turn out overall?"
      oninput="A.setDraftField('notes',this.value)">${escapeHtml(d.notes)}</textarea>
    <button class="btn-primary" onclick="A.confirmFinishBean()">Move to finished shelf</button>`;
}

/* ===================== Modal: Add / Edit Bean (9L) ===================== */
function emptyBeanDraft(){ return { name:'', roaster:'', origin:'', process:'', roastLevel:'', roastDate: todayISO(), notes:'', photoId:null, photoData:null, price:'', bagSizeGrams:250, addingProcess:false, newProcessText:'' }; }
function beanDraftFrom(bean){ return { name:bean.name, roaster:bean.roaster, origin:bean.origin, process:bean.process, roastLevel:bean.roastLevel||'', roastDate:bean.roastDate, notes:bean.notes, photoId:bean.photoId||null, photoData:bean.photoData||null, price:bean.price||'', bagSizeGrams:bean.bagSizeGrams||250, addingProcess:false, newProcessText:'',
  gramsLeft: gramsLeftFor(bean, bean.bagSizeGrams||250), gramsLeftTouched:false }; }
function AddEditBeanModal(params){
  const d = params.draft;
  const isEdit = !!params.beanId;
  regValidate('btn-save-bean', ()=> d.name.trim().length>0);
  const processNames = allProcessNames();
  const customProcessSet = new Set(DB.customProcessTags.map(t=>t.name.toLowerCase()));
  return sheetNav(isEdit?'Edit bag':'Add bag','Save','btn-save-bean',!!d.name.trim(),'A.saveBean()') + `
    <div class="finish-plate" style="margin-top:16px;">
      <div class="plate-cell" style="border-right:none;flex:none;width:100%;">
        <div class="pl">Bag name</div>
        <input type="text" value="${escapeHtml(d.name)}" placeholder="Untitled bag" style="font-family:'Barlow Condensed',sans-serif;font-size:26px;font-weight:700;color:var(--ink);width:100%;"
          oninput="A.setDraftField('name',this.value)">
      </div>
    </div>
    <div class="plate-grid-row" style="border:1px solid var(--hair);border-top:none;">
      <div class="field-plate"><div class="fl">Roaster</div><input type="text" value="${escapeHtml(d.roaster)}" placeholder="Roaster" oninput="A.setDraftField('roaster',this.value)"></div>
      <div class="field-plate"><div class="fl">Origin</div><input type="text" value="${escapeHtml(d.origin)}" placeholder="—" oninput="A.setDraftField('origin',this.value)"></div>
    </div>
    <div style="display:flex;gap:10px;margin-top:10px;">
      <div class="field-plate" style="flex:1;border:1px solid var(--hair);"><div class="fl">Roast date</div>
        <input type="date" value="${d.roastDate}" style="font-family:'Barlow Condensed',sans-serif;font-size:21px;font-weight:600;color:var(--accent);" oninput="A.setDraftField('roastDate',this.value)"></div>
      <div style="width:86px;flex:none;border:${photoSrc(d)?'none':'1px dashed var(--hair-strong)'};display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;overflow:hidden;cursor:pointer;" onclick="A.pickPhoto()">
        ${photoSrc(d)?`<img src="${photoSrc(d)}" style="width:100%;height:100%;object-fit:cover;">`:`<span class="bsc" style="font-size:10px;font-weight:600;letter-spacing:.16em;text-transform:uppercase;color:var(--ink-faint);">Photo</span>`}
      </div>
    </div>
    <button class="bsc" style="color:var(--accent);font-size:12px;font-weight:600;letter-spacing:.1em;text-transform:uppercase;margin-top:8px;display:block;" onclick="A.takePhoto()">Take photo of bag</button>
    <span class="section-label">Process</span>
    <div class="bsc" style="font-size:11px;color:var(--ink-faint);margin:-4px 0 6px;">Hold a custom process to remove it</div>
    <div class="chip-row">
      ${processNames.map(p=>{
        const isCustom = customProcessSet.has(p.toLowerCase());
        return `<button class="chip ${d.process===p?'selected':''}" onclick="A.setDraftFlag('process','${escapeHtml(p).replace(/'/g,"\\'")}')" ${isCustom?`data-longpress="A.confirmRemoveProcess('${escapeHtml(p).replace(/'/g,"\\'")}')"`:''}>${escapeHtml(p)}</button>`;
      }).join('')}
      ${d.process && !processNames.some(p=>p.toLowerCase()===d.process.toLowerCase()) ? `<button class="chip selected">${escapeHtml(d.process)}</button>` : ''}
      ${d.addingProcess
        ? `<div class="chip-input"><input type="text" autofocus value="${escapeHtml(d.newProcessText)}" placeholder="New process" oninput="A.setDraftField('newProcessText',this.value)" onkeydown="if(event.key==='Enter')A.commitNewProcess()"><button onclick="A.commitNewProcess()">✓</button></div>`
        : `<button class="chip dashed" onclick="A.setDraftFlag('addingProcess',true)">+ New process</button>`}
    </div>
    <span class="section-label">Roast level</span>
    <div class="chip-row">
      ${ROAST_LEVELS.map(r=>`<button class="chip ${d.roastLevel===r?'selected':''}" onclick="A.setDraftFlag('roastLevel','${r}')">${r}</button>`).join('')}
    </div>
    <div class="plate-grid-row" style="border:1px solid var(--hair);margin-top:10px;">
      <div class="field-plate"><div class="fl">Bag size (g)</div><input type="number" inputmode="numeric" value="${d.bagSizeGrams}" placeholder="250" style="font-family:'Barlow Condensed',sans-serif;font-size:21px;font-weight:600;color:var(--ink);" oninput="A.setBagSizeDraft(this.value)"></div>
      ${isEdit ? `<div class="field-plate"><div class="fl">Grams left</div><input id="grams-left-input" type="text" inputmode="decimal" value="${d.gramsLeft===null||d.gramsLeft===undefined?'':escapeHtml(String(d.gramsLeft))}" placeholder="—" style="font-family:'Barlow Condensed',sans-serif;font-size:21px;font-weight:600;color:var(--ink);" oninput="A.setGramsLeftDraft(this.value)"></div>` : ''}
    </div>
    <div class="dashed-field">
      <span class="dlabel">Price</span>
      <input type="text" value="${escapeHtml(d.price)}" placeholder="$18.00" style="color:var(--ink);" oninput="A.setDraftField('price',this.value)">
    </div>
    <span class="section-label">Bag notes</span>
    <textarea data-autosize rows="1" class="dashed-note" placeholder="Tasting notes on the bag…" oninput="A.setDraftField('notes',this.value)">${escapeHtml(d.notes)}</textarea>
    ${isEdit ? `<button class="btn-danger-outline" onclick="A.archiveBeanFromEdit()">Archive bean</button>` : ''}
  `;
}

/* ===================== Screen: Shot History (9D) ===================== */
function ShotHistoryScreen(params){
  const bean = params.beanId ? findBean(params.beanId) : null;
  const KEY = {espresso:'espresso', cortado:'cortado', cappuccino:'cappuccino'};
  let shots = bean ? shotsForBean(bean.id) : [...DB.shots].sort((a,b)=>new Date(b.date)-new Date(a.date));
  if(UIState.historyFilter!=='All'){
    shots = shots.filter(s=>s.ratings.some(r=>r.drinkType===UIState.historyFilter && r.stars>0));
  }
  if(UIState.historySort==='Rating'){
    shots = [...shots].sort((a,b)=>{
      const ta = a.ratings.reduce((m,r)=>Math.max(m,r.stars),0), tb = b.ratings.reduce((m,r)=>Math.max(m,r.stars),0);
      if(tb!==ta) return tb-ta;
      return new Date(b.date)-new Date(a.date);
    });
  } else if(UIState.historySort==='Ratio'){
    shots = [...shots].sort((a,b)=>ratio(a)-ratio(b));
  }
  const sortOpts = ['Recent','Rating','Ratio'];
  const filterOpts = [{id:'All',label:'All'},{id:'espresso',label:'Espresso'},{id:'cortado',label:'Cortado'},{id:'cappuccino',label:'Cappuccino'}];
  // historyPageSize is measured against the actual device screen (see adjustHistoryPageSize
  // in wireAll) so the list always fills exactly one screen's worth of rows and never needs
  // its own scrollbar — Previous/Next below just move between screens of results instead.
  const pageSize = UIState.historyPageSize || 8;
  const totalPages = Math.max(1, Math.ceil(shots.length / pageSize));
  if(UIState.historyPage > totalPages) UIState.historyPage = totalPages;
  if(UIState.historyPage < 1) UIState.historyPage = 1;
  const page = UIState.historyPage;
  const pageShots = shots.slice((page-1)*pageSize, page*pageSize);
  return `
    ${bean?detailHeader(bean.name,'','A.pop()'):screenHeader('History', shots.length+' shot'+(shots.length===1?'':'s'))}
    ${!bean ? `<div style="display:flex;justify-content:flex-end;margin-top:8px;">
      <button class="bsc" style="color:var(--accent);font-weight:600;font-size:11.5px;letter-spacing:.1em;text-transform:uppercase;" onclick="A.switchTab(0)">‹ Back to Dial in</button>
    </div>` : ''}
    <div class="pill-row" style="margin-top:12px;">
      <span class="plabel">Sort</span>
      ${sortOpts.map(s=>`<button class="pill ${UIState.historySort===s?'on':''}" onclick="A.setHistorySort('${s}')">${s}</button>`).join('')}
    </div>
    <div class="pill-row" style="margin-top:7px;">
      <span class="plabel">Drink</span>
      <div class="pill-scroll">
        ${filterOpts.map(f=>`<button class="pill scroll ${UIState.historyFilter===f.id?'on':''}" onclick="A.setHistoryFilter('${f.id}')">${f.label}</button>`).join('')}
      </div>
    </div>
    <div class="history-list-viewport" id="history-list-viewport" style="margin-top:14px;border-top:1px solid var(--hair);">
      ${shots.length===0 ? `<div class="empty-msg">No shots match. Pull one from the Dial tab.</div>` : pageShots.map(s=>HistoryShotRow(s, !bean)).join('')}
    </div>
    ${totalPages>1 ? `<div class="pager-bottom">
      <button class="btn-ghost pager-nav" ${page<=1?'disabled':''} onclick="A.setHistoryPage(${page-1})">‹ Previous</button>
      <span class="pager-count">${page} / ${totalPages}</span>
      <button class="btn-ghost pager-nav" ${page>=totalPages?'disabled':''} onclick="A.setHistoryPage(${page+1})">Next ›</button>
    </div>` : ''}
  `;
}

/* ===================== Screen: Recipes (9F / 9G / 9M) ===================== */
function sortedRecipes(){ return [...DB.recipes].sort((a,b)=>b.createdAt-a.createdAt); }
function RecipeRow(r){
  return `<button style="display:block;width:100%;text-align:left;padding:11px;border:1px solid var(--hair);margin-bottom:9px;background:none;flex:none;" onclick="A.openEditRecipe('${r.id}')">
          <div style="display:flex;align-items:baseline;gap:8px;">
            <span class="bc" style="font-size:21px;font-weight:600;text-transform:uppercase;line-height:1;">${escapeHtml(r.name)}</span>
          </div>
          ${r.notes?`<div style="margin-top:7px;font-size:13px;color:var(--ink-dim);">${escapeHtml(r.notes)}</div>`:''}
        </button>`;
}
function RecipesListScreen(){
  const recipes = sortedRecipes();
  const machine = DB.machines[0];
  // Page starts come from adjustRecipePages(), measured against this device's screen.
  let breaks = UIState.recipePageBreaks.filter(i=>i>0 && i<recipes.length);
  breaks = [0, ...breaks];
  const totalPages = breaks.length;
  if(UIState.recipePage > totalPages) UIState.recipePage = totalPages;
  if(UIState.recipePage < 1) UIState.recipePage = 1;
  const page = UIState.recipePage;
  const pageRecipes = recipes.slice(breaks[page-1], page<totalPages ? breaks[page] : recipes.length);
  return `${screenHeader('Recipes', machine?machine.name:'')}
    <div class="history-list-viewport" id="recipe-list-viewport" style="margin-top:14px;">
      ${recipes.length ? pageRecipes.map(RecipeRow).join('') : '<div class="empty-msg">No saved recipes yet.</div>'}
    </div>
    <button class="btn-ghost" style="flex:none;" onclick="A.openAddRecipe()">+ New recipe</button>
    ${totalPages>1 ? `<div class="pager-bottom">
      <button class="btn-ghost pager-nav" ${page<=1?'disabled':''} onclick="A.setRecipePage(${page-1})">‹ Previous</button>
      <span class="pager-count">${page} / ${totalPages}</span>
      <button class="btn-ghost pager-nav" ${page>=totalPages?'disabled':''} onclick="A.setRecipePage(${page+1})">Next ›</button>
    </div>` : ''}
  `;
}
function EditRecipeScreen(params){
  const r = findRecipe(params.recipeId);
  if(!r) return `<div class="empty-msg">Recipe not found.</div>`;
  const pressure = r.pressure!=null ? r.pressure : 9;
  const temperature = r.temperature!=null ? r.temperature : 93;
  const preInfusion = r.preInfusion!=null ? r.preInfusion : 6;
  const basket = r.basket!=null ? r.basket : 18;
  return `
    ${detailHeader('Edit recipe','')}
    <span class="section-label">Name</span>
    <textarea data-autosize rows="1" style="font-family:'Barlow Condensed',sans-serif;font-size:24px;font-weight:600;border-bottom:1px solid var(--hair);padding-bottom:9px;"
      oninput="A.setRecipeField('${r.id}','name',this.value)">${escapeHtml(r.name)}</textarea>
    <span class="section-label">Notes</span>
    <textarea data-autosize rows="1" class="dashed-note" placeholder="When to reach for this profile"
      oninput="A.setRecipeField('${r.id}','notes',this.value)">${escapeHtml(r.notes)}</textarea>
    <span class="section-label">Machine profile</span>
    <div class="row-list">
      ${stepperRow('Pressure (bar)', fmtNum(pressure), `A.bumpRecipeNum('${r.id}','pressure',-0.5,1,15)`, `A.bumpRecipeNum('${r.id}','pressure',0.5,1,15)`)}
      ${stepperRow('Temperature (°C)', fmtNum(temperature), `A.bumpRecipeNum('${r.id}','temperature',-1,80,100)`, `A.bumpRecipeNum('${r.id}','temperature',1,80,100)`)}
      ${stepperRow('Pre-infusion (s)', fmtNum(preInfusion), `A.bumpRecipeNum('${r.id}','preInfusion',-1,0,20)`, `A.bumpRecipeNum('${r.id}','preInfusion',1,0,20)`)}
      ${stepperRow('Basket (g)', fmtNum(basket), `A.bumpRecipeNum('${r.id}','basket',-1,7,30)`, `A.bumpRecipeNum('${r.id}','basket',1,7,30)`)}
    </div>
    <button class="btn-primary" onclick="A.doneEditRecipe()">Save recipe</button>
    <button class="btn-danger-outline" onclick="A.deleteRecipeConfirm('${r.id}')">Delete recipe</button>
  `;
}
function AddRecipeModal(params){
  const d = params.draft;
  regValidate('btn-add-recipe', ()=> d.name.trim().length>0);
  return sheetNav('New recipe','Save','btn-add-recipe',!!d.name.trim(),'A.saveNewRecipe()','Name it to save') + `
    <span class="section-label">Name</span>
    <textarea data-autosize rows="1" placeholder="Recipe name" style="font-family:'Barlow Condensed',sans-serif;font-size:24px;font-weight:600;border-bottom:1px solid var(--hair);padding-bottom:9px;"
      oninput="A.setDraftField('name',this.value)">${escapeHtml(d.name)}</textarea>
    <span class="section-label">Notes</span>
    <textarea data-autosize rows="1" class="dashed-note" placeholder="When to reach for this profile, what it does to the cup"
      oninput="A.setDraftField('notes',this.value)">${escapeHtml(d.notes)}</textarea>
    <span class="section-label">Machine profile</span>
    <div class="row-list">
      ${stepperRow('Pressure (bar)', fmtNum(d.pressure), "A.bumpDraftNum('pressure',-0.5,1,15)", "A.bumpDraftNum('pressure',0.5,1,15)")}
      ${stepperRow('Temperature (°C)', fmtNum(d.temperature), "A.bumpDraftNum('temperature',-1,80,100)", "A.bumpDraftNum('temperature',1,80,100)")}
      ${stepperRow('Pre-infusion (s)', fmtNum(d.preInfusion), "A.bumpDraftNum('preInfusion',-1,0,20)", "A.bumpDraftNum('preInfusion',1,0,20)")}
      ${stepperRow('Basket (g)', fmtNum(d.basket), "A.bumpDraftNum('basket',-1,7,30)", "A.bumpDraftNum('basket',1,7,30)")}
    </div>`;
}

/* ===================== Screen: Settings (9H / 9I / 9J / 9N / 9P / 9Q) ===================== */
function SettingsScreen(){
  const grinders = [...DB.grinders].sort((a,b)=>a.createdAt-b.createdAt);
  const machines = [...DB.machines].sort((a,b)=>a.createdAt-b.createdAt);
  return `${screenHeader('Setup', APP_VERSION)}
    <span class="section-label">Equipment</span>
    <div class="row-list">
      ${grinders.map(g=>`<button class="settings-row" onclick="A.openGrinderDetail('${g.id}')">
          <div style="flex:1;"><div class="stitle">${escapeHtml(g.name)}</div><div class="ssub">${escapeHtml(g.brand||'')}${g.brand?' · ':''}dial ${g.grindDialMin.toFixed(0)}–${g.grindDialMax.toFixed(0)}${g.isActive?' · active':''}</div></div>
          <span class="schev">›</span></button>`).join('')}
      ${machines.map(m=>`<button class="settings-row" onclick="A.openMachineDetail('${m.id}')">
          <div style="flex:1;"><div class="stitle">${escapeHtml(m.name)}</div><div class="ssub">${escapeHtml(m.brand||'')}</div></div>
          <span class="schev">›</span></button>`).join('')}
    </div>
    <div style="display:flex;gap:10px;margin-top:8px;">
      <button class="btn-ghost" style="flex:1;" onclick="A.openAddGrinder()">+ Add grinder</button>
      <button class="btn-ghost" style="flex:1;" onclick="A.openAddMachine()">+ Add machine</button>
    </div>
    <span class="section-label">Data</span>
    <div class="row-list">
      <button class="settings-row" onclick="A.exportBackup()"><div class="stitle" style="flex:1;">Export backup</div></button>
      <button class="settings-row" onclick="A.startImport()"><div class="stitle" style="flex:1;">Import backup</div></button>
      <button class="settings-row" onclick="A.eraseAllConfirm()"><div class="stitle danger" style="flex:1;">Erase all data</div></button>
    </div>
    <div style="padding:16px 0 0;font-size:12.5px;color:var(--ink-faint);line-height:1.5;">Everything lives on this device. Export before clearing browser data.</div>
    <span class="section-label">App</span>
    <div class="row-list">
      <button class="settings-row" onclick="A.forceRefreshApp()"><div class="stitle" style="flex:1;">Force refresh from GitHub</div></button>
    </div>
    <div style="padding:8px 0 0;font-size:12.5px;color:var(--ink-faint);line-height:1.5;">If the version above doesn't match what you just uploaded, use this — it clears everything this app has cached about itself (never your bags or shots) and reloads straight from GitHub.</div>
  `;
}
function GrinderDetailScreen(params){
  const g = findGrinder(params.grinderId);
  if(!g) return `<div class="empty-msg">Grinder not found.</div>`;
  const burrOpts = ['Conical','Flat'];
  const burr = g.burr || 'Conical';
  return `
    ${detailHeader(g.name, g.isActive?'Active':'', 'A.pop()', `A.saveGrinderAndBack('${g.id}')`)}
    <span class="section-label">Identity</span>
    <div class="row-list">
      <div class="row-item"><span class="rlabel">Name</span><input type="text" value="${escapeHtml(g.name)}" style="text-align:right;color:var(--accent);" oninput="A.setGrinderField('${g.id}','name',this.value)"></div>
      <div class="row-item"><span class="rlabel">Brand</span><input type="text" value="${escapeHtml(g.brand)}" style="text-align:right;color:var(--accent);" oninput="A.setGrinderField('${g.id}','brand',this.value)"></div>
    </div>
    <span class="section-label">Burr</span>
    <div class="chip-row">
      ${burrOpts.map(b=>`<button class="chip ${burr===b?'selected':''}" onclick="A.setGrinderChip('${g.id}','burr','${b}')">${b}</button>`).join('')}
    </div>
    <span class="section-label">RPM presets</span>
    <div class="chip-row">
      ${rpmPresets(g).map(r=>`<button class="chip" data-longpress="A.confirmRemoveRpm('${g.id}',${r})">${r}</button>`).join('')}
      ${UIState.addingRpm
        ? `<div class="chip-input"><input type="text" inputmode="numeric" autofocus value="${escapeHtml(UIState.newRpmText)}" placeholder="e.g. 900" oninput="A.setNewRpmText(this.value)" onkeydown="if(event.key==='Enter')A.commitRpmPreset('${g.id}')"><button onclick="A.commitRpmPreset('${g.id}')">✓</button></div>`
        : `<button class="chip dashed" onclick="A.startAddRpm()">+ Add</button>`}
    </div>
    <div class="bsc" style="font-size:11px;color:var(--ink-faint);margin-top:6px;">Hold a preset to remove it. Without presets, Log shot has no RPM field.</div>
    <span class="section-label">Dial range</span>
    <div class="row-list">
      ${stepperRow('Min', fmtNum(g.grindDialMin,1), `A.bumpGrinderRange('${g.id}','min',-0.5)`, `A.bumpGrinderRange('${g.id}','min',0.5)`)}
      ${stepperRow('Max', fmtNum(g.grindDialMax,1), `A.bumpGrinderRange('${g.id}','max',-0.5)`, `A.bumpGrinderRange('${g.id}','max',0.5)`)}
      ${stepperRow('Step', fmtNum(g.grindDialStep,1), `A.bumpGrinderRange('${g.id}','step',-0.1)`, `A.bumpGrinderRange('${g.id}','step',0.1)`)}
      <div class="row-item"><div style="flex:1;"><span class="rlabel" style="display:block;">Numbered dial</span><span class="ssub">Off gives a free-text grind field</span></div>
        <button class="toggle ${g.useDialForGrind?'on':''}" onclick="A.toggleGrinderDial('${g.id}')"><span class="knob"></span></button></div>
    </div>
    ${g.isActive
      ? `<div style="color:var(--accent);font-size:15px;margin:16px 0;">This is your active grinder.</div>`
      : `<button class="btn-primary" onclick="A.setActiveGrinder('${g.id}')">Make active</button>`}
    <button class="btn-danger-outline" onclick="A.deleteGrinderConfirm('${g.id}')">Delete grinder</button>
  `;
}
function MachineDetailScreen(params){
  const m = findMachine(params.machineId);
  if(!m) return `<div class="empty-msg">Machine not found.</div>`;
  const typeOpts = ['Pump','Lever','Air'];
  const type = m.type || 'Pump';
  const pressure = m.defaultPressure!=null ? m.defaultPressure : 9;
  const temperature = m.defaultTemperature!=null ? m.defaultTemperature : 93;
  const basket = m.basket!=null ? m.basket : 18;
  const recipeIds = m.recipeIds || [];
  const recipes = [...DB.recipes].sort((a,b)=>b.createdAt-a.createdAt);
  return `
    ${detailHeader(m.name, m.isActive?'Active':'', 'A.pop()', `A.saveMachineAndBack('${m.id}')`)}
    <span class="section-label">Identity</span>
    <div class="row-list">
      <div class="row-item"><span class="rlabel">Name</span><input type="text" value="${escapeHtml(m.name)}" style="text-align:right;color:var(--accent);" oninput="A.setMachineField('${m.id}','name',this.value)"></div>
      <div class="row-item"><span class="rlabel">Brand</span><input type="text" value="${escapeHtml(m.brand)}" style="text-align:right;color:var(--accent);" oninput="A.setMachineField('${m.id}','brand',this.value)"></div>
      <div class="row-item"><div style="flex:1;"><span class="rlabel" style="display:block;">Pressure gauge</span></div>
        <button class="toggle ${m.hasPressureGauge?'on':''}" onclick="A.toggleMachineGauge('${m.id}')"><span class="knob"></span></button></div>
    </div>
    <span class="section-label">Type</span>
    <div class="chip-row">
      ${typeOpts.map(t=>`<button class="chip ${type===t?'selected':''}" onclick="A.setMachineChip('${m.id}','type','${t}')">${t}</button>`).join('')}
    </div>
    <span class="section-label">Defaults</span>
    <div class="row-list">
      ${stepperRow('Pressure (bar)', fmtNum(pressure), `A.bumpMachineNum('${m.id}','defaultPressure',-0.5,1,15)`, `A.bumpMachineNum('${m.id}','defaultPressure',0.5,1,15)`)}
      ${stepperRow('Temperature (°C)', fmtNum(temperature), `A.bumpMachineNum('${m.id}','defaultTemperature',-1,80,100)`, `A.bumpMachineNum('${m.id}','defaultTemperature',1,80,100)`)}
      ${stepperRow('Basket (g)', fmtNum(basket), `A.bumpMachineNum('${m.id}','basket',-1,7,30)`, `A.bumpMachineNum('${m.id}','basket',1,7,30)`)}
    </div>
    <span class="section-label">Recipes on this machine</span>
    <div class="chip-row">
      ${recipes.map(r=>`<button class="chip ${recipeIds.includes(r.id)?'selected':''}" onclick="A.toggleMachineRecipe('${m.id}','${r.id}')">${escapeHtml(r.name)}</button>`).join('')}
      <button class="chip dashed" onclick="A.openAddRecipeForMachine('${m.id}')">+ Add recipe</button>
    </div>
    <button class="btn-danger-outline" style="margin-top:16px;" onclick="A.deleteMachineConfirm('${m.id}')">Delete machine</button>
  `;
}
function AddMachineModal(params){
  const d = params.draft;
  regValidate('btn-add-machine', ()=> d.name.trim().length>0);
  const typeOpts = ['Pump','Lever','Air'];
  return sheetNav('Add machine','Save','btn-add-machine',!!d.name.trim(),'A.saveNewMachine()') + `
    <span class="section-label">Machine</span>
    <textarea data-autosize rows="1" placeholder="Machine name" style="font-family:'Barlow Condensed',sans-serif;font-size:24px;font-weight:600;border-bottom:1px solid var(--hair);padding-bottom:9px;"
      oninput="A.setDraftField('name',this.value)">${escapeHtml(d.name)}</textarea>
    <span class="section-label">Brand</span>
    <textarea data-autosize rows="1" placeholder="optional" style="font-family:'Barlow Condensed',sans-serif;font-size:24px;font-weight:600;border-bottom:1px solid var(--hair);padding-bottom:9px;"
      oninput="A.setDraftField('brand',this.value)">${escapeHtml(d.brand)}</textarea>
    <span class="section-label">Type</span>
    <div class="chip-row">
      ${typeOpts.map(t=>`<button class="chip ${(d.type||'Pump')===t?'selected':''}" onclick="A.setDraftFlag('type','${t}')">${t}</button>`).join('')}
    </div>`;
}
function AddGrinderModal(params){
  const d = params.draft;
  regValidate('btn-add-grinder', ()=> d.name.trim().length>0);
  const burrOpts = ['Conical','Flat'];
  return sheetNav('Add grinder','Save','btn-add-grinder',!!d.name.trim(),'A.saveNewGrinder()') + `
    <span class="section-label">Grinder</span>
    <textarea data-autosize rows="1" placeholder="Grinder name" style="font-family:'Barlow Condensed',sans-serif;font-size:24px;font-weight:600;border-bottom:1px solid var(--hair);padding-bottom:9px;"
      oninput="A.setDraftField('name',this.value)">${escapeHtml(d.name)}</textarea>
    <span class="section-label">Brand</span>
    <textarea data-autosize rows="1" placeholder="optional" style="font-family:'Barlow Condensed',sans-serif;font-size:24px;font-weight:600;border-bottom:1px solid var(--hair);padding-bottom:9px;"
      oninput="A.setDraftField('brand',this.value)">${escapeHtml(d.brand)}</textarea>
    <span class="section-label">Burr</span>
    <div class="chip-row">
      ${burrOpts.map(b=>`<button class="chip ${(d.burr||'Conical')===b?'selected':''}" onclick="A.setDraftFlag('burr','${b}')">${b}</button>`).join('')}
    </div>`;
}

/* ===================== Actions dispatcher ===================== */
const A = {
  switchTab(i){ Nav.tab=i; Nav.stacks[i]=[]; render(); },
  pop(){ popStack(); },
  closeModal(){ closeModal(); },
  confirmYes(){ const cb = Nav.confirm && Nav.confirm.onConfirm; Nav.confirm=null; if(cb) cb(); else render(); },
  confirmNo(){ Nav.confirm=null; render(); },

  openOnboardingSetup(){ openModal('grinder-setup', {draft:{machineName:'',machineBrand:'',hasGauge:false,grinderName:'',grinderBrand:'',grindMinText:'0',grindMaxText:'10',grindStepText:'0.1'}}); },
  autofillOnboarding(){ const d=activeParams().draft; Object.assign(d,{machineName:'Kitchen Machine',machineBrand:'Breville Barista Pro',hasGauge:true,grinderName:'Everyday Grinder',grinderBrand:'Niche Zero',grindMinText:'0',grindMaxText:'10',grindStepText:'0.1'}); render(); },
  bumpOnboardDial(field, delta){
    const d = activeParams().draft;
    let v = parseFloat(d[field]); if(isNaN(v)) v=0;
    v = Math.round((v+delta)*10)/10;
    d[field] = String(v); render();
  },
  saveOnboarding(){
    const d = activeParams().draft;
    if(!d.machineName.trim() || !d.grinderName.trim()) return;
    const machine = {id:uid(), name:d.machineName.trim(), brand:d.machineBrand.trim(), hasPressureGauge:!!d.hasGauge, createdAt:Date.now()};
    let min=parseFloat(d.grindMinText), max=parseFloat(d.grindMaxText), step=parseFloat(d.grindStepText);
    if(isNaN(min)||isNaN(max)||min>=max){ min=0; max=10; }
    if(isNaN(step)||step<=0) step=0.1;
    const grinder = {id:uid(), name:d.grinderName.trim(), brand:d.grinderBrand.trim(), scaleDescription:'Stepped',
      useDialForGrind:true, grindDialMin:min, grindDialMax:max, grindDialStep:step, isActive:true, createdAt:Date.now()};
    DB.machines.push(machine); DB.grinders.push(grinder); save();
    Nav.modal = null; render();
  },

  setDraftField(key,val){ const p=activeParams(); if(p && p.draft) p.draft[key]=val; revalidateAll(); },
  setDraftFlag(key,val){ const p=activeParams(); if(p && p.draft){ p.draft[key]=val; render(); } },

  openAddBean(){ openModal('add-edit-bean', {beanId:null, draft: emptyBeanDraft()}); },
  openEditBean(beanId){ openModal('add-edit-bean', {beanId, draft: beanDraftFrom(findBean(beanId))}); },
  openBagDetail(beanId){ pushStack('bag-detail', {beanId}); },
  pickPhoto(){ requestPhoto(false, setDraftPhoto); },
  takePhoto(){ requestPhoto(true, setDraftPhoto); },
  setBagSizeDraft(v){
    const p = activeParams(); const d = p.draft;
    d.bagSizeGrams = v==='' ? '' : (parseFloat(v)||0);
    // Until "Grams left" is typed into, keep it following the bag size live (it's derived
    // from it), so the sheet always shows what will be saved.
    if(p.beanId && !d.gramsLeftTouched){
      d.gramsLeft = gramsLeftFor(findBean(p.beanId), d.bagSizeGrams||0);
      const el = document.getElementById('grams-left-input');
      if(el) el.value = d.gramsLeft===null ? '' : String(d.gramsLeft);
    }
    revalidateAll();
  },
  setGramsLeftDraft(v){ const d = activeParams().draft; d.gramsLeft = v; d.gramsLeftTouched = true; },
  clearDraftPhoto(){ const p=activeParams(); p.draft.photoId=null; p.draft.photoData=null; render(); },
  pickPhotoForBean(beanId){ requestPhoto(false, durl=>setBeanPhoto(beanId, durl)); },
  takePhotoForBean(beanId){ requestPhoto(true, durl=>setBeanPhoto(beanId, durl)); },
  saveBean(){
    const p = activeParams(); const d = p.draft;
    if(!d.name.trim()) return;
    if(p.beanId){
      const b = findBean(p.beanId);
      // A typed "Grams left" is saved as the offset from what bag size minus logged doses
      // gives (see gramsLeftFor), so later shots keep counting down from the corrected value.
      // Blank or invalid input leaves the existing correction untouched.
      const size = d.bagSizeGrams||0;
      let adjust = b.gramsLeftAdjust||0;
      if(d.gramsLeftTouched && size>0){
        const typed = parseFloat(String(d.gramsLeft).replace(',', '.'));
        if(!isNaN(typed) && typed>=0) adjust = Math.round((typed - (size - gramsUsed(b.id)))*10)/10;
      }
      b.gramsLeftAdjust = adjust;
      Object.assign(b, {name:d.name.trim(), roaster:d.roaster.trim(), origin:d.origin.trim(), process:d.process.trim(),
        roastLevel:d.roastLevel||'', roastDate:d.roastDate, notes:d.notes, photoId:d.photoId||null, photoData:d.photoData||null, price:(d.price||'').trim(), bagSizeGrams:d.bagSizeGrams||0});
    } else {
      DB.beans.push({id:uid(), name:d.name.trim(), roaster:d.roaster.trim(), origin:d.origin.trim(), process:d.process.trim(),
        roastLevel:d.roastLevel||'', roastDate:d.roastDate, notes:d.notes, isArchived:false, createdAt:Date.now(), photoId:d.photoId||null, photoData:d.photoData||null, price:(d.price||'').trim(), bagSizeGrams:d.bagSizeGrams||0});
    }
    save(); Nav.modal=null; render();
  },
  archiveBeanFromEdit(){ const p=activeParams(); if(p.beanId){ findBean(p.beanId).isArchived=true; save(); } Nav.modal=null; render(); },
  setBeanNotes(beanId,val){ const b=findBean(beanId); if(b){ b.notes=val; save(); } },
  openShotHistoryForBean(beanId){ pushStack('shot-history', {beanId}); },
  openFinishBean(beanId){ const b=findBean(beanId); openModal('finish-bean', {beanId, draft:{notes:b.notes, rating:b.rating||0}}); },
  setFinishDraftRating(val){ const d=activeParams().draft; d.rating = (d.rating===val)?0:val; render(); },
  confirmFinishBean(){
    const p = activeParams(); const b = findBean(p.beanId);
    b.notes = p.draft.notes; b.rating = p.draft.rating; b.isArchived = true;
    save(); Nav.modal = null; popStack();
  },
  setBeanRating(beanId,val){ const b=findBean(beanId); const cur=b.rating||0; b.rating=(cur===val)?0:val; save(); render(); },
  unarchiveBean(beanId){ findBean(beanId).isArchived=false; save(); render(); },
  deleteBeanConfirm(beanId){ confirmDialog('Delete this bag?','This permanently removes the bag and all its logged shots.','Delete',true, ()=>{
    DB.shots = DB.shots.filter(s=>s.beanId!==beanId); DB.beans = DB.beans.filter(b=>b.id!==beanId); save(); popStack();
  }); },

  openLogShot(beanId){ const bean=findBean(beanId); pushStack('log-shot', {beanId, shotId:null, draft:makeShotDraft(bean,null), step:1}); },
  openShotFromHistory(beanId, shotId){ const bean=findBean(beanId); const shot=findShot(shotId);
    Nav.tab = 0; Nav.stacks[0] = [];
    pushStack('log-shot', {beanId, shotId, draft: makeShotDraft(bean,shot), step:1}); },
  popShotFlow(){ popStack(); },
  gotoTasteStep(){ currentTop().params.step = 2; render(); },
  backToStep1(){ currentTop().params.step = 1; render(); },
  pickRecipeChip(recipeId){ const p=currentTop().params; const r=findRecipe(recipeId); if(!r) return;
    p.draft.recipeName = r.name; render(); },
  setTaste(key,val){ const d=currentTop().params.draft; d[key]=val; render(); },
  bumpExtraction(delta){ const d=currentTop().params.draft; d.extractionBalance=Math.max(1,Math.min(10,d.extractionBalance+delta)); render(); },
  toggleNextPlan(){
    const d=currentTop().params.draft, fl=d.fromLast; if(!fl) return;
    if(fl.applied){ Object.assign(d, fl.orig); fl.applied=false; }
    else { const last=findShot(fl.shotId); if(last) applyNextPlan(d,last); }
    render();
  },
  hideNextPlan(){ const d=currentTop().params.draft; if(d.fromLast) d.fromLast.hidden=true; render(); },
  saveShotAction(){
    const p = currentTop().params; const d = p.draft; const grinder = activeGrinder();
    const finalGrind = (grinder && grinder.useDialForGrind) ? d.grindValue.toFixed(1) : d.grindText;
    const ratings = Object.keys(d.starsByType).filter(k=>d.starsByType[k]>0).map(k=>({drinkType:k, stars:d.starsByType[k]}));
    const ng = String(d.nextGrind||'').trim().replace(',','.');
    const nextPlan = { nextGrind: ng==='' ? null : ((grinder && !grinder.useDialForGrind) || isNaN(parseFloat(ng)) ? ng : String(parseFloat(ng))),
      nextYield: parseNum(d.nextYield), nextTime: parseNum(d.nextTime)!=null ? Math.round(parseNum(d.nextTime)) : null,
      nextNote: (d.nextNote||'').trim() };
    if(p.shotId){
      const shot = findShot(p.shotId);
      Object.assign(shot, {doseGrams:d.dose, yieldGrams:d.yieldG, timeSeconds:Math.round(d.time), grindSetting:finalGrind, rpm:d.rpm!=null?d.rpm:null,
        recipeName:d.recipeName, freeNotes:d.notes, acidity:d.acidity, sweetness:d.sweetness, bitterness:d.bitterness,
        body:d.bodyIntensity, aftertaste:d.aftertaste, extractionBalance:d.extractionBalance, flavorTags:d.flavorTags, ratings}, nextPlan);
    } else {
      DB.shots.push({id:uid(), beanId:p.beanId, date:new Date().toISOString(), doseGrams:d.dose, yieldGrams:d.yieldG,
        timeSeconds:Math.round(d.time), grindSetting:finalGrind, rpm:d.rpm!=null?d.rpm:null, recipeName:d.recipeName, freeNotes:d.notes,
        acidity:d.acidity, sweetness:d.sweetness, bitterness:d.bitterness, body:d.bodyIntensity, aftertaste:d.aftertaste,
        extractionBalance:d.extractionBalance, flavorTags:d.flavorTags, ratings, ...nextPlan});
    }
    const t = (d.recipeName||'').trim();
    if(t && !DB.recipes.some(r=>r.name.toLowerCase()===t.toLowerCase())) DB.recipes.push({id:uid(),name:t,notes:'',createdAt:Date.now()});
    save(); popStack();
  },
  deleteShotConfirm(shotId){ confirmDialog('Delete this shot?','This cannot be undone.','Delete',true, ()=>{ DB.shots=DB.shots.filter(s=>s.id!==shotId); save(); popStack(); }); },
  setDrinkStar(typeId,val){ const d=currentTop().params.draft; const cur=d.starsByType[typeId]||0; d.starsByType[typeId]=(cur===val)?0:val; render(); },
  openFlavourWheel(){
    const d=currentTop().params.draft;
    openModal('flavour-wheel', {draft:d, before:[...d.flavorTags], path:[], q:'', zoomed:false});
  },
  wheelOpen(i){ const p=Nav.modal.params; p.path.push(i); p.zoomed=true; render(); p.zoomed=false; },
  wheelBack(){ const p=Nav.modal.params; if(!p.path.length) return; p.path.pop(); p.zoomed=true; render(); p.zoomed=false; },
  wheelToggle(name){
    const d=Nav.modal.params.draft; const i=d.flavorTags.findIndex(f=>f.toLowerCase()===name.toLowerCase());
    if(i>=0) d.flavorTags.splice(i,1); else d.flavorTags.push(name);
    const y=document.querySelector('.sheet') ? document.querySelector('.sheet').scrollTop : 0;
    render(); const sh=document.querySelector('.sheet'); if(sh) sh.scrollTop=y;
  },
  wheelSearch(v){ const p=Nav.modal.params; p.q=v; const b=document.getElementById('wheel-body'); if(b) b.innerHTML=FlavourWheelBody(p); },
  wheelAddCustom(){
    const p=Nav.modal.params, t=(p.q||'').trim(); if(!t) return;
    if(!allFlavorNames().some(n=>n.toLowerCase()===t.toLowerCase())){ DB.customFlavorTags.push({id:uid(),name:t,createdAt:Date.now()}); save(); }
    if(!hasTag(p.draft,t)) p.draft.flavorTags.push(t);
    p.q=''; render();
  },
  wheelCancel(){ const p=Nav.modal.params; p.draft.flavorTags.splice(0, p.draft.flavorTags.length, ...p.before); closeModal(); },
  toggleFlavor(name){ const d=currentTop().params.draft; const idx=d.flavorTags.findIndex(f=>f.toLowerCase()===name.toLowerCase());
    if(idx>=0) d.flavorTags.splice(idx,1); else d.flavorTags.push(name); render(); },
  commitNewFlavor(){
    const d = currentTop().params.draft;
    const t = (d.newFlavorText||'').trim(); d.newFlavorText=''; d.addingFlavor=false;
    if(t){ if(!allFlavorNames().some(n=>n.toLowerCase()===t.toLowerCase())){ DB.customFlavorTags.push({id:uid(),name:t,createdAt:Date.now()}); save(); }
      if(!d.flavorTags.some(f=>f.toLowerCase()===t.toLowerCase())) d.flavorTags.push(t); }
    render();
  },

  commitNewProcess(){
    const p = activeParams(); const d = p.draft;
    const t = (d.newProcessText||'').trim(); d.newProcessText=''; d.addingProcess=false;
    if(t){
      if(!allProcessNames().some(n=>n.toLowerCase()===t.toLowerCase())){ DB.customProcessTags.push({id:uid(),name:t,createdAt:Date.now()}); save(); }
      d.process = t;
    }
    render();
  },
  confirmRemoveProcess(name){
    confirmDialog('Remove this process?', '"'+name+'" will no longer appear as a quick option for new bags.', 'Remove', true, ()=>{
      DB.customProcessTags = DB.customProcessTags.filter(t=>t.name.toLowerCase()!==name.toLowerCase());
      save(); render();
    });
  },
  confirmRemoveFlavor(name){
    confirmDialog('Remove this flavour?', '"'+name+'" will no longer appear as a quick option.', 'Remove', true, ()=>{
      DB.customFlavorTags = DB.customFlavorTags.filter(t=>t.name.toLowerCase()!==name.toLowerCase());
      save(); render();
    });
  },
  bumpDraftNum(field, delta, min, max){
    const d = activeParams().draft;
    let v = (typeof d[field]==='number' ? d[field] : parseFloat(d[field])) || 0;
    v = Math.round((v+delta)*100)/100;
    if(typeof min==='number') v = Math.max(min,v);
    if(typeof max==='number') v = Math.min(max,v);
    d[field] = v; render();
  },
  editDragFieldValue(key){
    const cfg = Registry.dragFields[key]; if(!cfg) return;
    const fvalEl = document.getElementById('fval-'+key); if(!fvalEl) return;
    const current = cfg.get();
    const rect = fvalEl.getBoundingClientRect();
    const input = document.createElement('input');
    input.type = 'text';
    input.inputMode = 'decimal';
    input.pattern = '[0-9]*[.,]?[0-9]*';
    input.value = fmtNum(current, cfg.decimals).replace('.', ',');
    input.className = 'fval-edit';
    // Set width inline (beats the global input{width:100%} rule) so the field keeps
    // the exact footprint of the number it replaces instead of stretching to fill
    // the row — that stretch was what made it look like it "jumped" left.
    input.style.width = Math.max(rect.width, 44) + 'px';
    fvalEl.replaceWith(input);
    input.focus(); input.select();
    // Dose/yield/time are usage targets, not hardware limits — let a typed value
    // go outside the drag range. Grind stays clamped to the grinder's own dial range.
    const unrestricted = (key==='dose' || key==='yieldg' || key==='time');
    let done = false;
    const commit = ()=>{
      if(done) return; done = true;
      let v = parseFloat(String(input.value).replace(',', '.'));
      if(isNaN(v)) v = current;
      v = Number((Math.round(v/cfg.step)*cfg.step).toFixed(3));
      v = unrestricted ? Math.max(0, v) : Math.max(cfg.min, Math.min(cfg.max, v));
      cfg.set(v);
      render();
    };
    input.addEventListener('blur', commit);
    input.addEventListener('keydown', e=>{ if(e.key==='Enter'){ e.preventDefault(); input.blur(); } });
  },

  setShelfSeg(seg){ UIState.shelfSeg = seg; render(); },
  setHistorySort(s){ UIState.historySort = s; UIState.historyPage = 1; render(); },
  setHistoryFilter(f){ UIState.historyFilter = f; UIState.historyPage = 1; render(); },
  setHistoryPage(p){ UIState.historyPage = p; render(); },
  setRecipePage(p){ UIState.recipePage = p; render(); },

  openEditRecipe(recipeId){ pushStack('edit-recipe', {recipeId}); },
  openAddRecipe(){ openModal('add-recipe', {draft:{name:'',notes:'',pressure:9,temperature:93,preInfusion:6,basket:18}}); },
  doneEditRecipe(){ save(); popStack(); },
  setRecipeField(id,field,val){ const r=findRecipe(id); if(r) r[field]=val; },
  bumpRecipeNum(id,field,delta,min,max){
    const r = findRecipe(id); if(!r) return;
    let v = (r[field]!=null ? r[field] : 0) + delta; v = Math.round(v*10)/10;
    if(typeof min==='number') v = Math.max(min,v);
    if(typeof max==='number') v = Math.min(max,v);
    r[field] = v; save(); render();
  },
  deleteRecipeConfirm(id){ confirmDialog('Delete this recipe?','This removes it from your saved recipes and the quick-select list.','Delete',true, ()=>{ DB.recipes=DB.recipes.filter(r=>r.id!==id); save(); popStack(); }); },
  saveNewRecipe(){ const p=activeParams(); const d=p.draft; if(!d.name.trim()) return;
    const recipe = {id:uid(),name:d.name.trim(),notes:d.notes,createdAt:Date.now(),
      pressure:d.pressure!=null?d.pressure:9, temperature:d.temperature!=null?d.temperature:93, preInfusion:d.preInfusion!=null?d.preInfusion:6, basket:d.basket!=null?d.basket:18};
    DB.recipes.push(recipe);
    UIState.recipePage = 1;   // newest first, so the new recipe is at the top of page 1
    if(p.forMachineId){ const m=findMachine(p.forMachineId); if(m){ if(!m.recipeIds) m.recipeIds=[]; m.recipeIds.push(recipe.id); } }
    save(); Nav.modal=null; render(); },

  openGrinderDetail(id){ UIState.addingRpm=false; UIState.newRpmText=''; pushStack('grinder-detail', {grinderId:id}); },
  startAddRpm(){ UIState.addingRpm=true; UIState.newRpmText=''; render(); },
  setNewRpmText(v){ UIState.newRpmText=v; },
  commitRpmPreset(id){
    const g=findGrinder(id); if(!g) return;
    const v=Math.round(parseFloat(String(UIState.newRpmText).replace(',','.')));
    UIState.addingRpm=false; UIState.newRpmText='';
    if(v>0){ if(!Array.isArray(g.rpmPresets)) g.rpmPresets=[]; if(!g.rpmPresets.includes(v)) g.rpmPresets.push(v); save(); }
    render();
  },
  confirmRemoveRpm(id, rpm){
    confirmDialog('Remove this RPM preset?', rpm+' rpm will no longer be offered on Log shot. Shots already logged keep it.', 'Remove', true, ()=>{
      const g=findGrinder(id); if(g && Array.isArray(g.rpmPresets)) g.rpmPresets=g.rpmPresets.filter(r=>r!==rpm);
      save(); render();
    });
  },
  stepRpm(dir){
    const d=currentTop().params.draft; const presets=rpmPresets(activeGrinder()); if(!presets.length) return;
    const v=d.rpm;
    // From a typed value that isn't a preset, step to the nearest preset in that direction.
    const next = v==null ? presets[0] : dir>0 ? presets.find(r=>r>v) : [...presets].reverse().find(r=>r<v);
    if(next!=null){ d.rpm=next; render(); }
  },
  editRpm(){
    const d=currentTop().params.draft;
    const el=document.getElementById('rpm-val'); if(!el) return;
    const rect=el.getBoundingClientRect();
    const input=document.createElement('input');
    input.type='text'; input.inputMode='numeric'; input.className='fval-edit';
    input.value = d.rpm!=null ? String(d.rpm) : '';
    input.style.width=Math.max(rect.width,56)+'px';
    el.replaceWith(input); input.focus(); input.select();
    let done=false;
    const commit=()=>{ if(done) return; done=true;
      const t=input.value.trim();
      if(t===''){ d.rpm = rpmPresets(activeGrinder()).length ? d.rpm : null; }
      else { const v=Math.round(parseFloat(t.replace(',','.'))); if(v>0) d.rpm=v; }
      render(); };
    input.addEventListener('blur', commit);
    input.addEventListener('keydown', e=>{ if(e.key==='Enter'){ e.preventDefault(); input.blur(); } });
  },
  openMachineDetail(id){ pushStack('machine-detail', {machineId:id}); },
  openAddGrinder(){ openModal('add-grinder', {draft:{name:'',brand:'',burr:'Conical'}}); },
  openAddMachine(){ openModal('add-machine', {draft:{name:'',brand:'',type:'Pump'}}); },
  setGrinderField(id,field,val){ const g=findGrinder(id); if(g){ g[field]=val; save(); } },
  setGrinderChip(id,field,val){ const g=findGrinder(id); if(g){ g[field]=val; save(); render(); } },
  bumpGrinderRange(id,field,delta){
    const g=findGrinder(id); if(!g) return;
    const key = field==='min'?'grindDialMin':field==='max'?'grindDialMax':'grindDialStep';
    let v = Math.round((g[key]+delta)*10)/10;
    // Keep min below max (at least one step apart) and the step no wider than the range;
    // min >= max used to make the grind ruler divide by zero (NaN position).
    if(field==='min') v = Math.min(v, Math.round((g.grindDialMax - g.grindDialStep)*10)/10);
    if(field==='max') v = Math.max(v, Math.round((g.grindDialMin + g.grindDialStep)*10)/10);
    if(field==='step') v = Math.max(0.1, Math.min(v, Math.round((g.grindDialMax - g.grindDialMin)*10)/10));
    g[key]=v; save(); render();
  },
  toggleGrinderDial(id){ const g=findGrinder(id); if(g){ g.useDialForGrind=!g.useDialForGrind; save(); render(); } },
  setActiveGrinder(id){ DB.grinders.forEach(g=>{ g.isActive = (g.id===id); }); save(); render(); },
  deleteGrinderConfirm(id){ confirmDialog('Delete this grinder?','','Delete',true, ()=>{ DB.grinders=DB.grinders.filter(g=>g.id!==id); save(); popStack(); }); },
  saveGrinderAndBack(id){ save(); toast('Grinder saved'); popStack(); },
  setMachineField(id,field,val){ const m=findMachine(id); if(m){ m[field]=val; save(); } },
  setMachineChip(id,field,val){ const m=findMachine(id); if(m){ m[field]=val; save(); render(); } },
  toggleMachineGauge(id){ const m=findMachine(id); if(m){ m.hasPressureGauge=!m.hasPressureGauge; save(); render(); } },
  bumpMachineNum(id,field,delta,min,max){
    const m = findMachine(id); if(!m) return;
    let v = (m[field]!=null ? m[field] : 0) + delta; v = Math.round(v*10)/10;
    if(typeof min==='number') v = Math.max(min,v);
    if(typeof max==='number') v = Math.min(max,v);
    m[field] = v; save(); render();
  },
  toggleMachineRecipe(machineId,recipeId){
    const m = findMachine(machineId); if(!m) return;
    if(!m.recipeIds) m.recipeIds = [];
    const idx = m.recipeIds.indexOf(recipeId);
    if(idx>=0) m.recipeIds.splice(idx,1); else m.recipeIds.push(recipeId);
    save(); render();
  },
  openAddRecipeForMachine(machineId){ openModal('add-recipe', {draft:{name:'',notes:'',pressure:9,temperature:93,preInfusion:6,basket:18}, forMachineId:machineId}); },
  deleteMachineConfirm(id){ confirmDialog('Delete this machine?','','Delete',true, ()=>{ DB.machines=DB.machines.filter(m=>m.id!==id); save(); popStack(); }); },
  saveMachineAndBack(id){ save(); toast('Machine saved'); popStack(); },
  saveNewMachine(){ const d=activeParams().draft; if(!d.name.trim()) return; DB.machines.push({id:uid(),name:d.name.trim(),brand:d.brand.trim(),hasPressureGauge:false,type:d.type||'Pump',basket:18,defaultPressure:9,defaultTemperature:93,recipeIds:[],createdAt:Date.now()}); save(); Nav.modal=null; render(); },
  saveNewGrinder(){ const d=activeParams().draft; if(!d.name.trim()) return; const makeActive = DB.grinders.length===0;
    DB.grinders.push({id:uid(),name:d.name.trim(),brand:d.brand.trim(),scaleDescription:'Stepped',useDialForGrind:true,grindDialMin:0,grindDialMax:10,grindDialStep:0.1,burr:d.burr||'Conical',isActive:makeActive,createdAt:Date.now()});
    save(); Nav.modal=null; render(); },

  exportBackup(){
    // Same backup format as before: each bag's photo goes inline as photoData, so these
    // files still import into older versions of the app (and older backups into this one).
    const missing = DB.beans.filter(b=>b.photoId && !PhotoCache.has(b.photoId)).length;
    if(missing && !confirm(`${missing} bag photo${missing===1?'':'s'} couldn't be loaded and won't be in this backup. Export anyway?`)) return;
    const beans = DB.beans.map(b=>{ const c = Object.assign({}, b, {photoData: photoSrc(b)}); delete c.photoId; return c; });
    const bundle = { exportedAt:new Date().toISOString(), beans, shots:DB.shots, recipes:DB.recipes,
      machines:DB.machines, grinders:DB.grinders, customFlavorTags: DB.customFlavorTags.map(t=>t.name),
      customProcessTags: DB.customProcessTags.map(t=>t.name) };
    const blob = new Blob([JSON.stringify(bundle,null,2)], {type:'application/json'});
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const stamp = new Date().toISOString().slice(0,16).replace(/[:T]/g,'-');
    a.href=url; a.download=`Portafilter-Backup-${stamp}.json`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(()=>URL.revokeObjectURL(url), 4000);
    toast('Backup downloaded'); render();
  },
  startImport(){ const inp=document.getElementById('fileInputImport'); inp.value=''; inp.click(); },
  eraseAllConfirm(){ confirmDialog('Erase all data?','Every bag, shot and recipe on this device. Export a backup first if you want it back.','Erase',true, ()=>{
    SaveBlocked = false; DB = defaultDB(); save(); Nav = {tab:0, stacks:[[],[],[],[],[]], modal:null, confirm:null, toast:null}; render();
    PhotoCache.clear();
    if(PhotoStoreOK) PhotoStore.clear().catch(err=>console.error('Clearing photos failed:', err));
  }); },
  forceRefreshApp(){ confirmDialog('Force refresh?','Clears everything this app has cached about its own code (not your bags or shots) and reloads fresh from GitHub.','Refresh',false, async ()=>{
    try{
      if('serviceWorker' in navigator){
        const regs = await navigator.serviceWorker.getRegistrations();
        await Promise.all(regs.map(r=>r.unregister()));
      }
      if('caches' in window){
        const keys = await caches.keys();
        await Promise.all(keys.map(k=>caches.delete(k)));
      }
    }catch(err){ console.error('force refresh cleanup failed:', err); }
    // Bust any lingering HTTP-level cache on the reload itself too, on top of clearing
    // the service worker and its Cache Storage above.
    location.href = location.pathname + '?refreshed=' + Date.now();
  }); },
};
window.A = A;

/* ---------- Photo picker wiring (static elements outside #app) ---------- */
let PendingPhotoCallback = null;
function requestPhoto(useCamera, callback){
  PendingPhotoCallback = callback;
  const inp = document.getElementById(useCamera?'fileInputCamera':'fileInputPhoto');
  inp.value=''; inp.click();
}
// Photo picked in the add/edit-bag sheet: stored right away, the sheet's draft only keeps
// the id. If the sheet is then cancelled, initPhotos() removes the unused photo next launch.
async function setDraftPhoto(durl){
  const ref = await storePhoto(durl);
  const p = activeParams();
  if(p && p.draft){ p.draft.photoId = ref.photoId; p.draft.photoData = ref.photoData; }
  render();
}
async function setBeanPhoto(beanId, durl){
  const ref = await storePhoto(durl);
  const b = findBean(beanId); if(!b) return;
  b.photoId = ref.photoId; b.photoData = ref.photoData;
  save(); render();
}
function initStaticInputs(){
  async function handlePhoto(e){
    const f = e.target.files[0]; if(!f) return;
    try{ const durl = await fileToCompressedDataURL(f); if(PendingPhotoCallback) await PendingPhotoCallback(durl); }
    catch(err){ console.error(err); }
  }
  document.getElementById('fileInputPhoto').addEventListener('change', handlePhoto);
  document.getElementById('fileInputCamera').addEventListener('change', handlePhoto);
  document.getElementById('fileInputImport').addEventListener('change', async e=>{
    const f = e.target.files[0]; if(!f) return;
    try{
      const text = await f.text();
      const bundle = JSON.parse(text);
      confirmDialog('Replace all current data with this backup?', "This can't be undone.", 'Replace', true, ()=>performImport(bundle));
    }catch(err){ alert('Could not read backup file: '+err.message); }
  });
}
async function performImport(bundle){
  try{
    const mapTags = arr => (arr||[]).map(n => typeof n==='string' ? {id:uid(),name:n,createdAt:Date.now()} : n);
    // Merged onto defaultDB() (same as loadDB() does on every normal page load) so any
    // field the imported bundle doesn't carry — including ones added after that backup
    // was made — still exists as a valid empty value instead of being left undefined.
    // A missing field here (this was customProcessTags) throws the first time a screen
    // reads it, which aborts render() mid-way and leaves Nav.modal pointing at a modal
    // that will throw again on every future render — so nothing else can open either,
    // including "Add bag" and "Erase all data" — until a reload rebuilds Nav from scratch.
    DB = Object.assign(defaultDB(), {
      beans: bundle.beans||[], shots: bundle.shots||[], recipes: bundle.recipes||[],
      machines: bundle.machines||[], grinders: bundle.grinders||[],
      customFlavorTags: mapTags(bundle.customFlavorTags),
      customProcessTags: mapTags(bundle.customProcessTags)
    });
    // Backups carry photos inline; move them into PhotoStore before saving, or a backup
    // with many photos would overflow localStorage exactly like before.
    if(PhotoStoreOK){ try{ await moveInlinePhotosToStore(); }catch(err){ console.error('Moving imported photos failed:', err); } }
    SaveBlocked = false;
    save();
    Nav = {tab:0, stacks:[[],[],[],[],[]], modal:null, confirm:null, toast:null};
    toast('Backup restored');
    render();
  }catch(err){ alert('Could not restore backup: '+err.message); }
}

/* ---------- Swipe back from the left edge ----------
   iOS-style back gesture on every screen that has a back button (.link-back in its header):
   start a drag at the left screen edge and the screen follows the finger; let go past about
   a third of the width, or with a quick flick, and it slides off and that back button is
   clicked, so the gesture always does exactly what tapping back does (log shot step 2 → step
   1, a pushed screen → the one before). A short or slow drag springs back. Home-screen web
   apps don't get the system swipe-back, since the app's screens aren't browser history. */
const SWIPE_EDGE_PX = 20;
function initWheelSwipe(){
  let x0=null, y0=0;
  document.addEventListener('touchstart', e=>{
    x0 = (Nav.modal && Nav.modal.screen==='flavour-wheel' && Nav.modal.params.path.length && e.target.closest && e.target.closest('#wheel-body')) ? e.touches[0].clientX : null;
    y0 = e.touches[0].clientY;
  }, {passive:true});
  document.addEventListener('touchend', e=>{
    if(x0===null) return; const t=e.changedTouches[0];
    if(t.clientX-x0>70 && Math.abs(t.clientY-y0)<50) A.wheelBack();
    x0=null;
  });
}
function initSwipeBack(){
  let s = null;
  document.addEventListener('touchstart', e=>{
    s = null;
    if(e.touches.length!==1 || Nav.modal || Nav.confirm) return;
    const t = e.touches[0];
    if(t.clientX > SWIPE_EDGE_PX) return;
    // Starting on a grind/dose/yield/time control drags that control instead.
    if(e.target && e.target.closest && e.target.closest('[id^="drag-"]')) return;
    const screen = document.querySelector('#app > .screen');
    const back = screen && screen.querySelector('.link-back');
    if(!back) return;
    s = {x0:t.clientX, y0:t.clientY, t0:Date.now(), dx:0, screen, back, active:false};
  }, {passive:true});
  document.addEventListener('touchmove', e=>{
    if(!s) return;
    const t = e.touches[0];
    const dx = t.clientX - s.x0, dy = t.clientY - s.y0;
    if(!s.active){
      if(Math.abs(dy) > 10 && Math.abs(dy) > dx){ s = null; return; }   // vertical scroll, not a swipe
      if(dx < 8) return;
      s.active = true;
      s.screen.style.transition = 'none';
      s.screen.style.willChange = 'transform';
    }
    e.preventDefault();   // keep the page from scrolling while it's being dragged sideways
    s.dx = Math.max(0, dx);
    s.screen.style.transform = 'translateX(' + s.dx + 'px)';
  }, {passive:false});
  const end = ()=>{
    const st = s; s = null;
    if(!st || !st.active) return;
    const w = window.innerWidth;
    const speed = st.dx / Math.max(1, Date.now() - st.t0);   // px per ms
    const goBack = st.dx > w*0.33 || (speed > 0.5 && st.dx > 40);
    st.screen.style.transition = 'transform .2s ease-out';
    st.screen.style.transform = 'translateX(' + (goBack ? w : 0) + 'px)';
    setTimeout(()=>{
      if(goBack) st.back.click();
      // The back action re-renders a fresh screen; if this one is somehow still on the page
      // (or the swipe was cancelled), put it back where it belongs.
      if(st.screen.isConnected){ st.screen.style.transition = ''; st.screen.style.transform = ''; st.screen.style.willChange = ''; }
    }, 200);
  };
  document.addEventListener('touchend', end);
  document.addEventListener('touchcancel', end);
}

/* ---------- Init ---------- */
async function initApp(){
  initStaticInputs();
  initSwipeBack();
  initWheelSwipe();
  // Photos are set up before the first render, so thumbnails don't pop in and old inline
  // photos are moved out of localStorage before anything else tries to save. Safari has
  // been known to leave indexedDB.open() hanging, so don't wait on it forever.
  let rendered = false;
  const photosReady = initPhotos().then(()=>{ if(rendered) render(); });
  await Promise.race([photosReady, new Promise(r=>setTimeout(r, 4000))]);
  rendered = true;
  render();
  if('serviceWorker' in navigator){ navigator.serviceWorker.register('sw.js').catch(()=>{}); }
}
document.addEventListener('DOMContentLoaded', initApp);
