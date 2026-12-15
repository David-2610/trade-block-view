/* ================= locked preview removed (unlocked, crystal clear) ================= */
const OB_LOCK = false;
function oblPerDay() { return ''; }
function obLockNote() {}
const OB_FIND_BAND = 38;                   // the row above the stage that holds the field (computeScale keeps it clear)
const FIND = { root: null, inp: null, box: null, open: false, q: '', items: [], at: -1, pv: null, prev: null, wait: 0, pt: 0 };
const OB_MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');

function obFindMount() {
  if (FIND.root || OB_PEEK) return;
  const host = document.getElementById("obFindHost") || document.body;
  const r = FIND.root = el('div', '', host); r.id = 'obFind';
  r.innerHTML = '<div class="obf-f"><svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="8.6" cy="8.6" r="5.6"/><path d="M12.8 12.8L17 17"/></svg>' +
    '<input type="search" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="obFindList" aria-label="Search stocks" autocomplete="off" autocapitalize="characters" spellcheck="false">' +
    `<kbd aria-hidden="true">${OB_MAC ? '⌘K' : 'Ctrl K'}</kbd></div><div class="obf-l" id="obFindList" role="listbox" aria-label="Stocks" hidden></div>`;
  const inp = FIND.inp = r.querySelector('input'), box = FIND.box = r.querySelector('.obf-l');
  // a click into the field selects its text, so typing replaces the last search (the click's own mouseup would undo it)
  let fresh = false;
  inp.addEventListener('pointerdown', () => { fresh = document.activeElement !== inp; });
  inp.addEventListener('mouseup', e => { if (fresh) { fresh = false; e.preventDefault(); } });
  inp.addEventListener('focus', () => { obFindShow(); inp.select(); });
  inp.addEventListener('input', () => { FIND.q = inp.value; obFindRender(); box.scrollTop = 0; });
  inp.addEventListener('keydown', e => {
    e.stopPropagation();                   // the page's own keys stay out of the field (R replays the build, Esc unpins)
    const k = e.key, n = FIND.items.length;
    if ((e.metaKey || e.ctrlKey) && /^[kf]$/i.test(k)) { e.preventDefault(); inp.select(); return; }
    if (k === 'ArrowDown' || k === 'ArrowUp' || k === 'PageDown' || k === 'PageUp') {
      e.preventDefault(); if (!FIND.open) obFindShow(); if (!n) return;
      const d = k === 'ArrowDown' ? 1 : k === 'ArrowUp' ? -1 : k === 'PageDown' ? 8 : -8;
      obFindMove(FIND.at < 0 ? (d > 0 ? 0 : n - 1) : clamp(FIND.at + d, 0, n - 1), true);
    } else if (k === 'Enter') { e.preventDefault(); if (FIND.at >= 0) obFindPick(FIND.at); }
    else if (k === 'Escape') { e.preventDefault(); obFindClose(); inp.blur(); }
    else if (k === 'Tab') obFindClose();
  });
  // the list: the mouse chooses (and lights) a row, a click or tap opens it; pressing a row keeps the keyboard in the field
  box.addEventListener('scroll', () => {
    if (!FIND.open || FIND.items.length <= 50) return;
    const start = Math.max(0, Math.floor(box.scrollTop / 34) - 10);
    if (Math.abs(start - FIND.start) >= 6) box.innerHTML = obFindRows(box.scrollTop);
  }, { passive: true });
  box.addEventListener('pointerdown', e => { if (e.target.closest('.obf-r')) e.preventDefault(); });
  box.addEventListener('pointermove', e => { const row = e.pointerType === 'mouse' && e.target.closest('.obf-r'); if (row && +row.dataset.i !== FIND.at) obFindMove(+row.dataset.i, false); });
  box.addEventListener('click', e => { const row = e.target.closest('.obf-r'); if (row) obFindPick(+row.dataset.i, e); });
  // it closes like every floating layer: a press outside it, a resize, the frame losing focus. A tablet's on-screen
  // keyboard only changes the height: the list stays open (the re-render keeps it)
  let lw = window.innerWidth;
  document.addEventListener('pointerdown', e => { if (FIND.open && !r.contains(e.target)) obFindClose(); }, true);
  window.addEventListener('resize', () => { if (window.innerWidth !== lw) { lw = window.innerWidth; obFindClose(); } });
  window.addEventListener('blur', () => { if (FIND.open) { obFindClose(); inp.blur(); } });
}
// where it sits: above the stage's top-left corner, its left edge on the market picture's
function obFindPlace() {
  const r = FIND.root; if (!r) return;
  if (S.stacked) { obFindClose(); return; }
  const host = document.getElementById("obFindHost");
  if (!host) {
    const top = Math.round(S.top - OB_FIND_BAND + 4);
    css(r, { left: Math.round(S.left + 24 * S.s), top });
  }
  FIND.box.style.maxHeight = Math.max(160, Math.min(388, window.innerHeight - 52)) + 'px';
  const stockCnt = M && M.lanes ? M.lanes.length : 0;
  FIND.inp.placeholder = OB_LOCK ? 'Search stocks' : (stockCnt ? `Search ${stockCnt} stocks` : 'No stocks loaded');   // the locked preview shows no figures
  if (!r.classList.contains('in')) { void r.offsetWidth; r.classList.add('in'); }
}
/* the matches, best first: the ticker itself, a ticker starting with it, a word of the company name starting with
   it, a ticker containing it, the sector, then a name containing it; each group strongest first (the page's lane
   order, as the phone's list). Matches inside a word need 3 letters ("SB" is SBIN, not AXISBANK), a sector 2 ("IT") */
function obFindItems(q) {
  q = q.trim().toUpperCase().replace(/\s+/g, ' ');
  if (!q) return M.lanes.slice();
  const key = q.replace(/[^A-Z0-9]/g, ''), mid = key.length >= 3, out = [];
  M.lanes.forEach((s, i) => {
    const tk = s.s.toUpperCase().replace(/[^A-Z0-9]/g, ''), nm = ' ' + s.n.toUpperCase(), sec = ' ' + (s.sec || '').toUpperCase();
    const r = key && tk === key ? 0 : key && tk.startsWith(key) ? 1 : nm.includes(' ' + q) ? 2 : mid && tk.includes(key) ? 3
      : q.length >= 2 && sec.includes(' ' + q) ? 4 : mid && nm.includes(q) ? 5 : -1;
    if (r >= 0) out.push([r, i, s]);
  });
  out.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return out.map(o => o[2]);
}
function obFindRows(top = 0) {
  const length = FIND.items.length;
  const start = FIND.start = length <= 50 ? 0 : Math.max(0, Math.floor(top / 34) - 10);
  const end = Math.min(length, start + 50);
  if (!FIND.items.length) return '<div class="obf-none">No stocks match</div>';
  let h = start ? '<div style="height:' + start * 34 + 'px"></div>' : '';
  for (let i = start; i < end; i++) {
    const s = FIND.items[i];
    const st = phStatus(s), nm = phNameOnly(s), on = i === FIND.at;
    h += `<div class="obf-r ${s.event ? 'ev' : s.side > 0 ? 'up' : 'dn'}${on ? ' on' : ''}" id="obf${i}" role="option" aria-selected="${on}" data-i="${i}">` +
      `<span class="tk">${phEsc(s.s)}</span><span class="nm">${nm ? phEsc(nm) + ' · ' : ''}<em>${phEsc(s.sec || '')}</em></span>` +
      `<span class="pc ${s.event ? 'ev' : s.c > 0 ? 'up' : s.c < 0 ? 'dn' : ''}">${pctStr(s.c)}</span>` +
      `<span class="st ${st.c}">${st.pk ? PH_TRI[s.side] : ''}${st.t}</span></div>`;
  }
  if (end < length) h += '<div style="height:' + (length - end) * 34 + 'px"></div>';
  return h;
}
// the rows for the field's text: typing marks the best match (Enter opens it) and lights it once typing pauses; an
// empty field marks nothing and puts back what was lit before
function obFindRender() {
  FIND.items = obFindItems(FIND.q);
  FIND.at = FIND.q.trim() && FIND.items.length ? 0 : -1;
  FIND.box.innerHTML = obFindRows();
  obFindAria();
  clearTimeout(FIND.pt);
  if (FIND.at < 0) obFindUnpreview(); else FIND.pt = setTimeout(() => obFindPreview(FIND.at), 260);
}
function obFindAria() { const r = FIND.at >= 0 && FIND.box.querySelector('#obf' + FIND.at); if (r) FIND.inp.setAttribute('aria-activedescendant', r.id); else FIND.inp.removeAttribute('aria-activedescendant'); }
function obFindMove(i, scroll) {
  const was = FIND.at >= 0 && FIND.box.querySelector('#obf' + FIND.at);
  if (was) { was.classList.remove('on'); was.setAttribute('aria-selected', 'false'); }
  FIND.at = i;
  if (scroll && !FIND.box.querySelector('#obf' + i)) {
    FIND.box.innerHTML = obFindRows(i * 34);
    FIND.box.scrollTop = i * 34;
  }
  const r = FIND.box.querySelector('#obf' + i); if (!r || !r.classList.contains('obf-r')) return;
  r.classList.add('on'); r.setAttribute('aria-selected', 'true'); obFindAria();
  if (scroll) r.scrollIntoView({ block: 'nearest' });
  obFindPreview(i);
}
function obFindShow() {
  if (FIND.open || S.stacked || !M) return;
  FIND.open = true; FIND.root.classList.add('open'); FIND.inp.setAttribute('aria-expanded', 'true');
  FIND.q = FIND.inp.value; obFindRender(); FIND.box.hidden = false; FIND.box.scrollTop = 0;
}
function obFindClose() {
  if (!FIND.open) return;
  FIND.open = false; FIND.root.classList.remove('open'); FIND.box.hidden = true;
  FIND.inp.setAttribute('aria-expanded', 'false'); FIND.inp.removeAttribute('aria-activedescendant');
  obFindUnpreview();
}
// opened by a key or by the page around the frame; the phone layout opens its own stock list with the field ready
function obFindOpen() {
  if (OB_PEEK || !M) return;
  if (S.stacked) {
    if (typeof phOpenList !== 'function' || !PH.root) return;
    phOpenList('all', 0);
    const i = document.querySelector('#sheet .phsearch input'); if (i) i.focus({ preventScroll: true });
    return;
  }
  if (FIND.inp) FIND.inp.focus();
}
/* the lit stock while choosing: lit as a hover lights it (no popup), held as a pin so the page's own hover can't
   take it; what was pinned before comes back when the list closes without a pick, its popup where it stood */
function obFindPreview(i) {
  clearTimeout(FIND.pt);
  const s = FIND.open && i >= 0 ? FIND.items[i] : null;
  if (!s || FX.show || !G) { obFindUnpreview(); return; }   // the build show plays untouched
  if (FIND.pv && FIND.pv.sym === s.s) return;
  if (!FIND.pv) FIND.prev = obFindCopy(FX.pinned);
  const h = FIND.pv = { kind: 'stock', sym: s.s, find: 2 };
  FX.pinned = h; applyBrush(h);
}
function obFindUnpreview() {
  clearTimeout(FIND.pt);
  if (!FIND.pv) return;
  const p = FIND.prev; FIND.pv = null; FIND.prev = null;
  if (FX.show) return;                     // a replay of the build cleared the page itself
  obFindApply(p);
}
// a pin put (back) on the page: a stock gets its popup where it stood, else where a click on it would open it. A
// stock or sector the new minute no longer has is let go
function obFindApply(h, opts) {
  const s = h && h.kind === 'stock' ? M.bySym[h.sym] : null;
  if (h && (h.kind === 'stock' ? !s : h.kind === 'sector' && !M.stocks.some(x => x.sec === h.sec))) h = null;
  FX.pinned = h || null; applyBrush(h || null, s ? obFindAt(s, h.at) : undefined, opts);
}
/* the point a click on the stock would come from: where its popup stood (beside its setup card, or the same point of
   the flow, now on the stock's lane, or of the market picture), else its tile's centre, else its lane at NOW */
function obFindAt(s, at) {
  const st = $('#stage'), r = st.getBoundingClientRect(), k = r.width / 1920, T = G.tileBy[s.s], K = G.ticketBy[s.s];
  const pt = (x, y, target) => ({ clientX: r.left + x * k, clientY: r.top + y * k, target });
  if (at && at.how === 'k' && K && K.el && !K.event) return pt(K.x + K.w / 2, K.cy, K.el);
  if (at && at.how === 'p') return pt(at.x, at.dy != null ? G.laneY(s.lane) + at.dy : at.y, st);
  if (T && T.el) return pt(T.x + T.w / 2, T.cy, T.el);
  return pt(G.nowX, G.laneY(s.lane), st);
}
function obFindPick(i, e) {
  const s = FIND.items[i]; if (!s) return;
  if (e && growwShortcut(e, s)) return;
  FIND.pv = null; FIND.prev = null;        // the pick replaces whatever was lit
  obFindClose(); FIND.inp.blur();
  showGroww(s);
  obFindPin(s.s, true);
}
function obFindPin(sym, pulse, opts) {
  clearTimeout(FIND.wait);
  if (FX.show) { FIND.wait = setTimeout(() => obFindPin(sym, pulse, opts), 150); return; }   // the build show plays untouched: the pick waits for its end
  if (!M || !G || !M.bySym[sym]) return;
  const h = { kind: 'stock', sym, find: 1 };
  if (pulse) h.rev = performance.now();    // a light runs the stock's path back to the market picture
  FX.hover = null; obFindApply(h, opts);
}
/* a re-render (the minute update, a resize) rebuilds the page and drops what was lit. The pins come back: the
   search's own, and a stock or sector pinned with a click on the page, its popup where it stood. An open list keeps
   its text, its place and its lit stock with the new minute's figures. */
/* a pin in a fresh object (a lit path caches the layout it was drawn on). A stock whose popup is open notes where it
   stands, as placeInspector placed it: beside its setup card ('k'), around its tile ('t') or at a point of the stage
   ('p'; on a lane of the flow, its offset in the lane, so it rides along when the stock changes lanes). The lane is
   read on the layout the popup was placed on (the page may since have been the phone's, which has its own G) */
function obFindCopy(p) {
  if (!p) return null;
  const i = $('#inspector'), c = { kind: p.kind, sym: p.sym, sec: p.sec, find: p.find, t0: p.t0, at: p.at };
  if (p.kind === 'stock' && i && i.classList.contains('on') && i._sym === p.sym && i._at && i._atG) {
    const [x, y] = i._at, g = i._atG, lane = !i._fixed && x >= 66 && x <= 696 && y >= g.T0 && y < g.T1;
    c.at = { how: i._fixed ? i._fixed[0] : 'p', x, y, dy: lane ? y - g.T0 - (Math.floor((y - g.T0) / g.P) + 0.5) * g.P : null };
  }
  return c;
}
function obFindKeep() {
  const p = FX.pinned;
  return {
    pin: p && p.find === 1 ? p.sym : '', pv: FIND.pv ? FIND.pv.sym : '', prev: obFindCopy(FIND.prev),
    held: p && !p.find && (p.kind === 'stock' || p.kind === 'sector') ? obFindCopy(p) : null,   // pinned with a click
  };
}
function obFindRestore(k) {
  if (OB_PEEK) return;
  obFindMount(); obFindPlace();
  if (!k || S.stacked) return;
  FIND.pv = null; FIND.prev = null;
  if (FIND.open) {
    const sym = FIND.items[FIND.at] ? FIND.items[FIND.at].s : '', top = FIND.box.scrollTop;
    FIND.items = obFindItems(FIND.q); FIND.at = sym ? FIND.items.findIndex(s => s.s === sym) : -1;
    FIND.box.innerHTML = obFindRows(top); FIND.box.scrollTop = top; obFindAria();
  }
  const keepOpts = { preserveInspector: true, keepBrushClass: true };
  if (k.pv && FIND.open && FIND.at >= 0) { FX.pinned = k.prev; obFindPreview(FIND.at); }
  else if (k.pv && k.prev) obFindApply(k.prev, keepOpts);
  else if (k.pin) obFindPin(k.pin, false, keepOpts);
  else if (k.held && !FX.show) obFindApply(k.held, keepOpts);   // the build show plays untouched
}
if (!OB_PEEK) {
  window.addEventListener('keydown', e => {
    if (!M || e.defaultPrevented || e.isComposing) return;
    if (FIND.open && e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); obFindClose(); FIND.inp.blur(); return; }
    const t = e.target; if (t && t.closest && t.closest('input,textarea,select,[contenteditable],dialog')) return;
    const k = (e.key || '').toLowerCase(), mod = (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey;
    if ((mod && (k === 'k' || k === 'f')) || (k === '/' && !e.metaKey && !e.ctrlKey && !e.altKey)) { e.preventDefault(); e.stopPropagation(); obFindOpen(); }
  }, true);
  window.addEventListener('message', e => { if (e.origin === location.origin && e.data && e.data.t === 'ob-find') obFindOpen(); });
}


function obControlsMount() {

  // Bind Left Sidebar Rail expand/collapse & theme toggle
  const rail = document.getElementById("obSideRail");
  if (rail && !rail._mounted) {
    rail._mounted = true;
    const syncRailW = () => {
      const targetW = document.body.classList.contains("rail-expanded") ? 190 : 54;
      document.documentElement.style.setProperty("--rail-w", targetW + "px");
    };
    syncRailW();
    const toggleBtn = document.getElementById("obRailToggle");
    if (toggleBtn) {
      toggleBtn.addEventListener("click", () => {
        const exp = document.body.classList.toggle("rail-expanded");
        toggleBtn.textContent = exp ? "«" : "»";
        syncRailW();
        requestAnimationFrame(() => {
          if (typeof rerender === "function") rerender(true);
        });
      });
    }
    const themeBtns = [...rail.querySelectorAll(".rt-btn")];
    const syncThemeBtns = (theme) => {
      themeBtns.forEach(b => {
        const active = b.dataset.themeSet === theme;
        b.classList.toggle("on", active);
        b.setAttribute("aria-pressed", active ? "true" : "false");
      });
    };
    const browserDefaultTheme = () => {
      if (!window.matchMedia) return "dark";
      if (window.matchMedia("(prefers-color-scheme: light)").matches) return "light";
      if (window.matchMedia("(prefers-color-scheme: dark)").matches) return "dark";
      return "dark";
    };
    const curTheme =
      document.documentElement.getAttribute && document.documentElement.getAttribute("data-theme") === "light"
        ? "light"
        : "dark";
    syncThemeBtns(curTheme);
    themeBtns.forEach(btn => {
      btn.addEventListener("click", () => {
        const nextTheme = btn.dataset.themeSet === "light" ? "light" : "dark";
        const rendered = document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark";
        if (nextTheme === rendered) return;
        const sys = browserDefaultTheme();
        if (nextTheme !== sys) {
          document.cookie = "ob_theme=" + nextTheme + "; path=/; max-age=31536000; SameSite=Lax";
        } else {
          document.cookie = "ob_theme=; path=/; max-age=0; SameSite=Lax";
        }
        syncThemeBtns(nextTheme);
        window.postMessage({ t: "ob-theme", theme: nextTheme }, location.origin);
      });
    });
  }

  const bar = document.getElementById("obTopBar");
  if (!bar || bar._mounted || OB_PEEK) return;
  bar._mounted = true;

  const secSel = bar.querySelector("#obSecSel");
  const sortSel = bar.querySelector("#obSortSel");
  if (sortSel && sortSel.parentElement && typeof Option !== 'undefined') {
    for (const [value, label] of Object.entries({
      GAINERS: 'Top Gainers', LOSERS: 'Top Losers', MOVERS: 'Top Movers · Absolute %',
      VOLUME_DESC: 'Highest Volume', VOLUME_ASC: 'Lowest Volume', VALUE: 'Highest Traded Value',
      RVOL: 'Relative Volume (RVOL)', POINTS: 'Absolute Price Change',
      PRICE_ASC: 'Price · Low to High', PRICE_DESC: 'Price · High to Low'
    })) sortSel.add(new Option(label, value));
    const open = async () => {
      try {
        if (!window.openScanner) await import('/static/ob/scanner.js');
        window.openScanner(OBF_FEED);
      } catch (err) { console.warn('Scanner unavailable', err); }
    };
    const trigger = document.createElement('button');
    trigger.type = 'button'; trigger.id = 'obFilters'; trigger.onclick = open;
    sortSel.parentElement.after(trigger);
    const mobile = trigger.cloneNode(false);
    mobile.id = 'obMobileFilters'; mobile.onclick = open; document.body.appendChild(mobile);
  }
  const pills = [...bar.querySelectorAll(".obc-pill")];
  const syncBtn = bar.querySelector("#obSyncBtn");

  if (secSel) {
    secSel.addEventListener("change", () => {
      OBF_FEED.load({ sector: secSel.value });
    });
  }
  if (sortSel) {
    sortSel.addEventListener("change", () => {
      OBF_FEED.load({ sort: sortSel.value });
    });
  }
  /* one highlight slides between the pills; the stage fades out, swaps once the new snapshot has
     rendered, then fades back in — so All / Bullish / Bearish never snaps */
  const pillBox = pills.length ? pills[0].parentElement : null;
  let ind = null;
  const placeInd = (animate) => {
    const on = pills.find(p => p.classList.contains("on")) || pills[0];
    if (!ind || !on) return;
    ind.classList.toggle("no-anim", !animate);
    ind.dataset.side = on.dataset.side;
    ind.style.width = on.offsetWidth + "px";
    ind.style.height = on.offsetHeight + "px";
    ind.style.top = on.offsetTop + "px";
    ind.style.transform = `translateX(${on.offsetLeft}px)`;
    if (!animate) { void ind.offsetWidth; ind.classList.remove("no-anim"); }
  };
  if (pillBox) {
    ind = document.createElement("span");
    ind.className = "obc-ind";
    ind.setAttribute("aria-hidden", "true");
    pillBox.prepend(ind);
    pillBox.classList.add("has-ind");
    placeInd(false);
    if (window.ResizeObserver) new ResizeObserver(() => placeInd(false)).observe(pillBox);
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => placeInd(false));
  }
  let swapTok = 0;
  const OUT_MS = 260, RUN_MS = 760;
  const wait = ms => new Promise(r => setTimeout(r, ms));
  pills.forEach(btn => {
    btn.addEventListener("click", () => {
      const nextSide = btn.dataset.side;
      const prevSide = (OBF_FEED.filter && OBF_FEED.filter.side) || "ALL";
      if (nextSide === prevSide) return;
      pills.forEach(p => { p.classList.toggle("on", p === btn); p.setAttribute("aria-pressed", String(p === btn)); });
      placeInd(true);
      const tok = ++swapTok;
      const B = document.body;
      const order = ["ALL", "BULL", "BEAR"];
      const dir = order.indexOf(nextSide) >= order.indexOf(prevSide) ? 1 : -1;
      B.style.setProperty("--swap-dir", dir);
      B.style.setProperty("--swap-from", dir > 0 ? "0%" : "100%");  // leaving: trailing edge holds, the rest stretches ahead
      B.style.setProperty("--swap-to", dir > 0 ? "100%" : "0%");    // entering: leading edge lands, the tail catches up
      B.classList.remove("ob-swap-in", "ob-swap-run");
      B.classList.add("ob-swap-out");
      if (OBF_FEED.filter) OBF_FEED.filter.side = nextSide;
      // fetch while the old view leaves, but hold the rerender until it is gone, so there is no empty pause
      const hold = OB_SWAP_HOLD = { d: null };
      Promise.all([OBF_FEED.load({ side: nextSide }), wait(OUT_MS)])
        .then(() => wait(FX.show ? 320 : 0))            // onUpdate defers ~300ms while an FX show plays
        .then(() => {
          if (tok !== swapTok) return;                  // a newer click owns the slide
          OB_SWAP_HOLD = null;
          if (hold.d) OBF_FEED.onUpdate(hold.d);
          const tks = [...document.querySelectorAll("#tickets > .ticket")];
          const H = (document.getElementById("stage") || {}).offsetHeight || 1080;
          tks.forEach(t => {                            // top-down cascade (bottom-up when going back)
            const f = Math.min(1, Math.max(0, t.offsetTop / H));
            t.style.setProperty("--sd", Math.round((dir > 0 ? f : 1 - f) * 90));
          });
          B.classList.add("ob-swap-in");                // park the new view on the entering side, stretched
          B.classList.remove("ob-swap-out");
          void B.offsetWidth;                           // commit the parked pose before releasing it
          setTimeout(() => {                            // not rAF: it never fires in a background tab
            if (tok !== swapTok) return;
            B.classList.add("ob-swap-run");
            B.classList.remove("ob-swap-in");
            wait(RUN_MS).then(() => {
              if (tok !== swapTok) return;
              B.classList.remove("ob-swap-run");
              tks.forEach(t => t.style.removeProperty("--sd"));
            });
          }, 16);
        });
    });
  });
  if (syncBtn) {
    syncBtn.addEventListener("click", () => {
      syncBtn.style.transform = "rotate(360deg)";
      OBF_FEED.load();
      setTimeout(() => { syncBtn.style.transform = "none"; }, 400);
    });
  }

  const applyFxPaused = (paused, persist = false) => {
    FX.userPaused = Boolean(paused);
    if (persist) {
      try { localStorage.setItem("ob_fx_paused", FX.userPaused ? "1" : "0"); } catch (e) {}
    }
    if (document.body && document.body.classList) document.body.classList.toggle("fx-paused", FX.userPaused);
    if (typeof PULSE !== "undefined" && PULSE) {
      PULSE.dirty = true;
      if (FX.userPaused) obPulseRenderFrame(PULSE, performance.now());
      else obPulseWake(PULSE);
    }
    wakeFx(true);
  };
  let initPaused = FX && FX.userPaused;
  try { initPaused = localStorage.getItem("ob_fx_paused") === "1"; } catch (e) {}
  applyFxPaused(initPaused, false);
  window.addEventListener("storage", (e) => {
    if (e && e.key === "ob_fx_paused") {
      applyFxPaused(e.newValue === "1", false);
    }
  });

  // Live clock ticker + real Upstox connection state + NSE market open/close countdown
  const clockEl = document.getElementById("obLiveClock");
  const mktWrap = document.getElementById("obMarketStatus");
  const mktStateEl = document.getElementById("obMarketState");
  const mktCountEl = document.getElementById("obMarketCount");
  if (clockEl || mktWrap) {
    let lastMktShort = "";
    const updateStatusAndClk = () => {
      if (document.hidden) return;
      const now = new Date();
      if (clockEl) {
        const hrs = String(now.getHours()).padStart(2, '0');
        const min = String(now.getMinutes()).padStart(2, '0');
        const sec = String(now.getSeconds()).padStart(2, '0');
        const F = window.OBF_FEED || {}, st = F.status || {};
        // a feed that dies sends nothing: while NSE is open, no new data for 30 s on the live
        // socket (150 s when polling) turns the clock into a stall warning
        const gapS = (Date.now() - (F.dataAt || Date.now())) / 1000;
        const stalled = !st.tokenExpired && obMktOpen() && gapS > (st.mode === "ws" ? 30 : 150);
        const prefix = st.tokenExpired ? "TOKEN EXPIRED" : stalled ? `STALLED ${obGap(gapS)}` : (st.state || "LIVE");
        const nextClk = `${prefix} ${hrs}:${min}:${sec}`;
        if (clockEl.textContent !== nextClk) clockEl.textContent = nextClk;
        const box = clockEl.parentElement;
        if (box && box.classList.contains("is-stalled") !== stalled) {
          box.classList.toggle("is-stalled", stalled);
          box.title = stalled ? `No market data for ${obGap(gapS)} while NSE is open: prices on the page are not updating` : "";
        }
      }
      if (mktWrap && window.NSEMarketHours && typeof window.NSEMarketHours.getMarketStatus === "function") {
        const ms = window.NSEMarketHours.getMarketStatus(now);
        if (ms.shortText !== lastMktShort) {
          lastMktShort = ms.shortText;
          mktWrap.classList.toggle("is-open", Boolean(ms.open));
          mktWrap.classList.toggle("is-closed", !ms.open);
          if (mktStateEl) mktStateEl.textContent = ms.statusLabel;
          if (mktCountEl) mktCountEl.textContent = `${ms.countdownAction} ${ms.countdownText}`;
          mktWrap.setAttribute("title", ms.detailText);
          mktWrap.setAttribute("aria-label", ms.detailText);
        }
      }
    };
    if (window.OBF_FEED) {
      window.OBF_FEED.onStatus = () => updateStatusAndClk();
    }
    updateStatusAndClk();
    setInterval(updateStatusAndClk, 1000);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) updateStatusAndClk();
    });
  }
}

/* "no trade" badge on each tile whose stock has not traded for quietSec (2 min) while NSE is open */
function obQuietBadge(d, s) {
  const q = obQuiet(s);
  let b = d.querySelector(":scope > .qb");
  if (q === null) { if (b) b.remove(); return; }
  if (!b) {
    b = el("div", "qb", d);
    // the desktop stage is drawn scaled: keep the label at least 9.5 px on screen
    const k = d.offsetWidth ? d.getBoundingClientRect().width / d.offsetWidth : 1;
    if (k > 0 && k < 1) b.style.fontSize = (9.5 / k).toFixed(2) + "px";
  }
  const txt = `NO TRADE ${obGap(q)}`;
  if (b.textContent !== txt) { b.textContent = txt; b.title = `${s.s} has not traded for ${obGap(q)}: the price shown is its last trade`; }
}
function obQuietSweep() {
  if (!M || !M.bySym) return;
  document.querySelectorAll(".ticket[data-k]").forEach(d => obQuietBadge(d, M.bySym[d.dataset.k]));
}
// one timer for the page (desktop and phone; obControlsMount runs on every render)
setInterval(() => { if (!document.hidden && M?.D?.meta?.sessionLive !== false) obQuietSweep(); }, 1000);

function obControlsPlace(metaOverride) {
  obControlsMount();
  const meta = metaOverride || (M && M.D && M.D.meta) || {};
  const counts = meta.counts || { all: M ? M.lanes.length : 0, bull: M ? M.nBullAll : 0, bear: M ? M.nBearAll : 0 };
  const info = meta.scanner || {};
  const active = Object.keys(OBF_FEED.filters || {}).length;
  const total = counts.universeTotal || 0;
  OBF_FEED.summary = (info.matches ?? counts.all) + ' matching · Market ' + total +
    (info.advances == null ? '' : ' (' + info.advances + ' up, ' + info.declines + ' down, ' + (total - info.advances - info.declines) + ' flat)') +
    (info.stale ? ' · ' + info.stale + ' stale' : '') + (info.missing ? ' · ' + info.missing + ' missing' : '') +
    (info.estimated ? ' · VWAP estimates in use' : '');
  for (const id of ['obFilters', 'obMobileFilters']) {
    const btn = document.getElementById(id);
    if (!btn) continue;
    btn.textContent = 'Filters' + (active ? ' (' + active + ') · ' + (info.matches ?? counts.all) : '');
    btn.title = OBF_FEED.summary;
    btn.classList?.toggle('active', !!active);
  }
  document.getElementById('obRanges')?.update?.();
  const cAll = document.getElementById("obCntAll"), cBull = document.getElementById("obCntBull"), cBear = document.getElementById("obCntBear");
  if (cAll) cAll.textContent = String(counts.all);
  if (cBull) cBull.textContent = String(counts.bull);
  if (cBear) cBear.textContent = String(counts.bear);

  const secSel = document.getElementById("obSecSel");
  if (secSel && Array.isArray(meta.allSectors)) {
    const cur = (OBF_FEED.filter && OBF_FEED.filter.sector) || "ALL";
    let htmlOpts = `<option value="ALL">All Sectors (${counts.universeTotal ?? counts.all})</option>`;
    meta.allSectors.forEach(s => {
      const sign = s.chg >= 0 ? "+" : "−";
      htmlOpts += `<option value="${s.sec}">${s.sec} (${s.n} · ${sign}${Math.abs(s.chg).toFixed(2)}%)</option>`;
    });
    if (secSel._lastHtml !== htmlOpts) {
      secSel.innerHTML = htmlOpts;
      secSel._lastHtml = htmlOpts;
    }
    secSel.value = cur;
  }
  const sortSel = document.getElementById("obSortSel");
  if (sortSel) {
    sortSel.value = (OBF_FEED.filter && OBF_FEED.filter.sort) || "MAX_GAINS";
  }
}

/* ================= main ================= */
let M = null, G = null;
const TX_REAL = 11.6, TX_MAX = 1.39;
const FOOT_TXT = '';
function renderLimits() {
  const old = document.getElementById('obLimits');
  const signature = JSON.stringify([M?.sideMode, M?.D?.limits, S.stacked]);
  if (old && old._signature === signature) return old.offsetWidth;
  const offsets = Array.from(old?.querySelectorAll('section') || [], e => e.scrollTop);
  old?.remove();
  const rows = (M?.D.limits || []).filter(r =>
    M.sideMode === 'ALL' || r.band === (M.sideMode === 'BULL' ? 'upper' : 'lower'));
  if (!rows.length) return 0;
  const root = el('aside', 'ob-limits', S.stacked ? $('#stack') : document.body);
  root.id = 'obLimits'; root._signature = signature;
  root.setAttribute('aria-label', 'Stocks at current price limits');
  let index = 0;
  for (const band of ['upper', 'lower']) {
    const group = rows.filter(r => r.band === band);
    if (!group.length) continue;
    const section = el('section', band, root);
    el('strong', '', section).textContent = (band === 'upper' ? 'Upper' : 'Lower') + ' circuit · ' + group.length;
    for (const r of group) {
      const row = el('div', '', section);
      el('span', '', row).textContent = r.symbol;
      row.title = r.symbol;
      row.tabIndex = 0;
      row.setAttribute('role', 'button');
      row.onclick = e => {
        const stock = M.bySym[r.symbol];
        if (!growwShortcut(e, stock, row)) showGroww(stock);
      };
      row.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); row.click(); } };
      el('b', '', row).textContent = pctStr(Number(r.change), Number.isInteger(+r.change) ? 0 : 2);
    }
    section.scrollTop = offsets[index++] || 0;
  }
  return root.offsetWidth;
}
function computeScale() {
  const W = window.innerWidth, H = window.innerHeight;
  S.stacked = W < 800 || W / H < 1.05;
  S.crest2 = false;
  S.mode = OBF_FEED.mode || 'balanced';
  S.dpr = Math.min(S.mode === 'eco' ? 1 : S.mode === 'high' ? 2 : 1.25, window.devicePixelRatio || 1);
  S.quiet = S.mode === 'eco' || M?.D.meta?.sessionLive === false;
  document.body.classList.toggle('ob-economy', S.quiet);
  S.reduced = Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  if (!S.stacked) {
    const railEl = document.getElementById('obSideRail');
    const LEFT_RAIL_W = railEl ? (document.body.classList.contains('rail-expanded') ? 190 : 54) : 0;
    const TOP_BAR_H = 36;
    const availH = Math.max(400, H - TOP_BAR_H);
    const availW = Math.max(600, W - LEFT_RAIL_W - renderLimits());
    if (availW / 1920 <= availH / 1080) {
      S.s = availW / 1920;
      S.W = 1920;
      S.Hd = Math.max(920, Math.round(availH / S.s));
    } else {
      S.s = availH / 1080;
      S.Hd = 1080;
      S.W = Math.max(1920, Math.round(availW / S.s));
    }
    S.tx = S.s >= 0.95 ? 1 : Math.min(1.18, 1 / Math.sqrt(S.s));
    S.k = S.s * S.dpr;
    S.tier3 = S.s >= 0.8;
    S.crest2 = S.tx >= 1.15;
    S.left = LEFT_RAIL_W;
    S.top = TOP_BAR_H;
  }
}
window.addEventListener('storage', e => {
  if (e.key !== 'ob_perf') return;
  OBF_FEED.mode = e.newValue || 'balanced';
  if (M && !document.hidden) rerender();
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && M && S.mode !== OBF_FEED.mode) rerender();
});
function renderStage() {
  const st = $('#stage'), obKeep = obFindKeep();
  const prevHover = typeof FX !== 'undefined' && !FX.pinned && FX.hover ? obFindCopy(FX.hover) : null;
  if (prevHover && typeof FX !== 'undefined' && FX.hover && FX.hover.rev) prevHover.rev = FX.hover.rev;
  if (typeof FX !== 'undefined') { FX.hover = null; FX.pinned = null; }
  if (typeof PH !== 'undefined') PH.gen++;
  if (typeof FX !== 'undefined' && FX.show) {
    st.classList.remove('brush'); const ins = $('#inspector'); if (ins) { ins.classList.remove('on'); ins._at = null; }
  }
  G = layout(S.Hd, M);
  css(st, { width: G.W, height: S.Hd, left: S.left, top: S.top }); st.style.transform = `scale(${S.s})`;
  st.classList.toggle('t3off', !S.tier3); st.style.setProperty('--tx', S.tx); st.style.setProperty('--txc', S.crest2 ? Math.min(S.tx, 1.3) : Math.min(S.tx, 1.08)); st.classList.toggle('crest2', !!S.crest2);
  document.documentElement.style.setProperty('--tx', S.tx);
  buildCrest(M, G, $('#crest'));
  const pw = $('#plumeWrap'); pw.innerHTML = ''; pw._lens = null;
  drawAxis(M, G, pw); drawPlume(M, G, pw); drawWalls(M, G, pw);
  buildChips(M, G, $('#chips'));
  const lw = $('#ladderWrap'); lw.innerHTML = ''; lw._lens = null;
  drawLadder(M, G, lw); drawLens(M, G, lw, null); drawSpine(M, G, lw);
  buildNodes(M, G, $('#nodes'));
  buildTiles(M, G, $('#tiles'));
  buildBridges(M, G, $('#bridges'));
  buildTickets(M, G, $('#tickets'));
  const f = $('#footer'); if (f) { css(f, { top: S.Hd - 21 }); f.textContent = FOOT_TXT; }
  if (typeof afterRender === 'function') afterRender();
  obFindRestore(obKeep); obControlsPlace();   // the field placed over the new stage, the pin and the list back (terminal_find.js)
  obRestoreHoverAfterRender(prevHover);
}
function obSnapDigest(d) {
  if (!d || !Array.isArray(d.stocks)) return '';
  const m = d.meta || {}, f = m.filter || {}, ct = m.counts || {};
  const parts = [
    m.sessionLive, m.session, m.el, JSON.stringify(OBF_FEED.filters), m.status || '', f.sector || 'ALL', f.side || 'ALL', f.sort || 'MAX_GAINS',
    ct.all || 0, ct.bull || 0, ct.bear || 0, JSON.stringify(d.limits || []),
    (d.sectors || []).map(x => `${x.sec}:${x.chg}:${x.n}`).join(','),
  ];
  // Include intraday paths, full candles, depth-derived readings and OI too.
  return parts.join('|');
}
function sameQuotes(a, b) {
  return a.length === b.length && a.every((row, i) =>
    row === b[i] || JSON.stringify(row) === JSON.stringify(b[i]));
}
function clearEmptyState() {
  if (document.body && document.body.classList && typeof document.body.classList.remove === 'function') document.body.classList.remove('ob-no-data');
  const box = document.getElementById('obEmptyState');
  if (box && box.remove) box.remove();
}
function renderEmptyState(d) {
  document.getElementById('obTrade')?.remove();
  document.getElementById('obLimits')?.remove();
  if (PH.sh?.open) phSheetClose();
  M = null; G = null; STAGE_STARTED = false; PH.gen++;
  PH.frames.clear(); PH.obs.forEach(obs => obs.disconnect()); PH.obs = [];
  if (PH.page) { PH.page.innerHTML = ''; PH.body = null; }
  PULSE = null;
  if (typeof hideInspector === 'function') hideInspector();
  if (typeof FX !== 'undefined') { FX.hover = null; FX.pinned = null; FX.running = false; FX.show = false; }
  ['crest', 'plumeWrap', 'chips', 'idxTags', 'ladderWrap', 'nodes', 'tiles', 'bridges', 'tickets', 'fxWrap'].forEach(id => {
    const n = document.getElementById(id);
    if (n) n.innerHTML = '';
  });
  const st = $('#stage');
  if (st && st.classList) st.classList.remove('pre');
  if (FIND && FIND.inp) { FIND.inp.placeholder = 'No stocks loaded'; if (typeof obFindClose === 'function') obFindClose(); }
  if (document.body && document.body.classList && typeof document.body.classList.add === 'function') document.body.classList.add('ob-no-data');
  let box = document.getElementById('obEmptyState');
  if (!box) {
    box = el('div', 'ob-empty-state', null);
    box.id = 'obEmptyState';
    if (box.setAttribute) box.setAttribute('role', 'status');
    box.innerHTML = '<div class="ob-empty-card"><span class="ob-empty-badge">NO DATA</span><h2>No Market Data</h2><p class="ob-empty-msg"></p><div class="ob-empty-actions"><button type="button" class="ob-empty-btn primary" id="obEmptyRetryBtn">Retry Upstox Poll</button><a class="ob-empty-btn" href="/app/settings">Open Settings</a></div></div>';
    if (document.body && document.body.appendChild) document.body.appendChild(box);
    const retryBtn = document.getElementById('obEmptyRetryBtn');
    if (retryBtn) {
      retryBtn.addEventListener('click', () => {
        retryBtn.disabled = true;
        retryBtn.textContent = 'Polling Upstox…';
        fetch('/api/poll', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
          .catch(() => {})
          .then(() => OBF_FEED.load())
          .finally(() => {
            if (retryBtn) { retryBtn.disabled = false; retryBtn.textContent = 'Retry Upstox Poll'; }
          });
      });
    }
  }
  const empty = d?.meta?.status === 'no_matches';
  const heading = box.querySelector('h2'), badge = box.querySelector('.ob-empty-badge');
  if (heading) heading.textContent = empty ? 'No matching stocks' : 'No Market Data';
  if (badge) badge.textContent = empty ? 'SCANNER' : 'NO DATA';
  if (empty && !box.querySelector('.ob-edit-filters') && box.querySelector('.ob-empty-actions')) {
    const edit = el('button', 'ob-edit-filters', box.querySelector('.ob-empty-actions'), 'Edit filters');
    edit.onclick = () => document.getElementById('obFilters')?.click();
  }
  const editFilters = box.querySelector('.ob-edit-filters');
  if (editFilters) editFilters.hidden = !empty;
  const retry = document.getElementById('obEmptyRetryBtn');
  if (retry) retry.hidden = empty;
  const settings = box.querySelector('a');
  if (settings) settings.hidden = empty;
  const msgEl = box.querySelector('.ob-empty-msg');
  if (msgEl) {
    const errText = (d && d.meta && d.meta.error) || 'Upstox API failed or returned no live quotes.';
    msgEl.textContent = errText;
  }
}
let STAGE_STARTED = false;
function boot() {
  if (OB_PEEK) { obPeekBoot(); return; }
  const d = OBF_FEED.data;
  if (!d || !Array.isArray(d.stocks) || !d.stocks.length) {
    document.body.classList.toggle("stacked", window.innerWidth < 800 || window.innerWidth / window.innerHeight < 1.05);
    obControlsMount();
    obControlsPlace(d && d.meta);
    renderEmptyState(d);
    return;
  }
  clearEmptyState();
  try {
    M = buildModel(d);
    if (M) M._sig = obSnapDigest(d);
  } catch (e) { console.warn('model failed', e); return; }
  computeScale();
  document.body.classList.toggle('stacked', S.stacked); document.documentElement.classList.toggle('stacked', S.stacked);
  const go = () => {
    if (STAGE_STARTED || !M) return;
    if (!window.innerWidth || !window.innerHeight) return;   // no size yet: the resize handler starts it
    STAGE_STARTED = true; computeScale(); document.body.classList.toggle('stacked', S.stacked); document.documentElement.classList.toggle('stacked', S.stacked);
    try {
      if (S.stacked) { if (typeof renderStack === 'function') renderStack(); }
      else renderStage();
    } catch (e) { console.warn('render failed', e); }
    if (!S.stacked) {
      try {
        finalState();
      } catch (e) {
        console.warn('show failed', e);
        $('#stage').classList.remove('pre');
      }
    }
  };
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => { if (!STAGE_STARTED) go(); else lateFonts(); });
  setTimeout(go, 180);
  if (!boot._boundResize) {
    boot._boundResize = true;
    let to = null; window.addEventListener('resize', () => { clearTimeout(to); to = setTimeout(() => { if (STAGE_STARTED) rerender(true); else if (M) go(); }, 75); });
  }
}
let LATE_FONTS = false;
function lateFonts() {
  if (LATE_FONTS || !M) return; LATE_FONTS = true;
  const doIt = () => { if (!M) return; if (FX.show) { setTimeout(doIt, 300); return; } rerender(); };
  doIt();
}
function rerender(resize) {
  if (!M) return;
  if (!window.innerWidth || !window.innerHeight) return;   // hidden / unsized frame: the next resize renders
  const was = S.stacked; computeScale();
  if (resize && was && S.stacked && typeof phKeep === 'function' && phKeep()) return;   // phone: same width and theme, nothing to rebuild
  document.body.classList.toggle('stacked', S.stacked); document.documentElement.classList.toggle('stacked', S.stacked);
  try {
    if (S.stacked) { if (typeof renderStack === 'function') renderStack(); }
    else {
      const wasShowing = typeof FX !== 'undefined' && FX.show;
      renderStage();
      if (typeof settleShow === 'function') settleShow();
      if (wasShowing && typeof obHoverAfterShow === 'function') obHoverAfterShow();
    }
  } catch (e) { console.warn('rerender failed', e); }
}
// Retain the mosaic, detail panels, connections and interaction bindings
// while ranks are stable. Repaint only the columns and layers whose inputs changed.
function refreshLayers(prev, next) {
  const a = prev.D, b = next.D;
  if (a.stocks.length !== b.stocks.length || a.meta.el !== b.meta.el ||
      a.meta.session !== b.meta.session || a.meta.sessionLive !== b.meta.sessionLive ||
      JSON.stringify(a.meta.filter) !== JSON.stringify(b.meta.filter) ||
      JSON.stringify(a.limits) !== JSON.stringify(b.limits) || S.mode !== OBF_FEED.mode) return false;
  const changed = new Set();
  const sectors = JSON.stringify(a.sectors) !== JSON.stringify(b.sectors);
  let graph = sectors, crest = sectors, ladder = false;
  for (let i = 0; i < a.stocks.length; i++) {
    const x = a.stocks[i], y = b.stocks[i];
    if (x.s !== y.s || x.top !== y.top || x.g !== y.g || x.p !== y.p) return false;
    if (x.top && (JSON.stringify(x) !== JSON.stringify(y) || prev.bySym[x.s].secChg !== next.bySym[x.s].secChg)) {
      changed.add(x.s);
      if (JSON.stringify(x.x) !== JSON.stringify(y.x)) graph = true;
    }
    if (x.c !== y.c || x.w !== y.w) graph = crest = ladder = true;
    if (x.metric !== y.metric || x.strengthScore !== y.strengthScore || x.flowAgree !== y.flowAgree || x.setupScore !== y.setupScore) ladder = true;
    if (x.bu !== y.bu || x.f?.oi !== y.f?.oi || JSON.stringify(x.q) !== JSON.stringify(y.q)) graph = true;
  }
  if (changed.size && !G.tiles.every(t => t.el?.isConnected)) return false;
  const keep = obFindKeep();
  for (const t of [...G.tiles, ...G.tickets]) t.s = next.bySym[t.s.s];
  if (changed.size) {
    const geometry = layout(S.Hd, next);
    const maxDelta = Math.max(...next.selected.map(s => Math.abs(s.delta)));
    const rebuild = [];
    for (const tile of G.tiles) {
      const pos = geometry.tileBy[tile.s.s];
      if (tile.h !== pos.h || tile.y !== pos.y) ladder = graph = true;
      else if (!changed.has(tile.s.s)) {
        if (tile.dmax !== maxDelta) { tile.dmax = maxDelta; drawTileCanvas(tile, 1e9); }
        continue;
      }
      const fs = tile.tkFit?.fs;
      tile.el.remove(); tile.ret?.remove();
      Object.assign(tile, pos);
      buildTile(next, tile, $('#tiles'), 'stage', true);
      if (fs && tile.tkEl) {
        tile.tkFit = tickerFit(tile.s.s, fs, tile.sp.tkAvail, tile.sp.floor);
        applyTicker(tile.tkEl, tile.tkFit);
      }
      rebuild.push(tile);
    }
    rebuild.forEach(readTilePlate);
    rebuild.forEach(finishTile);
    for (const ticket of G.tickets) {
      if (!changed.has(ticket.s.s)) continue;
      ticket.el.remove(); ticket.accEl = null;
      buildTicket(next, ticket, $('#tickets'), 'stage');
      fitTicket(ticket);
    }
  }
  if (crest) buildCrest(next, G, $('#crest'));
  else if (PULSE?.P) for (const dot of PULSE.P.dots) dot.s = next.bySym[dot.s.s];
  if (sectors) buildChips(next, G, $('#chips'));
  if (graph) {
    G._pctScale = false;
    const pw = $('#plumeWrap'); pw.innerHTML = '';
    drawAxis(next, G, pw); drawPlume(next, G, pw); drawWalls(next, G, pw);
    buildFx(); wakeFx(true);
  }
  if (ladder) {
    const lw = $('#ladderWrap'); lw.innerHTML = ''; lw._lens = null;
    drawLadder(next, G, lw); drawLens(next, G, lw, null); drawSpine(next, G, lw);
  }
  obControlsPlace(); obFindRestore(keep);
  const ck = $('#clockT'); if (ck) ck.textContent = obClock();
  if (!FX.pinned && FX.hover) obRestoreHoverAfterRender(FX.hover);
  return true;
}
var OB_SWAP_HOLD = null;   // set by the side pills while the old view slides out
OBF_FEED.onUpdate = function (d) { if (OB_SWAP_HOLD) { OB_SWAP_HOLD.d = d; return; }
  if (FX.show) { setTimeout(() => { if (OBF_FEED.data === d) OBF_FEED.onUpdate(d); }, 300); return; }
  if (!d || !Array.isArray(d.stocks) || !d.stocks.length) {
    obControlsMount();
    obControlsPlace(d && d.meta);
    renderEmptyState(d);
    return;
  }
  if (!M) {
    OBF_FEED.data = d;
    boot();
    return;
  }
  clearEmptyState();
  // Age advances independently of price and is read by the existing quiet
  // badge timer. It should not invalidate the entire chart on every tick.
  for (const row of d.stocks) {
    const stock = M.bySym[row.s];
    if (stock?.f && row.f && stock.f.la !== row.f.la) stock.f.la = row.f.la;
  }
  const sig = obSnapDigest(d);
  if (M && !OB_PEEK && sig && M._sig === sig && sameQuotes(M.D.stocks, d.stocks)) {
    // Keep the current model linked to its original quote objects for
    // subsequent age-only events, replacing just the metadata.
    M.D.meta = d.meta; obControlsPlace(d.meta);
    const ck = $('#clockT'); if (ck) ck.textContent = obClock();
    return;
  }
  let m2; try { m2 = buildModel(d, M); } catch (e) { console.warn('model failed', e); return; }
  m2._sig = sig;
  const previous = M;
  M = m2;
  if (!S.stacked && !OB_PEEK && G) {
    try { if (refreshLayers(previous, m2)) return; }
    catch (error) { console.warn('Restoring stage after incremental update', error); }
  }
  if (OB_PEEK) { if (PEEK) obPeek(PEEK); } else rerender();
};
OBF_FEED.ready.then(function () { if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot(); });


async function showGroww(stock, parent) {
  document.getElementById('obTrade')?.remove();
  if (!stock || stock._anchor) return;
  const bar = el('div', 'ob-trade', parent || document.body);
  if (!parent) bar.id = 'obTrade';
  el('strong', '', bar).textContent = stock.s;
  const link = el('a', '', bar);
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = 'Trade on Groww';
  link.setAttribute('aria-disabled', 'true');
  const status = el('span', '', bar);
  status.setAttribute('role', 'status');
  if (!parent) {
    const close = el('button', '', bar);
    close.type = 'button';
    close.setAttribute('aria-label', 'Dismiss trading link');
    close.textContent = '×';
    close.onclick = () => bar.remove();
  }
  status.textContent = 'Checking…';
  try {
    if (stock.isin) {
      const query = new URLSearchParams({ symbol: stock.s, isin: stock.isin });
      const response = await fetch('/api/groww/terminal?' + query);
      if (!response.ok && response.status !== 404) throw new Error();
      const { url } = await response.json();
      if (response.ok && /^https:\/\/groww\.in\/charts\/stocks\/[a-z0-9-]+\?exchange=NSE$/.test(url)) {
        link.href = url;
        link.removeAttribute('aria-disabled');
        status.remove();
        return;
      }
    }
    status.textContent = 'No verified match';
  } catch {
    status.textContent = 'Temporarily unavailable';
  }
}
