'use strict';

/* ---------- Storage ----------
 * One JSON blob in localStorage:
 *   items:   [{ id, name, archived }]            (array order = display order)
 *   tags:    [{ id, name, archived }]
 *   entries: [{ id, itemId, ts, tagIds, note }]  (ts = local ISO with UTC offset)
 *   lastExport: ISO string | null
 */
const KEY = 'healthlog.v1';
// Offered on the first-launch picker; nothing is tracked until the person picks.
const SUGGESTED_ITEMS = ['Headache', 'Back pain', 'Exercise'];
const SEED_TAGS = ['Stress', 'Poor sleep'];

const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const named = name => ({ id: uid(), name, archived: false });

function load() {
  try {
    const d = JSON.parse(localStorage.getItem(KEY));
    if (d && Array.isArray(d.items)) {
      for (const it of d.items) { delete it.mode; delete it.gap; } // fields from older versions
      return d;
    }
  } catch { /* fall through to a fresh store */ }
  return { items: [], tags: [], entries: [], lastExport: null };
}
const isNewDevice = (() => { try { return !localStorage.getItem(KEY); } catch { return false; } })();
let db = load();
const save = () => localStorage.setItem(KEY, JSON.stringify(db));

const itemById = id => db.items.find(x => x.id === id);
const tagById = id => db.tags.find(x => x.id === id);
const entryById = id => db.entries.find(x => x.id === id);
const active = list => list.filter(x => !x.archived);
const byNewest = (a, b) => Date.parse(b.ts) - Date.parse(a.ts);

// Per-device UI preference (not data), so a failure here is harmless.
const UI_KEY = 'healthlog.scale';
let scale = 'week';
try { scale = localStorage.getItem(UI_KEY) || 'week'; } catch { /* keep default */ }

/* ---------- Dates ----------
 * Entries keep the wall-clock time they were logged in (e.g. "2026-10-06T14:32:00+01:00"),
 * so day/time are read straight from the string and travel doesn't shift history.
 */
const pad = n => String(n).padStart(2, '0');
function isoLocal(d) {
  const off = -d.getTimezoneOffset(), a = Math.abs(off);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` +
    `${off >= 0 ? '+' : '-'}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
}
const todayKey = () => isoLocal(new Date()).slice(0, 10);
const eDay = e => e.ts.slice(0, 10);
const eTime = e => e.ts.slice(11, 16);
// Whole-day numbers (days since epoch) for DST-proof day arithmetic.
const dayNum = k => Date.UTC(+k.slice(0, 4), +k.slice(5, 7) - 1, +k.slice(8, 10)) / 864e5;
const numDay = n => new Date(n * 864e5).toISOString().slice(0, 10);
const fmtDay = (k, opts) => new Date(k + 'T12:00').toLocaleDateString(undefined, opts);
// An entry's wall-clock time in the phone's own style, e.g. "11:51 PM" or "23:51";
// with withDate, "Aug 27, 11:51 PM" (plus the year if it isn't this year).
const H24 = /^h2/.test(new Intl.DateTimeFormat(undefined, { hour: 'numeric' }).resolvedOptions().hourCycle || '');
const fmtWhen = (e, withDate) => new Date(e.ts.slice(0, 16)).toLocaleString(undefined, {
  hour: H24 ? '2-digit' : 'numeric', minute: '2-digit',
  ...(withDate && { month: 'short', day: 'numeric', ...(e.ts.startsWith(todayKey().slice(0, 4)) ? {} : { year: 'numeric' }) }),
});
const today = () => dayNum(todayKey());

/* ---------- Episodes ----------
 * Every item's logs are grouped into runs of consecutive days, oldest first. A headache is
 * usually a run of one day; a flare a run of several. A missed day splits a run, which
 * the "Was it still there?" prompt on the Log screen catches.
 */
function episodesOf(it) {
  const days = new Map(); // dayNum -> { logs, tagIds }
  for (const e of db.entries) {
    if (e.itemId !== it.id) continue;
    const n = dayNum(eDay(e));
    const d = days.get(n) || { logs: 0, tagIds: new Set() };
    d.logs++;
    e.tagIds.forEach(t => d.tagIds.add(t));
    days.set(n, d);
  }
  const eps = [];
  for (const n of [...days.keys()].sort((a, b) => a - b)) {
    const d = days.get(n), last = eps.at(-1);
    if (last && n - last.end === 1) {
      last.end = n;
      last.logs += d.logs;
      d.tagIds.forEach(t => last.tagIds.add(t));
    } else eps.push({ start: n, end: n, logs: d.logs, tagIds: new Set(d.tagIds) });
  }
  return eps;
}
const epLength = ep => ep.end - ep.start + 1;
// Still open: logged today or yesterday.
const isOngoing = ep => ep && today() - ep.end <= 1;

/* ---------- Tiny DOM helper ---------- */
const $ = s => document.querySelector(s);
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (v !== false && v != null) el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...kids.flat().filter(k => k != null && k !== false));
  return el;
}
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function chip(label, pressed, onToggle) {
  return h('button', {
    type: 'button', class: 'chip', 'aria-pressed': String(pressed),
    onclick: ev => {
      const on = ev.currentTarget.getAttribute('aria-pressed') !== 'true';
      ev.currentTarget.setAttribute('aria-pressed', String(on));
      onToggle(on);
    },
  }, label);
}

/* ---------- Toast ---------- */
let toastTimer;
function toast(msg, actions = []) {
  const t = $('#toast');
  const buttons = actions.map(([label, fn]) => h('button', { onclick: () => { hideToast(); fn(); } }, label));
  t.replaceChildren(h('span', {}, msg), ...(buttons.length ? [h('div', { class: 'toast-actions' }, buttons)] : []));
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, 6000);
}
const hideToast = () => { $('#toast').hidden = true; };

/* ---------- Log view ---------- */
let lastLoggedId = null;
let gapAsk = null; // { itemId, missing: [dayNum] } when an episode log skipped a day or two

function renderLog() {
  const month = todayKey().slice(0, 7);
  const items = active(db.items);
  $('#grid').replaceChildren(...items.map(it => {
    // Mid-run (2+ days in a row up to today/yesterday): show the day count as a reminder.
    const last = episodesOf(it).at(-1);
    const ongoing = isOngoing(last) && epLength(last) >= 2;
    const days = new Set(db.entries.filter(e => e.itemId === it.id && e.ts.startsWith(month)).map(eDay)).size;
    const sub = ongoing ? `Day ${today() - last.start + 1} · ${last.end === today() ? 'logged today' : 'tap for today'}`
      : `${plural(days, 'day')} this month`;
    return h('button', { class: 'log-btn' + (ongoing ? ' ongoing' : ''), onclick: () => logNow(it.id) },
      h('span', {}, it.name),
      h('span', { class: 'sub' }, sub));
  }));
  $('#grid').append(addTile());
  fitGrid();
}

// Two columns until a single word (e.g. "Heartburn" at the largest text sizes) can't fit
// in a half-width button; then one column. Measured, so it adapts to names and text size.
// Buttons sit side by side. One whose name has a word too long for a normal-width button takes a
// full row; the rest keep their columns. A button a wide one would leave alone in its row stretches
// to fill it, so there are no gaps and the order you chose never changes.
function fitGrid() {
  const grid = $('#grid');
  const tiles = [...grid.children];
  for (const t of tiles) { t.classList.remove('wide'); t.style.gridColumn = ''; }
  if (grid.offsetParent === null) return; // hidden: measure next time it's shown
  const cols = getComputedStyle(grid).gridTemplateColumns.split(' ').length;
  const wide = tiles.map(t => [...t.querySelectorAll(':scope > span')].some(sp => sp.scrollWidth > sp.clientWidth + 1));
  tiles.forEach((t, i) => t.classList.toggle('wide', wide[i]));
  let inRow = 0; // buttons so far in the current, unfinished row
  tiles.forEach((t, i) => {
    if (wide[i]) { if (inRow) tiles[i - 1].style.gridColumn = `span ${cols - inRow + 1}`; inRow = 0; }
    else inRow = (inRow + 1) % cols;
  });
}
addEventListener('resize', () => { fitGrid(); fitLists(); });

// Last tile in the grid: tap to type a new item right there.
function addTile() {
  const tile = h('button', { class: 'log-btn add-tile', 'aria-label': 'Add a new item to track' }, h('span', {}, '＋ Add new'));
  tile.addEventListener('click', () => {
    const form = h('form', { class: 'log-btn add-tile add-form' },
      h('input', { name: 'name', placeholder: 'e.g. Heartburn', 'aria-label': 'New item name', autocomplete: 'off' }),
      h('div', { class: 'row' },
        h('button', { class: 'primary small' }, 'Add'),
        h('button', { type: 'button', class: 'secondary small', onclick: renderLog }, 'Cancel')));
    form.addEventListener('submit', ev => {
      ev.preventDefault();
      const v = cleanName(form.elements.name.value);
      if (!v) return form.elements.name.focus();
      const existing = db.items.find(x => x.name.toLowerCase() === v.toLowerCase());
      if (existing && !existing.archived) return toast(`“${v}” is already here`);
      if (existing) existing.archived = false; else db.items.push(named(v));
      save();
      renderAll();
      toast(`Added ${v}`);
    });
    tile.replaceWith(form);
    form.elements.name.focus();
  });
  return tile;
}

// A second tap within a minute is usually a slip (or someone exploring), so ask first. Any later tap logs straight away.
const AGAIN_MINUTES = 1; // a second tap sooner than this asks first
let againAsk = null; // { itemId, minutes }

function renderAgainAsk() {
  const card = $('#againask');
  card.hidden = !againAsk;
  if (!againAsk) return;
  const it = itemById(againAsk.itemId), m = againAsk.minutes;
  const close = () => { againAsk = null; renderAgainAsk(); };
  card.replaceChildren(
    h('p', {}, `${it.name} again? You logged it ${m < 1 ? 'just now' : plural(Math.round(m), 'minute') + ' ago'}.`),
    h('div', { class: 'row' },
      h('button', { class: 'primary', onclick: () => { close(); logNow(it.id, true); } }, 'Log it again'),
      h('button', { class: 'secondary', onclick: close }, 'Cancel')));
}

function logNow(itemId, confirmed) {
  const last = Math.max(...db.entries.filter(e => e.itemId === itemId).map(e => Date.parse(e.ts)), 0);
  const minutes = (Date.now() - last) / 60000;
  if (!confirmed && last && minutes < AGAIN_MINUTES && minutes > -1) {
    againAsk = { itemId, minutes };
    lastLoggedId = null; gapAsk = null;
    hideToast(); // its Undo would make "you logged it just now" wrong
    renderAll();
    return;
  }
  againAsk = null;
  const e = { id: uid(), itemId, ts: isoLocal(new Date()), tagIds: [], note: '' };
  db.entries.push(e);
  save();
  navigator.vibrate?.(15);
  lastLoggedId = e.id;
  gapAsk = missedDays(itemById(itemId));
  renderAll();
  toast(`Logged ${itemById(itemId).name} · ${fmtWhen(e)}`, [
    ['Undo', () => removeEntry(e.id)],
    ['Edit', () => openEdit(e.id)],
  ]);
}

// "+ Add" chip that opens an input in place. The detail is saved to the list straight away
// (a hidden one with that name comes back) and handed to onAdd. Not a <form>: the edit sheet
// is already one, so Enter is handled here rather than submitting the sheet.
// Factors work best as a couple of words you can tap again, so a long entry is checked first: add it
// anyway, shorten it, or save it as a note on this log instead (onNote; without it, no check).
const looksLikeSentence = v => v.split(/\s+/).length > 3; // 4+ words

function detailInput(onAdd, onNote) {
  const input = h('input', { placeholder: 'e.g. Long drive', 'aria-label': 'New factor', autocomplete: 'off', enterkeyhint: 'done' });
  const nudge = h('div', { class: 'nudge', role: 'status', hidden: true });
  const add = v => {
    let t = db.tags.find(x => x.name.toLowerCase() === v.toLowerCase());
    if (t) t.archived = false; else db.tags.push(t = named(v));
    save();
    onAdd(t);
  };
  const submit = () => {
    const v = cleanName(input.value);
    if (!v) return input.focus();
    if (onNote && looksLikeSentence(v) && !db.tags.some(x => x.name.toLowerCase() === v.toLowerCase())) {
      nudge.hidden = false;
      nudge.replaceChildren(
        h('p', {}, 'That’s long for a factor. Short ones are easier to reuse.'),
        h('div', { class: 'row' },
          h('button', { type: 'button', class: 'secondary small', onclick: () => add(v) }, 'Add as factor'),
          h('button', { type: 'button', class: 'primary small', onclick: () => onNote(v) }, 'Save as note instead')));
      return;
    }
    add(v);
  };
  input.addEventListener('keydown', ev => { if (ev.key === 'Enter') { ev.preventDefault(); submit(); } });
  input.addEventListener('input', () => { nudge.hidden = true; });
  const wrap = h('div', { class: 'add-wrap' },
    h('div', { class: 'add-row' }, input, h('button', { type: 'button', class: 'primary', onclick: submit }, 'Add')), nudge);
  return [wrap, input];
}

function addDetailChip(onAdd, onNote) {
  const add = h('button', { type: 'button', class: 'chip add-chip' }, '+ Add');
  add.addEventListener('click', () => {
    const [row, input] = detailInput(onAdd, onNote);
    add.replaceWith(row);
    input.focus();
  });
  return add;
}

// A detail typed but not yet added when the person moves on (Save, Done) is added, not dropped.
const addTyped = sel => { if ($(`${sel} .add-row input`)?.value.trim()) $(`${sel} .add-row button`).click(); };

function renderTagRow() {
  const e = entryById(lastLoggedId);
  $('#tagrow').hidden = !e;
  if (!e) return;
  $('#tagrow-label').textContent = 'Possible factors';
  const onAdd = t => {
    if (!e.tagIds.includes(t.id)) e.tagIds.push(t.id);
    save();
    renderAll();
  };
  const onNote = text => {
    e.note = e.note ? `${e.note} · ${text}` : text;
    save();
    renderAll();
    toast('Saved as a note on this log');
  };
  // Their very first log: open the text box (no tap on "+ Add" needed) and explain details once.
  const firstTime = db.entries.length === 1;
  $('#tagrow-chips').replaceChildren(...[
    ...active(db.tags).map(t => chip(t.name, e.tagIds.includes(t.id), on => {
      e.tagIds = on ? [...e.tagIds, t.id] : e.tagIds.filter(id => id !== t.id);
      save();
      // Only the other screens: re-rendering this row would swap the chips under the person's finger.
      renderHistory();
      renderPatterns();
    })),
    firstTime ? detailInput(onAdd, onNote)[0] : addDetailChip(onAdd, onNote),
    firstTime && h('p', { class: 'hint tagrow-hint' }, 'Anything that might be connected, in a couple of words: stress, ' +
      'poor sleep, a late meal. Add one to reuse it next time. Patterns shows which come up most.'),
  ].filter(Boolean));
}
const dismissTagRow = () => { lastLoggedId = null; gapAsk = null; againAsk = null; renderTagRow(); renderGapAsk(); renderAgainAsk(); };

// Learned per item: once it has 3+ finished episodes that typically last one day
// (headaches, a drink), it has shown it doesn't run for days.
function lastsOneDay(it) {
  const done = episodesOf(it).filter(ep => ep.end < today());
  return done.length >= 3 && median(done.map(epLength)) === 1;
}

// First log of today after a 1–2 day gap: those days may just have been forgotten.
// Not asked for things that last one day.
function missedDays(it) {
  const t = today();
  if (lastsOneDay(it)) return null;
  const mine = db.entries.filter(e => e.itemId === it.id).map(e => dayNum(eDay(e)));
  if (mine.filter(n => n === t).length > 1) return null; // already asked at today's first log
  const days = new Set(mine);
  if (days.has(t - 1)) return null;
  const missing = days.has(t - 2) ? [t - 1] : days.has(t - 3) ? [t - 2, t - 1] : null;
  return missing && { itemId: it.id, missing };
}

function renderGapAsk() {
  const card = $('#gapask');
  card.hidden = !gapAsk;
  if (!gapAsk) return;
  const it = itemById(gapAsk.itemId);
  const names = gapAsk.missing.map(n => fmtDay(numDay(n), { weekday: 'short', month: 'short', day: 'numeric' })).join(' or ');
  const close = () => { gapAsk = null; renderGapAsk(); };
  card.replaceChildren(
    h('p', {}, `No ${it.name} logged ${names}. Was it still there?`),
    h('div', { class: 'row' },
      h('button', {
        class: 'primary', onclick: () => {
          const { missing } = gapAsk;
          for (const n of missing) {
            const [y, m, d] = numDay(n).split('-').map(Number);
            db.entries.push({ id: uid(), itemId: it.id, ts: isoLocal(new Date(y, m - 1, d, 12)), tagIds: [], note: 'Filled in' });
          }
          save();
          close();
          renderAll();
          toast(`Added ${plural(missing.length, 'day')} to this ${it.name} episode`);
        },
      }, gapAsk.missing.length > 1 ? 'Yes, add them' : 'Yes, add it'),
      h('button', { class: 'secondary', onclick: close }, 'No')));
}

function removeEntry(id) {
  db.entries = db.entries.filter(e => e.id !== id);
  if (lastLoggedId === id) { lastLoggedId = null; gapAsk = null; }
  save();
  renderAll();
}

/* ---------- Edit / add-past dialog ---------- */
let editingId = null, editTags = new Set();

function openEdit(id) {
  const e = id ? entryById(id) : null;
  editingId = id;
  $('#edit-title').textContent = e ? 'Edit entry' : 'Add past entry';
  $('#f-item').replaceChildren(...db.items.filter(it => !it.archived || it.id === e?.itemId)
    .map(it => h('option', { value: it.id, selected: it.id === e?.itemId }, it.name)));
  const ts = e ? e.ts : isoLocal(new Date());
  $('#f-date').value = ts.slice(0, 10);
  $('#f-time').value = ts.slice(11, 16);
  editTags = new Set(e ? e.tagIds : []);
  renderEditTags();
  $('#f-note').value = e?.note || '';
  $('#f-delete').hidden = !e;
  $('#edit').returnValue = '';
  $('#edit').showModal();
  // The dialog focuses its first field, and on iPhone a focused picker pops open. That suits
  // adding (pick the item first) but not editing, where people should see the whole entry.
  (e ? $('#edit-title') : $('#f-item')).focus();
}

function renderEditTags() {
  $('#f-tags').replaceChildren(...db.tags.filter(t => !t.archived || editTags.has(t.id))
    .map(t => chip(t.name, editTags.has(t.id), on => on ? editTags.add(t.id) : editTags.delete(t.id))),
    addDetailChip(t => { editTags.add(t.id); renderEditTags(); renderSettings(); renderTagRow(); },
      text => { const ta = $('#f-note'); ta.value = ta.value ? `${ta.value}\n${text}` : text; renderEditTags(); ta.focus(); }));
}

$('#edit').addEventListener('close', () => {
  if ($('#edit').returnValue !== 'save') return;
  addTyped('#f-tags');
  const input = `${$('#f-date').value}T${$('#f-time').value}`;
  const d = new Date(input);
  if (!$('#f-item').value || isNaN(d)) return;
  const e = editingId ? entryById(editingId) : { id: uid() };
  // Keep the original string (and its UTC offset) if the time wasn't touched.
  if (!e.ts || e.ts.slice(0, 16) !== input) e.ts = isoLocal(d);
  e.itemId = $('#f-item').value;
  e.tagIds = [...editTags];
  e.note = $('#f-note').value.trim();
  if (!editingId) db.entries.push(e);
  save();
  renderAll();
  toast(editingId ? 'Saved' : `Added ${itemById(e.itemId).name} · ${fmtWhen(e, true)}`);
});

$('#f-delete').addEventListener('click', () => {
  if (!confirm('Delete this entry?')) return;
  $('#edit').close();
  removeEntry(editingId);
  toast('Deleted');
});

/* ---------- History view ---------- */
let historyLimit = 200;

// Inline icons (stroke follows the button's colour).
function svgIcon(path) {
  const span = h('span');
  span.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`;
  return span.firstChild;
}
const PENCIL = 'M17 3a2.8 2.8 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z';
const UP = 'M12 19V5M5 12l7-7 7 7';
const DOWN = 'M12 5v14M5 12l7 7 7-7';
const EYE = 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12Zm10 3a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z';
const EYE_OFF = 'M3 3l18 18M10.6 10.6a2 2 0 0 0 2.8 2.8M9.9 5.1A10 10 0 0 1 12 5c6 0 10 7 10 7a17 17 0 0 1-3 3.6M6.6 6.6C3.8 8.3 2 12 2 12s4 7 10 7a9.7 9.7 0 0 0 5.4-1.6';
const TRASH = 'M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2m3 0v14a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V6m5 5v6m4-6v6';

/* ---------- Theme: Auto (follow the phone), Dark or Light ----------
 * Auto is the default. The header has a one-tap toggle to the other theme; Settings → Theme
 * offers all three, including going back to Auto. theme.js applies a saved choice before the
 * page draws. The choice is per device, so it lives in localStorage. */
const THEME_KEY = 'healthlog.theme';
const SUN = 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8ZM12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4';
const MOON = 'M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z';
const themeMetas = [...document.querySelectorAll('meta[name="theme-color"]')].map(m => [m, m.content]);
const systemDark = matchMedia('(prefers-color-scheme: dark)');

// Half-filled circle for Auto: stroke icons can't fill, so this one is built by hand.
function autoIcon() {
  const span = h('span');
  span.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 3a9 9 0 0 0 0 18Z" fill="currentColor"/></svg>';
  return span.firstChild;
}

function themeChoice() {
  const t = document.documentElement.dataset.theme;
  return t === 'light' || t === 'dark' ? t : 'auto';
}
const effectiveTheme = () => themeChoice() === 'auto' ? (systemDark.matches ? 'dark' : 'light') : themeChoice();

function setTheme(t) {
  if (t === 'auto') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = t;
  try { t === 'auto' ? localStorage.removeItem(THEME_KEY) : localStorage.setItem(THEME_KEY, t); } catch { /* per-device nicety only */ }
  // A chosen theme paints the browser chrome to match; Auto restores the media-based pair.
  for (const [m, original] of themeMetas) m.content = t === 'light' ? '#f8fafc' : t === 'dark' ? '#0b1120' : original;
  renderTheme();
}

function renderTheme() {
  // Header: the icon shows where a tap takes you (a moon in light mode, a sun in dark).
  const toDark = effectiveTheme() === 'light';
  const label = toDark ? 'Switch to dark theme' : 'Switch to light theme';
  const btn = $('#theme-toggle');
  btn.replaceChildren(svgIcon(toDark ? MOON : SUN));
  btn.setAttribute('aria-label', label);
  btn.title = label;
  btn.onclick = () => setTheme(toDark ? 'dark' : 'light');
  // Settings: Auto · Dark · Light, the current one bold and the others links.
  const now = themeChoice();
  $('#theme-options').replaceChildren(...[['auto', 'Auto'], ['dark', 'Dark'], ['light', 'Light']].map(([t, label]) =>
    h('button', { class: 'theme-option', role: 'radio', 'aria-checked': String(t === now), onclick: () => setTheme(t) },
      t === 'auto' ? autoIcon() : svgIcon(t === 'dark' ? MOON : SUN), h('span', {}, label))));
}
// On Auto, follow the phone switching between light and dark while the app is open.
systemDark.addEventListener?.('change', () => renderTheme());

function renderHistory() {
  const out = $('#history');
  const sorted = [...db.entries].sort(byNewest);
  if (!sorted.length) return out.replaceChildren(h('p', { class: 'empty' }, 'Nothing logged yet.'));
  const nodes = [];
  let day = null;
  for (const e of sorted.slice(0, historyLimit)) {
    if (eDay(e) !== day) {
      day = eDay(e);
      nodes.push(h('div', { class: 'day-head' }, fmtDay(day, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })));
    }
    const tags = e.tagIds.map(id => tagById(id)?.name).filter(Boolean).join(', ');
    const name = itemById(e.itemId)?.name ?? '(deleted item)';
    const what = `${name} · ${fmtWhen(e, true)}`;
    // The whole row opens the sheet; the pencil just signals that it can be edited.
    nodes.push(h('div', { class: 'entry-row' },
      h('button', { class: 'entry', onclick: () => openEdit(e.id) },
        h('span', { class: 'time' }, eTime(e)),
        h('span', { class: 'name' }, name),
        (tags || e.note) && h('span', { class: 'meta' }, [tags, e.note].filter(Boolean).join(' · '))),
      h('button', { class: 'icon-btn row-icon', 'aria-label': `Edit ${what}`, onclick: () => openEdit(e.id) }, svgIcon(PENCIL)),
      h('button', { class: 'icon-btn row-icon row-del', 'aria-label': `Delete ${what}`, onclick: () => {
        removeEntry(e.id);
        toast(`Deleted ${what}`, [['Undo', () => { db.entries.push(e); save(); renderAll(); }]]);
      } }, svgIcon(TRASH))));
  }
  if (sorted.length > historyLimit) {
    nodes.push(h('button', { class: 'secondary', onclick: () => { historyLimit += 200; renderHistory(); } },
      `Show more (${sorted.length - historyLimit} older)`));
  }
  out.replaceChildren(...nodes);
}

/* ---------- Patterns view ---------- */
let precede = { symptomId: null, window: 1 };

// Hidden things you track (and hidden details) stay out of Patterns, as they do the Log screen,
// unless "Include them" is tapped. That lasts until the app is closed, so hidden stays the default.
let showHidden = false;
const shownTag = t => t && (showHidden || !t.archived);
const nameLabel = it => [it.name, it.archived && h('small', { class: 'meta' }, ' (hidden)')];

function renderPatterns() {
  const out = $('#patterns');
  const used = it => db.entries.some(e => e.itemId === it.id);
  const hidden = [...db.items.filter(it => it.archived && used(it)),
    ...db.tags.filter(t => t.archived && db.entries.some(e => e.tagIds.includes(t.id)))];
  const note = hidden.length ? h('p', { class: 'hint hidden-note' },
    `${showHidden ? 'Including hidden' : 'Hidden, so not shown'}: ${hidden.map(x => x.name).join(', ')}. `,
    h('button', { class: 'link-btn', onclick: () => { showHidden = !showHidden; renderPatterns(); } },
      showHidden ? 'Leave them out' : 'Include them')) : null;
  const items = db.items.filter(it => (showHidden || !it.archived) && (!it.archived || used(it)));
  if (!db.entries.some(e => items.some(it => it.id === e.itemId))) {
    return out.replaceChildren(...[h('p', { class: 'empty' }, 'Log a few entries and patterns will show up here.'), note].filter(Boolean));
  }
  const byItem = new Map(items.map(it => [it.id, db.entries.filter(e => e.itemId === it.id)]));
  // The per-thing charts come first: they're what most people look for. The comparison is last.
  out.replaceChildren(...[note, monthSummary(items, byItem), scaleSwitch(),
    ...items.map(it => itemCard(it, byItem.get(it.id))), precedeCard(items)].filter(Boolean));
}

function monthSummary(items, byItem) {
  const now = new Date();
  const thisM = todayKey().slice(0, 7);
  const prev = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const prevM = `${prev.getFullYear()}-${pad(prev.getMonth() + 1)}`;
  const monthName = d => d.toLocaleDateString(undefined, { month: 'long' });
  const stat = (entries, m) => {
    const inMonth = entries.filter(e => e.ts.startsWith(m));
    const days = new Set(inMonth.map(eDay)).size;
    // "3 days" and "(4 logs)" each stay in one piece; only the gap between them can wrap.
    return [h('span', { class: 'nowrap' }, plural(days, 'day')),
      ...(inMonth.length !== days ? [' ', h('small', { class: 'nowrap' }, `(${inMonth.length} logs)`)] : [])];
  };
  return h('div', { class: 'card table-wrap' },
    h('table', { class: 'summary' },
      h('thead', {}, h('tr', {}, h('th', {}, ''), h('th', {}, monthName(now)), h('th', {}, monthName(prev)))),
      h('tbody', {}, items.map(it => h('tr', {},
        h('th', {}, nameLabel(it)),
        h('td', {}, stat(byItem.get(it.id), thisM)),
        h('td', {}, stat(byItem.get(it.id), prevM)))))));
}

function scaleSwitch() {
  return h('div', { class: 'seg', role: 'group', 'aria-label': 'Chart period' },
    ['week', 'month', 'year'].map(s => h('button', {
      'aria-pressed': String(s === scale),
      onclick: () => {
        scale = s;
        try { localStorage.setItem(UI_KEY, s); } catch { /* not critical */ }
        renderPatterns();
      },
    }, s[0].toUpperCase() + s.slice(1))));
}

/* Chart periods for the current scale, oldest first: { from, to (dayNums, inclusive), top, bottom }.
 * Labels are two short lines, e.g. "Sep" over "7" (week) or "Jan" over "’26" (month), so they fit 12 across. */
function periods() {
  const t = today(), [ty, tm] = todayKey().split('-').map(Number);
  if (scale === 'week') {
    const monday = t - (new Date(t * 864e5).getUTCDay() + 6) % 7;
    return Array.from({ length: 12 }, (_, i) => {
      const from = monday - (11 - i) * 7, k = numDay(from), d = +k.slice(8);
      return { from, to: from + 6, top: i === 0 || d <= 7 ? fmtDay(k, { month: 'short' }) : '', bottom: String(d) };
    });
  }
  if (scale === 'month') {
    return Array.from({ length: 12 }, (_, i) => {
      const m = ty * 12 + tm - 1 - (11 - i), y = Math.floor(m / 12), mo = m % 12;
      const from = Date.UTC(y, mo, 1) / 864e5, to = Date.UTC(y, mo + 1, 1) / 864e5 - 1;
      return { from, to, top: fmtDay(numDay(from), { month: 'short' }), bottom: i === 0 || mo === 0 ? `’${String(y).slice(2)}` : '' };
    });
  }
  const firstYear = Math.max(ty - 9, Math.min(...db.entries.map(e => +e.ts.slice(0, 4))));
  return Array.from({ length: ty - firstYear + 1 }, (_, i) => ({
    from: Date.UTC(firstYear + i, 0, 1) / 864e5, to: Date.UTC(firstYear + i + 1, 0, 1) / 864e5 - 1, top: String(firstYear + i), bottom: '',
  }));
}

function itemCard(it, entries) {
  // Bars count days with the item, not taps: three inhaler puffs on one day count once.
  const days = [...new Set(entries.map(e => dayNum(eDay(e))))];
  const ps = periods();
  const counts = ps.map(p => days.filter(n => n >= p.from && n <= p.to).length);
  const max = Math.max(1, ...counts);
  const bars = h('div', { class: 'bars', role: 'img', 'aria-label': `${it.name}, days per ${scale}: ${counts.join(', ')}` },
    counts.map((c, i) => {
      const bar = h('div', { class: 'bar' });
      bar.style.height = `${(c / max) * 100}%`;
      return h('div', { class: 'col' },
        h('span', { class: 'v' }, c || ''),
        h('div', { class: 'track' }, bar),
        h('span', { class: 'x' }, h('span', {}, ps[i].top || '\u00a0'), ps.some(p => p.bottom) && h('span', {}, ps[i].bottom || '\u00a0')));
    }));

  const tagCounts = new Map();
  for (const e of entries) for (const id of e.tagIds) tagCounts.set(id, (tagCounts.get(id) || 0) + 1);
  const top = [...tagCounts].filter(([id]) => shownTag(tagById(id))).sort((a, b) => b[1] - a[1]).slice(0, 5);

  return h('div', { class: 'card' },
    h('h3', {}, nameLabel(it), ` · days per ${scale}`),
    bars,
    episodeSection(it),
    h('strong', {}, 'Most common factors'),
    top.length
      ? h('ol', { class: 'taglist' }, top.map(([id, n]) =>
          h('li', {}, `${tagById(id).name}: ${n} of ${plural(entries.length, 'log')} (${Math.round((n / entries.length) * 100)}%)`)))
      : h('p', { class: 'hint' }, 'No factors yet.'),
    notesLink(it, entries));
}

// "Show notes (N)" at the bottom of a card, only when that thing has notes. The notes open in a
// sheet from the bottom of the screen, newest first.
const notesOf = entries => entries.filter(e => e.note && e.note.trim()).sort(byNewest);
function notesLink(it, entries) {
  const n = notesOf(entries).length;
  return n ? h('button', { class: 'link-btn show-notes', onclick: () => openNotes(it) }, `Show notes (${n})`) : null;
}
function openNotes(it) {
  const notes = notesOf(db.entries.filter(e => e.itemId === it.id));
  $('#notes-title').textContent = `Notes · ${it.name}`;
  $('#notes-list').replaceChildren(...notes.map(e => h('li', {},
    h('time', { datetime: e.ts }, fmtWhen(e, true)),
    h('p', {}, e.note))));
  $('#notes-sheet').showModal();
  $('#notes-list').scrollTop = 0; // the list is what scrolls
}
$('#notes-close').addEventListener('click', () => $('#notes-sheet').close());
// A tap on the dimmed area (the dialog itself, outside its body) closes it too.
$('#notes-sheet').addEventListener('click', ev => { if (ev.target === ev.currentTarget) ev.currentTarget.close(); });

const median = xs => {
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
};

function episodeSection(it) {
  const eps = episodesOf(it);
  // No runs of days yet: explain what this section will show, until it's clear the item lasts one day.
  if (!eps.some(ep => epLength(ep) > 1)) return lastsOneDay(it) ? null : h('div', { class: 'episodes' },
    h('strong', {}, 'Episodes'),
    h('p', { class: 'hint' }, 'If it lasts more than a day, tap it each day. Days in a row become one episode, so you\'ll see ' +
      'how long they last and how far apart they are, which is what a doctor will ask.'));
  const last = eps.at(-1), ongoing = isOngoing(last);
  const done = ongoing ? eps.slice(0, -1) : eps; // an open episode's length isn't known yet
  const between = eps.slice(1).map((ep, i) => ep.start - eps[i].end - 1);
  const thisYear = todayKey().slice(0, 4);
  const fmt = n => { const k = numDay(n); return fmtDay(k, { month: 'short', day: 'numeric', ...(k.startsWith(thisYear) ? {} : { year: 'numeric' }) }); };

  const lines = [
    ongoing ? `Ongoing: day ${today() - last.start + 1}.` : `${plural(today() - last.end, 'day')} since the last one ended.`,
    done.length && `${plural(eps.length, 'episode')}. Typically ${plural(median(done.map(epLength)), 'day')}, longest ${plural(Math.max(...done.map(epLength)), 'day')}.`,
    between.length && `Typically ${plural(median(between), 'day')} between episodes.`,
  ].filter(Boolean);

  // The dated list earns its place only when episodes span days; for one-day items the chart
  // above already shows when, so the stat lines are enough.
  const recent = median(done.length ? done.map(epLength) : [1]) > 1 ? eps.slice(-5).reverse() : [];
  return h('div', { class: 'episodes' },
    h('strong', {}, 'Episodes'),
    lines.map(l => h('p', { class: 'ep-stat' }, l)),
    recent.length > 0 && h('ul', { class: 'ep-list' }, recent.map(ep => {
      const tags = [...ep.tagIds].map(tagById).filter(shownTag).map(t => t.name).join(', ');
      const range = ep.start === ep.end ? fmt(ep.start) : `${fmt(ep.start)} – ${fmt(ep.end)}`;
      const len = ongoing && ep === last ? `day ${today() - ep.start + 1}, ongoing` : plural(epLength(ep), 'day');
      return h('li', {}, h('span', { class: 'ep-range' }, range), ` · ${len} · ${plural(ep.logs, 'log')}`, tags && h('span', { class: 'meta' }, ` · ${tags}`));
    })),
    recent.length > 0 && eps.length > recent.length && h('p', { class: 'hint' }, `…and ${eps.length - recent.length} earlier.`));
}

/* "What comes before it?": for each other item, how often it was logged in the window before
 * a symptom episode started, compared with how often it was logged before any day at all.
 * Only each episode's first day counts: what happened on day 5 of a flare isn't a trigger. */
// Chance that at least k of n episodes would land on a "covered" day if the thing were unrelated,
// when a random day is covered with probability p (the upper tail of a binomial).
const logFact = [0]; for (let i = 1; i <= 400; i++) logFact[i] = logFact[i - 1] + Math.log(i);
function tailChance(k, n, p) {
  if (k <= 0 || p >= 1) return 1;
  if (p <= 0) return 0;
  let sum = 0;
  for (let i = k; i <= n; i++) sum += Math.exp(logFact[n] - logFact[i] - logFact[n - i] + i * Math.log(p) + (n - i) * Math.log(1 - p));
  return Math.min(1, sum);
}

// A plain verdict, honest about small numbers: under 5 episodes nothing is called either way.
function verdictOf(n, hit, chance) {
  if (n < 5) return ['soon', 'Too soon to tell'];
  if (hit >= 3 && chance < 0.05) return ['linked', 'Looks linked'];
  if (hit >= 2 && chance < 0.15) return ['maybe', 'Might be linked'];
  return ['none', 'No clear link'];
}

const WINDOW_LABELS = [[0, 'The same day only'], [1, 'The same day or the day before'], [2, 'Same day or up to 2 days before'],
  [3, 'Same day or up to 3 days before'], [5, 'Same day or up to 5 days before']];
const windowTail = w => w === 0 ? 'the same day' : w === 1 ? 'the same day or the day before' : `the same day or up to ${w} days before`;
const pctText = (a, b) => !b ? '' : a === 0 ? '0%' : a / b < 0.01 ? 'under 1%' : `${Math.round(100 * a / b)}%`;
const dayWord = n => n === 1 ? 'day' : 'days';
// Which days count as "with it": the day it was logged, plus the days after, as far as the window reaches.
const withDays = w => w === 0 ? 'Days you logged it' : w === 1 ? 'Days you logged it, and the day after' : `Days you logged it, and the next ${w} days`;
const withDaysInline = w => w === 0 ? 'you logged it' : w === 1 ? 'you logged it or the day after' : `you logged it or in the next ${w} days`;

function precedeCard(items) {
  const withData = items.filter(it => db.entries.some(e => e.itemId === it.id));
  if (withData.length < 2) {
    return h('div', { class: 'card' }, h('h3', {}, 'What tends to come before it?'),
      h('p', { class: 'hint' }, 'Track a few things, like Exercise or a late meal, and this will show which ones tend to come before your symptoms.'));
  }
  if (!withData.some(it => it.id === precede.symptomId)) precede.symptomId = withData[0].id;

  const t = today();
  const daysOf = id => new Set(db.entries.filter(e => e.itemId === id).map(e => dayNum(eDay(e))));
  const sym = itemById(precede.symptomId);
  const symEpisodes = episodesOf(sym).map(ep => ep.start);
  const symFirst = Math.min(...daysOf(sym.id));
  const w = precede.window;
  const thisYear = todayKey().slice(0, 4);
  const fmt = n => { const k = numDay(n); return fmtDay(k, { month: 'short', day: 'numeric', ...(k.startsWith(thisYear) ? {} : { year: 'numeric' }) }); };

  // Each thing is judged only over the days since it was first logged (and the symptom was being
  // logged): before that, nobody knows whether it was there, and counting those days as "without it"
  // makes a newly tracked thing look far more telling than it is.
  const rows = withData.filter(it => it.id !== sym.id).map(it => {
    const ex = daysOf(it.id);
    const from = Math.max(symFirst, Math.min(...ex), t - 364);
    const exposed = n => { for (let k = 0; k <= w; k++) if (ex.has(n - k)) return true; return false; };
    const episodes = symEpisodes.filter(n => n >= from && n <= t);
    const hit = episodes.filter(exposed).length;
    let covered = 0;
    for (let n = from; n <= t; n++) if (exposed(n)) covered++;
    const p = covered / (t - from + 1), n = episodes.length;
    const chance = n ? tailChance(hit, n, p) : 1;
    return { it, from, n, hit, covered, other: t - from + 1 - covered, p, chance, verdict: verdictOf(n, hit, chance) };
  }).sort((a, b) => a.chance - b.chance || b.hit - a.hit);

  const lines = rows.filter(r => r.n && r.covered).slice(0, 3).map(r => {
    const rest = r.n - r.hit;
    return `${r.it.name}: ${sym.name} started on ${r.hit} of the ${r.covered} ${dayWord(r.covered)} ${withDaysInline(w)} (${pctText(r.hit, r.covered)})`
      + (r.other ? `, versus ${rest} of the other ${r.other} ${dayWord(r.other)} (${pctText(rest, r.other)}).` : '.')
      + ` Counted since ${fmt(r.from)}.`;
  });
  const anySmall = rows.some(r => r.n && r.n < 5);
  const summary = lines.length ? [`${sym.name} and what came before it (from Health Log).`, '', ...lines, '',
    anySmall ? 'That is too few episodes to be sure. A link would not prove a cause.' : 'A link would not prove a cause.'].join('\n') : '';

  const copy = async () => {
    try { await navigator.clipboard.writeText(summary); toast('Copied'); }
    catch {
      if (navigator.share) { try { await navigator.share({ text: summary }); } catch { /* cancelled */ } }
      else toast('Couldn’t copy. Select the text and copy it instead.');
    }
  };

  return h('div', { class: 'card' },
    h('h3', {}, 'What tends to come before it?'),
    h('label', { class: 'field-label' }, 'Look at',
      h('select', { onchange: ev => { precede.symptomId = ev.target.value; renderPatterns(); } },
        withData.map(it => h('option', { value: it.id, selected: it.id === sym.id }, it.name)))),
    h('label', { class: 'field-label' }, 'Count a thing if it was logged',
      h('select', { onchange: ev => { precede.window = +ev.target.value; renderPatterns(); } },
        WINDOW_LABELS.map(([v, l]) => h('option', { value: v, selected: v === w }, l)))),
    h('p', { class: 'hint' }, `A thing may be linked if ${sym.name} starts much more often on the first line than on the second. Each thing is compared only over the days since you first logged it.`),
    rows.map(r => h('div', { class: 'precede-row' },
      h('div', { class: 'precede-head' }, h('strong', {}, r.it.name), h('span', { class: `verdict ${r.verdict[0]}` }, r.verdict[1])),
      r.n > 0 && r.covered > 0
        ? [h('p', { class: 'meta' }, `${sym.name} started on:`),
           h('div', { class: 'stat' }, h('span', {}, withDays(w)), h('span', {}, h('b', {}, pctText(r.hit, r.covered)), ` (${r.hit} of ${r.covered})`)),
           r.other > 0 && h('div', { class: 'stat' }, h('span', {}, 'All other days'), h('span', {}, h('b', {}, pctText(r.n - r.hit, r.other)), ` (${r.n - r.hit} of ${r.other})`)),
           h('p', { class: 'meta' }, `Counted since ${fmt(r.from)}.`)]
        : h('p', { class: 'precede-text' }, r.n === 0 ? `Since ${fmt(r.from)} there haven’t been any ${sym.name} episodes to compare.` : `Not logged since ${fmt(r.from)}, so there’s nothing to compare.`))),
    h('p', { class: 'hint' }, 'A link is not a cause. It only works if you tap each thing every time it happens, not just on bad days.'),
    summary && h('hr', { class: 'rule' }),
    summary && h('div', { class: 'doctor' },
      h('strong', {}, 'For your doctor'),
      h('p', { class: 'doctor-note' }, summary),
      h('button', { class: 'secondary small', onclick: copy }, 'Copy summary')));
}

/* ---------- Settings view ---------- */
const cleanName = s => s.replace(/;/g, ',').trim(); // ';' separates tags in the CSV
const nameTaken = (list, name, self) => list.some(x => x !== self && x.name.toLowerCase() === name.toLowerCase());

let deleting = null; // id of the hidden row whose delete confirmation is open
let merging = null;  // { id, into }: a row renamed to another one's name, awaiting "Merge?"

function renderList(list, el) {
  // One container per row, like History: the name is edited in place, small icons sit at the right.
  // Hidden rows swap the arrows for Delete: hiding first is the step that keeps deleting deliberate.
  const icon = (path, label, onclick, extra = {}) =>
    h('button', { class: 'icon-btn row-icon', 'aria-label': label, title: label, onclick, ...extra }, svgIcon(path));
  el.replaceChildren(...list.map((x, i) => h('div', { class: 'list-item' },
    h('div', { class: 'list-row' + (x.archived ? ' archived' : '') },
      h('input', {
        value: x.name, 'aria-label': 'Name',
        onchange: ev => {
          const v = cleanName(ev.target.value);
          const into = v && list.find(o => o !== x && o.name.toLowerCase() === v.toLowerCase());
          if (into) { merging = { id: x.id, into: into.id }; deleting = null; return renderSettings(); }
          if (v) { x.name = v; save(); renderAll(); } else ev.target.value = x.name;
        },
      }),
      // Kept together so that, when the row is too narrow, they wrap as one group under the name.
      h('div', { class: 'row-actions' },
        !x.archived && icon(UP, `Move ${x.name} up`, () => move(list, i, -1), { disabled: i === 0 }),
        !x.archived && icon(DOWN, `Move ${x.name} down`, () => move(list, i, 1), { disabled: i === list.length - 1 }),
        // Hidden items leave the Log screen / details row; their history stays.
        icon(x.archived ? EYE : EYE_OFF, `${x.archived ? 'Show' : 'Hide'} ${x.name}`,
          () => { x.archived = !x.archived; deleting = merging = null; save(); renderAll(); }),
        x.archived && icon(TRASH, `Delete ${x.name}`, () => askDelete(list, x), { class: 'icon-btn row-icon row-del' }))),
    deleting === x.id && deleteConfirm(list, x),
    merging?.id === x.id && mergeConfirm(list, x, list.find(o => o.id === merging.into)))));
}

// Renaming to another one's name (e.g. Headaches → Headache) offers to merge them: the entries
// move over and the renamed one goes. The one already there keeps its name and place.
function mergeConfirm(list, from, into) {
  const n = usedBy(list, from).length, entries = `${n} ${n === 1 ? 'entry' : 'entries'}`;
  const detail = !n ? `${from.name} has no entries, so it’s simply removed.`
    : isItemList(list) ? `Its ${entries} move to ${into.name}, and ${from.name} is removed. This can’t be undone.`
    : `It’s on ${entries}; they’ll have ${into.name} instead, and ${from.name} is removed. This can’t be undone.`;
  return h('div', { class: 'card merge-confirm', role: 'alertdialog', 'aria-label': `Merge ${from.name} into ${into.name}?` },
    h('p', {}, h('strong', {}, `Merge ${from.name} into ${into.name}?`)),
    h('p', {}, detail),
    h('div', { class: 'row' },
      h('button', { class: 'primary', onclick: () => {
        for (const e of db.entries) {
          if (isItemList(list)) { if (e.itemId === from.id) e.itemId = into.id; }
          else if (e.tagIds.includes(from.id)) e.tagIds = [...new Set(e.tagIds.map(id => id === from.id ? into.id : id))];
        }
        // Merging a visible one never makes it vanish: a hidden target comes back, in its place.
        if (!from.archived && into.archived) {
          into.archived = false;
          list.splice(list.indexOf(into), 1);
          list.splice(list.indexOf(from), 0, into);
        }
        list.splice(list.indexOf(from), 1);
        merging = null;
        save();
        renderAll();
        toast(`Merged into ${into.name}`);
      } }, 'Merge'),
      h('button', { class: 'secondary', onclick: () => { merging = null; renderSettings(); } }, 'Cancel')));
}

const isItemList = list => list === db.items;
const usedBy = (list, x) => db.entries.filter(e => isItemList(list) ? e.itemId === x.id : e.tagIds.includes(x.id));

// Unused: delete at once, with Undo (nothing is lost). Used: confirm first, saying what goes.
function askDelete(list, x) {
  merging = null;
  if (usedBy(list, x).length) { deleting = x.id; return renderSettings(); }
  const i = list.indexOf(x);
  list.splice(i, 1);
  deleting = null;
  save();
  renderAll();
  toast(`Deleted ${x.name}`, [['Undo', () => { list.splice(Math.min(i, list.length), 0, x); save(); renderAll(); }]]);
}

function deleteConfirm(list, x) {
  const n = usedBy(list, x).length, entries = `${n} ${n === 1 ? 'entry' : 'entries'}`;
  const [title, detail] = isItemList(list)
    ? [`Delete ${x.name} and its ${entries}?`, `This can’t be undone.${backupStale() ? ' Export a CSV first if you might want them back.' : ''}`]
    : [`Remove ${x.name}?`, `It’ll be taken off ${entries}; the entries themselves stay. This can’t be undone.`];
  return h('div', { class: 'card wipe del-confirm', role: 'alertdialog', 'aria-label': title },
    h('p', {}, h('strong', {}, title)),
    h('p', {}, detail),
    h('div', { class: 'row' },
      h('button', { class: 'danger-solid', onclick: () => {
        if (isItemList(list)) db.entries = db.entries.filter(e => e.itemId !== x.id);
        else for (const e of db.entries) e.tagIds = e.tagIds.filter(id => id !== x.id);
        if (!entryById(lastLoggedId)) { lastLoggedId = null; gapAsk = null; }
        list.splice(list.indexOf(x), 1);
        deleting = null;
        save();
        renderAll();
        toast(`${isItemList(list) ? 'Deleted' : 'Removed'} ${x.name}`);
      } }, isItemList(list) ? 'Delete' : 'Remove'),
      h('button', { class: 'secondary', onclick: () => { deleting = null; renderSettings(); } }, 'Cancel')));
}

// One line per row only while every name is fully visible; otherwise the whole list
// switches to name-above-buttons, so rows stay consistent.
function fitLists() {
  for (const el of document.querySelectorAll('.list')) {
    el.classList.remove('stacked');
    if (el.offsetParent === null) continue; // hidden: measured when Settings is shown
    const clipped = [...el.querySelectorAll('.list-row input')].some(i => i.scrollWidth > i.clientWidth + 1);
    el.classList.toggle('stacked', clipped);
  }
}

// Hidden ones sink to the bottom of their list, keeping their order. Done on opening Settings
// rather than on the tap itself, so a Hide stays where it is and can be undone with Show.
function sinkHidden() {
  let changed = false;
  for (const list of [db.items, db.tags]) {
    const sorted = [...list.filter(x => !x.archived), ...list.filter(x => x.archived)];
    if (sorted.some((x, i) => x !== list[i])) { list.splice(0, list.length, ...sorted); changed = true; }
  }
  if (changed) { save(); renderAll(); }
}

function move(list, i, d) {
  [list[i], list[i + d]] = [list[i + d], list[i]];
  save();
  renderAll();
}
// `checkLong`: ask before adding a name that looks like a sentence (used for factors).
function bindAdd(form, list, make, checkLong = false) {
  const nudge = checkLong ? h('div', { class: 'nudge', role: 'status', hidden: true }) : null;
  if (nudge) {
    form.after(nudge);
    form.elements.name.addEventListener('input', () => { nudge.hidden = true; });
  }
  const add = v => {
    const firstHidden = list.findIndex(x => x.archived); // new ones go above the hidden ones
    list.splice(firstHidden < 0 ? list.length : firstHidden, 0, make(v));
    save();
    form.reset();
    if (nudge) nudge.hidden = true;
    renderAll();
  };
  form.addEventListener('submit', ev => {
    ev.preventDefault();
    const v = cleanName(form.elements.name.value);
    if (!v) return;
    if (nameTaken(list, v)) return toast(`“${v}” is already here`);
    if (nudge && looksLikeSentence(v)) {
      nudge.hidden = false;
      nudge.replaceChildren(
        h('p', {}, 'That’s long for a factor. Short ones are easier to reuse; longer thoughts fit better in a note when you log.'),
        h('div', { class: 'row' },
          h('button', { type: 'button', class: 'secondary small', onclick: () => add(v) }, 'Add as factor'),
          h('button', { type: 'button', class: 'primary small', onclick: () => { nudge.hidden = true; form.elements.name.focus(); } }, 'Shorten it')));
      return;
    }
    add(v);
  });
}
bindAdd($('#add-item'), db.items, named);
bindAdd($('#add-tag'), db.tags, named, true);

const exportAge = () => db.lastExport ? Math.floor((Date.now() - Date.parse(db.lastExport)) / 864e5) : null;
// Nag only once there's something worth losing: 30 days since the last export,
// or (never exported) the oldest entry is over two weeks old.
function backupStale() {
  const days = exportAge(), oldest = Math.min(...db.entries.map(e => Date.parse(e.ts)));
  return db.entries.length > 0 && (days === null ? Date.now() - oldest > 14 * 864e5 : days > 30);
}

function renderSettings() {
  renderList(db.items, $('#items-list'));
  renderList(db.tags, $('#tags-list'));
  fitLists();
  const days = exportAge(), stale = backupStale();
  $('#backup-status').textContent = days === null ? 'No backup yet. Export one so your log lives somewhere besides this phone.'
    : `Last backup: ${days === 0 ? 'today' : plural(days, 'day') + ' ago'}.`;
  const n = db.entries.length, first = n && db.entries.map(e => e.ts).sort()[0];
  $('#storage-summary').replaceChildren(h('strong', {}, 'On this phone'), h('br'),
    n ? `${n} ${n === 1 ? 'entry' : 'entries'} since ${fmtDay(first.slice(0, 10), { month: 'long', year: 'numeric' })}` : 'Nothing logged yet.');
  $('#backup-status').classList.toggle('warn', stale);
  showVersion();
  document.querySelector('[data-view="settings"]').classList.toggle('warn', stale);
}

/* ---------- CSV export / import ---------- */
const CSV_HEADER = ['timestamp', 'item', 'tags', 'note'];
const csvCell = s => /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;

async function exportCSV() {
  const rows = [...db.entries].sort((a, b) => -byNewest(a, b)).map(e => [
    e.ts, itemById(e.itemId)?.name ?? '', e.tagIds.map(id => tagById(id)?.name).filter(Boolean).join('; '), e.note || '']);
  const csv = '\ufeff' + [CSV_HEADER, ...rows].map(r => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
  const file = new File([csv], `health-log-${todayKey()}.csv`, { type: 'text/csv' });
  // On phones the share sheet is the useful path (Files, AirDrop, Mail); elsewhere download.
  // Say only what actually happened: a finished share is saved; a download has only started
  // (iPhone Home Screen apps can drop downloads silently), so ask people to check.
  let msg = 'Backup saved';
  if (matchMedia('(pointer: coarse)').matches && navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file] }); } catch (err) {
      if (err.name === 'AbortError') return toast('Cancelled, so nothing was saved');
      download(file); msg = 'Download started. Check the file is there before relying on it.';
    }
  } else { download(file); msg = 'Download started. Check the file is there before relying on it.'; }
  db.lastExport = new Date().toISOString();
  save();
  renderSettings();
  toast(msg);
}
function download(file) {
  const url = URL.createObjectURL(file);
  const a = h('a', { href: url, download: file.name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function parseCSV(text) {
  const rows = [];
  let row = [], cell = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (c !== '\r') cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

function findOrCreate(list, name, make) {
  const n = cleanName(name);
  let x = list.find(x => x.name.toLowerCase() === n.toLowerCase());
  if (!x) list.push(x = make(n));
  return x;
}

// Read a backup into plain rows, and work out which aren't here yet, without changing anything.
function readBackup(text) {
  const [header, ...rows] = parseCSV(text.replace(/^\ufeff/, ''));
  const col = Object.fromEntries((header || []).map((name, i) => [name.trim().toLowerCase(), i]));
  if (col.timestamp == null || col.item == null) return null;
  const key = (ts, name) => `${Date.parse(ts)}|${name.toLowerCase()}`;
  const seen = new Set(db.entries.map(e => key(e.ts, itemById(e.itemId)?.name ?? '')));
  const fresh = []; let total = 0, bad = 0;
  for (const r of rows) {
    let ts = (r[col.timestamp] || '').trim();
    const itemName = cleanName(r[col.item] || '');
    if (!ts && !itemName) continue; // blank line
    total++;
    // Accept "2026-10-06 14:32" (e.g. after a spreadsheet round-trip): treat as this device's local time.
    if (!/[+-]\d\d:\d\d$|Z$/.test(ts)) ts = isNaN(new Date(ts.replace(' ', 'T'))) ? '' : isoLocal(new Date(ts.replace(' ', 'T')));
    if (!ts || isNaN(Date.parse(ts)) || !itemName) { bad++; continue; }
    if (seen.has(key(ts, itemName))) continue;
    seen.add(key(ts, itemName));
    fresh.push({ ts, itemName, tagNames: (r[col.tags] || '').split(';').map(s => s.trim()).filter(Boolean), note: (r[col.note] || '').trim() });
  }
  return { fresh, total, bad, dupes: total - bad - fresh.length };
}

function addEntries(fresh) {
  for (const r of fresh) {
    const tagIds = r.tagNames.map(n => findOrCreate(db.tags, n, named).id);
    db.entries.push({ id: uid(), itemId: findOrCreate(db.items, r.itemName, named).id, ts: r.ts, tagIds: [...new Set(tagIds)], note: r.note });
  }
  save();
  renderAll();
}

// In Settings, show what's in the file and add nothing until confirmed. On first-launch setup,
// restoring is the whole point, so add straight away.
function importCSV(text) {
  const b = readBackup(text);
  if (!b) return toast('This file isn’t a Health Log backup.');
  const summary = (b.dupes ? ` · ${b.dupes} already here` : '') + (b.bad ? ` · ${b.bad} couldn’t be read` : '');
  const n = b.fresh.length, entries = `${n} ${n === 1 ? 'entry' : 'entries'}`;
  if (finishOnboarding || !n) {
    if (n) addEntries(b.fresh);
    finishOnboarding?.();
    return toast((n ? `Added ${entries}` : 'Nothing new') + summary);
  }
  const card = $('#import-confirm'), close = () => { card.hidden = true; card.replaceChildren(); };
  card.replaceChildren(
    h('p', { id: 'import-title' }, h('strong', {}, `Found ${b.total} ${b.total === 1 ? 'entry' : 'entries'} in this file`)),
    h('p', {}, n === b.total ? 'All of them are new.'
      : !b.bad ? `${n} ${n === 1 ? 'is' : 'are'} new; the rest are already here.`
      : [`${n} ${n === 1 ? 'is' : 'are'} new`, b.dupes && `${b.dupes} already here`, `${b.bad} couldn’t be read`]
          .filter(Boolean).join(', ').replace(/, ([^,]*)$/, ' and $1') + '.'),
    h('div', { class: 'row' },
      h('button', { class: 'primary', onclick: () => { close(); addEntries(b.fresh); toast(`Added ${entries}`); } }, `Add ${entries}`),
      h('button', { class: 'secondary', onclick: close }, 'Cancel')));
  card.hidden = false;
  card.scrollIntoView({ block: 'center' });
}

$('#export').addEventListener('click', exportCSV);
$('#import-btn').addEventListener('click', () => $('#import').click());
$('#import').addEventListener('change', async ev => {
  const f = ev.target.files[0];
  ev.target.value = '';
  if (f) importCSV(await f.text());
});

/* ---------- Navigation & wiring ---------- */
const TITLES = { log: 'Health Log', history: 'History', patterns: 'Patterns', settings: 'Settings', onboard: 'Health Log' };
function show(view) {
  for (const b of document.querySelectorAll('.tabs button')) {
    if (b.dataset.view === view) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  }
  for (const v of Object.keys(TITLES)) $(`#view-${v}`).hidden = v !== view;
  $('#title').textContent = TITLES[view];
  if (view !== 'log') dismissTagRow(); else fitGrid();
  if (view === 'settings') { deleting = merging = null; sinkHidden(); renderSettings(); }
  scrollTo(0, 0);
}
document.querySelectorAll('.tabs button').forEach(b => b.addEventListener('click', () => show(b.dataset.view)));
document.querySelectorAll('.add-past').forEach(b => b.addEventListener('click', () => openEdit(null)));
$('#tagrow-done').addEventListener('click', () => { addTyped('#tagrow-chips'); dismissTagRow(); });

function renderAll() {
  renderLog();
  renderGapAsk();
  renderAgainAsk();
  renderTagRow();
  renderHistory();
  renderPatterns();
  renderSettings();
}

// Coming back to the app later: refresh "this month" counts, drop the stale trigger row.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') { lastLoggedId = null; gapAsk = null; againAsk = null; renderAll(); }
});
// Another open tab changed the data.
addEventListener('storage', ev => {
  if (ev.key === KEY) location.reload(); // simplest way to pick up the new data everywhere
});

/* ---------- Onboarding ----------
 * Shown when this device has no saved data. A link like ?track=Heartburn,Spicy+food
 * pre-selects (or adds) items, so a shared link can carry a ready-made setup.
 */
let finishOnboarding = null; // set while the first-launch picker is showing

/* ---------- Install advice, tailored to the device ----------
 * Best effort from the user agent; menus move between versions, so wording names the button. */
function detectDevice() {
  const ua = navigator.userAgent;
  const ipad = /iPad/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const os = /iPhone|iPod/.test(ua) || ipad ? 'ios' : /Android/.test(ua) ? 'android' : 'desktop';
  // Browsers built into other apps (a link tapped in Instagram, Facebook, Gmail...) can't install.
  const inApp = /FBAN|FBAV|FB_IAB|Instagram|LinkedInApp|Line\/|GSA\/|MicroMessenger|Snapchat|Pinterest|Twitter/.test(ua)
    || (os === 'android' && /; wv\)/.test(ua));
  const browser = os === 'ios'
    ? (/CriOS/.test(ua) ? 'chrome' : /FxiOS|EdgiOS|OPiOS/.test(ua) ? 'other' : 'safari')
    : /SamsungBrowser/.test(ua) ? 'samsung' : /Firefox/.test(ua) ? 'firefox' : 'chrome';
  const installed = navigator.standalone || matchMedia('(display-mode: standalone)').matches;
  return { os, ipad, inApp, browser, installed };
}

// Chrome and Edge (Android and computers) offer their own install prompt; keep it for a button.
let installPrompt = null, renderInstallNote = () => {};
addEventListener('beforeinstallprompt', ev => { ev.preventDefault(); installPrompt = ev; renderInstallNote(); });
addEventListener('appinstalled', () => { installPrompt = null; $('#install-note').hidden = true; });

function installNote(dev) {
  const note = $('#install-note');
  const button = (cls = 'primary', label = 'Install') => h('button', { class: cls, onclick: async () => {
    const p = installPrompt; if (!p) return;
    p.prompt();
    const { outcome } = await p.userChoice.catch(() => ({}));
    if (outcome === 'accepted') { installPrompt = null; note.hidden = true; }
  } }, label);
  let kids = null;
  if (dev.installed) kids = null;
  else if (dev.inApp) kids = [
    h('h3', {}, 'Open this page in your browser first'),
    h('p', { class: 'hint' }, 'Links opened inside apps like Instagram, Facebook or Gmail use the app’s own browser, ' +
      'which can’t add Health Log to your ' + (dev.os === 'ios' ? 'Home Screen' : 'home screen') + ' and may not keep what you log.'),
    h('p', { class: 'hint' }, ...(dev.os === 'ios'
      ? ['Tap ⋯ or the share icon, then ', h('strong', {}, 'Open in Safari'), '.']
      : ['Tap ⋮, then ', h('strong', {}, 'Open in Chrome'), ' (or ', h('strong', {}, 'Open in browser'), ').']))];
  else if (dev.os === 'android') kids = [
    h('h3', {}, 'Install Health Log'),
    h('p', { class: 'hint' }, 'For one-tap access from your home screen. Optional: what you log is kept either way.'),
    installPrompt ? button() : h('p', { class: 'hint' }, ...({
      samsung: ['Open the menu ≡, then ', h('strong', {}, 'Add page to'), ' → ', h('strong', {}, 'Home screen'), '.'],
      firefox: ['Open the menu ⋮, then ', h('strong', {}, 'Install'), '.'],
    }[dev.browser] || ['Open the menu ⋮, then ', h('strong', {}, 'Add to Home screen'), ' (or ', h('strong', {}, 'Install app'), ').']))];
  else if (dev.os === 'desktop' && installPrompt) kids = [
    h('p', { class: 'hint' }, 'You can also install Health Log as an app on this computer. ', button('link-btn', 'Install app'))];
  note.hidden = !kids;
  note.classList.toggle('quiet', dev.os === 'desktop');
  if (kids) note.replaceChildren(...kids);
}

function onboard() {
  const sameName = (a, b) => a.toLowerCase() === b.toLowerCase();
  const pre = (new URLSearchParams(location.search).get('track') || '').split(',').map(cleanName).filter(Boolean);
  const names = [...SUGGESTED_ITEMS];
  for (const p of pre) if (!names.some(n => sameName(n, p))) names.push(p);
  const picked = new Set(names.filter(n => pre.some(p => sameName(n, p))));
  const pickState = () => { $('#ob-start').disabled = !picked.size; };
  const renderItems = () => {
    $('#ob-items').replaceChildren(...names.map(n => chip(n, picked.has(n), on => {
      on ? picked.add(n) : picked.delete(n);
      pickState();
    })));
    pickState();
  };
  renderItems();
  $('#ob-add').addEventListener('submit', ev => {
    ev.preventDefault();
    const v = cleanName(ev.target.elements.name.value);
    if (!v) return;
    const existing = names.find(n => sameName(n, v));
    picked.add(existing || (names.push(v), v));
    ev.target.reset();
    renderItems();
  });

  // Mutate in place: the Settings add-forms hold references to these arrays. Details aren't
  // picked at setup; the starters are just made available for the first "What else was going on?".
  const done = () => {
    db.tags.push(...SEED_TAGS.filter(t => !db.tags.some(x => sameName(x.name, t))).map(named));
    save();
    finishOnboarding = null;
    history.replaceState(null, '', location.pathname);
    document.body.classList.remove('onboarding');
    renderAll();
    show('log');
  };
  $('#ob-start').addEventListener('click', () => {
    db.items.push(...names.filter(n => picked.has(n)).map(named));
    done();
  });
  // Restoring a backup: the CSV brings its own items, so finish once it has imported something.
  $('#ob-import').addEventListener('click', () => $('#import').click());
  finishOnboarding = () => { if (db.entries.length) done(); };

  // How to install depends on the device. iPhone matters most: the Home Screen app keeps its own
  // data, separate from the browser, so setup waits for it there. Android and computers share data
  // between browser and installed app, so installing is an optional extra above setup.
  const dev = detectDevice();
  const needsInstall = dev.os === 'ios' && !dev.installed && !dev.inApp;
  $('#install-hint').hidden = !needsInstall;
  $('#picker').hidden = needsInstall;
  document.body.classList.toggle('installing', needsInstall); // the card has its own heading
  $('#share-where').textContent = {
    safari: dev.ipad ? '(at the top right of the screen)' : '(at the bottom of the screen, or in the ⋯ menu)',
    chrome: '(in the address bar at the top)',
    other: '(in the browser’s menu)',
  }[dev.browser] || '(in the browser’s menu)';
  $('#install-skip').addEventListener('click', () => {
    $('#install-hint').hidden = true;
    $('#picker').hidden = false;
    document.body.classList.remove('installing');
  });
  renderInstallNote = () => installNote(dev);
  renderInstallNote();

  document.body.classList.add('onboarding');
  show('onboard');
}

/* ---------- Delete all data ---------- */
$('#wipe').addEventListener('click', () => {
  const n = db.entries.length;
  $('#wipe-detail').textContent = `This erases ${n} ${n === 1 ? 'entry' : 'entries'} and everything you track. ` +
    (n && !db.lastExport ? 'You’ve never exported a backup. ' : '') + 'This can’t be undone.';
  $('#wipe').hidden = true;
  $('#wipe-confirm').hidden = false;
});
$('#wipe-no').addEventListener('click', () => { $('#wipe-confirm').hidden = true; $('#wipe').hidden = false; });
$('#wipe-yes').addEventListener('click', () => {
  try { localStorage.removeItem(KEY); localStorage.removeItem(UI_KEY); } catch { /* nothing to clear */ }
  location.replace(location.pathname); // reloads into first-launch setup
});

renderAll();
setTheme(themeChoice()); // builds the toggle and options, and syncs theme-color with any saved choice
if (isNewDevice) onboard();

// Ask the browser not to evict our data; report the result in Settings.
navigator.storage?.persist?.().then(ok => {
  // Only worth mentioning when refused; the details are in the README.
  $('#storage-status').hidden = ok;
  $('#storage-status').textContent = 'This phone may clear the app’s data if it runs low on space.';
}).catch(() => {});

/* Updates: the app opens instantly from its saved copy and checks for a new version at launch
 * and whenever it comes back to the foreground. If one arrives before the person has touched
 * anything (within 10 seconds), reload once to show it; otherwise it applies next time. */
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  const sw = navigator.serviceWorker;
  const hadController = !!sw.controller; // first-ever visit: installing isn't an update
  let shownAt = Date.now(), touched = false;
  addEventListener('pointerdown', () => { touched = true; }, true);
  addEventListener('keydown', () => { touched = true; }, true);
  sw.addEventListener('controllerchange', () => {
    if (hadController && !touched && Date.now() - shownAt < 10000) location.reload();
  });
  sw.register('sw.js').then(reg => {
    reg.update().catch(() => {}); // register() alone doesn't re-check an existing worker
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      shownAt = Date.now();
      touched = false;
      reg.update().catch(() => {});
    });
  }).catch(() => {});
}

/* ---------- Version and "Check for updates" (bottom of Settings) ----------
 * The version is read from the offline copy's cache name (healthlog-v33), so it shows what is
 * actually installed rather than a number typed in a second place. */
function showVersion() {
  if (!('caches' in window)) return;
  caches.keys().then(keys => {
    const v = Math.max(0, ...keys.map(k => +(/^healthlog-v(\d+)$/.exec(k)?.[1] || 0)));
    for (const el of document.querySelectorAll('.app-version')) el.textContent = v ? `Version ${v} · ` : '';
  }).catch(() => {});
}

// Both footers (Log and Settings) share this: the link turns into the result in the same spot.
document.addEventListener('click', async ev => {
  const btn = ev.target.closest('.check-updates');
  if (!btn) return;
  const status = btn.parentElement.querySelector('.update-status');
  const say = text => { status.textContent = text; status.hidden = false; btn.hidden = true; };
  const reset = () => setTimeout(() => { status.hidden = true; btn.hidden = false; }, 4000);
  const reg = await navigator.serviceWorker?.getRegistration().catch(() => null);
  if (!reg) { say('Updates aren’t available here.'); return reset(); }
  if (!navigator.onLine) { say('You’re offline. Try again when you’re connected.'); return reset(); }
  say('Checking for updates…');
  try { await reg.update(); } catch { say('Couldn’t check. Are you online?'); return reset(); }
  const next = reg.installing || reg.waiting;
  // Only claim "latest" when the check found nothing; otherwise wait for the new version and reload.
  if (!next) { say('You’re on the latest version.'); return reset(); }
  say('Updating…');
  navigator.serviceWorker.addEventListener('controllerchange', () => location.reload(), { once: true });
  next.addEventListener('statechange', () => { if (next.state === 'redundant') { say('Couldn’t update. Try again later.'); reset(); } });
});
