import { MESSAGES, normalizeLanguage } from './i18n.mjs';
import { ICONS, iconEl } from './icons.mjs';

const $ = (id) => document.getElementById(id);
let token = document.querySelector('meta[name="codex-eval-token"]')?.content || '';
let tokenRefreshPromise = null;
const LANG_KEY = 'codex-eval-language';
const THEME_KEY = 'codex-eval-theme';
const PREF_KEY = 'codex-eval-prefs-v4';
const DEFAULT_PREFS = {
  model: 'codex/gpt-6.3-astra',
  effort: 'low',
  test: 'pelican',
  variant: 'original',
  runs: '1',
  concurrency: '3',
  stagger: '0',
  requestMode: 'responses',
  providerFilter: 'all',
  customPrompt: '',
  selectedPins: [],
};
const PREVIEW_CSP = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; connect-src 'none'; base-uri 'none'; form-action 'none'">`;

const state = {
  language: 'zh-Hans',
  themeMode: 'auto', // auto | light | dark
  hostTheme: null,
  view: 'workbench', // workbench | history | stats
  test: 'pelican',
  accounts: [],
  models: [],
  customPresets: [],
  providerFilter: 'all',
  accountSearch: '',
  modelSearch: '',
  selectedPins: new Set(),
  fingerprint: null,
  fingerprintBusy: false,
  fingerprintNote: '',
  fingerprintNoteErr: false,
  runs: new Map(), // runId -> run object (newest ordered on render)
  activeRunId: null,
  historyItems: [],
  historyTotal: 0,
  historyFilter: { test: 'all', account: '', tag: '', q: '' },
  historyDetailRun: null,
  statsData: null,
  statsFilter: { days: '', test: 'all', model: '', provider: '', sort: 'trend' },
  openTagMenuKey: null,
  openPopover: null,
  expandedAccounts: new Set(),
  fpFooterOpen: false,
  previewCache: new Map(), // previewId -> { kind, html, hasScript }
  modal: { open: false, items: [], index: 0, mode: 'preview', runId: null, rawPayload: null },
  eventSource: null,
  sseRetryTimer: null,
  sseRetryDelay: 1200,
  toastTimer: null,
  tickTimer: null,
  refreshing: false,
  prefsReady: false,
  savedPrefs: {},
  prefsSaveTimer: null,
};

function t(key, vars = {}) {
  const dict = MESSAGES[state.language] || MESSAGES.en;
  const tpl = dict[key] ?? MESSAGES.en[key] ?? key;
  return tpl.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? ''));
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = String(v);
    else if (k === 'dataset') Object.assign(node.dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (v === true) node.setAttribute(k, '');
    else node.setAttribute(k, String(v));
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

function loadPrefs() {
  try { return JSON.parse(localStorage.getItem(PREF_KEY) || '{}'); }
  catch { return {}; }
}

function collectPrefs() {
  return {
    selectedPins: [...state.selectedPins],
    providerFilter: state.providerFilter || 'all',
    model: $('model').value || state.savedPrefs.model || DEFAULT_PREFS.model,
    test: state.test,
    variant: $('variant').value,
    runs: $('runs').value,
    effort: $('effort').value,
    concurrency: $('concurrency').value,
    stagger: $('stagger').value,
    requestMode: $('requestMode').value,
    customPrompt: $('custom-prompt').value,
  };
}

function applyPrefsToControls(prefs = {}) {
  const merged = { ...DEFAULT_PREFS, ...prefs };
  state.test = ['pelican', 'candy', 'fingerprint', 'custom'].includes(merged.test) ? merged.test : DEFAULT_PREFS.test;
  state.providerFilter = merged.providerFilter || 'all';
  if ([...$('variant').options].some((o) => o.value === merged.variant)) $('variant').value = merged.variant;
  if ([...$('runs').options].some((o) => o.value === String(merged.runs))) $('runs').value = String(merged.runs);
  const effortVal = prefs.effort !== undefined ? String(prefs.effort) : DEFAULT_PREFS.effort;
  if ([...$('effort').options].some((o) => o.value === effortVal)) $('effort').value = effortVal;
  else $('effort').value = DEFAULT_PREFS.effort;
  if ([...$('concurrency').options].some((o) => o.value === String(merged.concurrency))) $('concurrency').value = String(merged.concurrency);
  if ([...$('stagger').options].some((o) => o.value === String(merged.stagger))) $('stagger').value = String(merged.stagger);
  if ([...$('requestMode').options].some((o) => o.value === merged.requestMode)) $('requestMode').value = merged.requestMode;
  $('custom-prompt').value = String(merged.customPrompt || '');
  chooseTest(state.test, { persist: false });
}

function savePrefs() {
  if (!state.prefsReady) return;
  const payload = collectPrefs();
  state.savedPrefs = payload;
  try {
    localStorage.setItem(PREF_KEY, JSON.stringify(payload));
  } catch { /* sandboxed iframe may block localStorage */ }
  clearTimeout(state.prefsSaveTimer);
  state.prefsSaveTimer = setTimeout(() => {
    state.prefsSaveTimer = null;
    void api('/api/prefs', { method: 'PUT', body: JSON.stringify(payload) }).catch(() => {});
  }, 250);
}

function resolveTheme() {
  if (state.themeMode === 'dark' || state.themeMode === 'light') return state.themeMode;
  if (state.hostTheme === 'dark' || state.hostTheme === 'light') return state.hostTheme;
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function applyTheme() {
  document.documentElement.dataset.theme = resolveTheme();
  const btn = $('theme-btn');
  const icon = state.themeMode === 'dark' ? 'moon' : state.themeMode === 'light' ? 'sun' : 'auto';
  btn.innerHTML = ICONS[icon];
  const label = state.themeMode === 'dark' ? t('themeDark') : state.themeMode === 'light' ? t('themeLight') : t('themeAuto');
  btn.title = label;
  btn.setAttribute('aria-label', label);
}

function showToast(text, tone = '') {
  const node = $('toast');
  if (!text) { node.hidden = true; return; }
  node.textContent = text;
  node.dataset.tone = tone;
  node.hidden = false;
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => { node.hidden = true; }, 2800);
}

function showNotice(text = '') {
  const node = $('notice');
  node.hidden = !text;
  node.textContent = text;
}

async function refreshPageToken() {
  if (tokenRefreshPromise) return tokenRefreshPromise;
  tokenRefreshPromise = (async () => {
    try {
      const res = await fetch('./', { cache: 'no-store', credentials: 'same-origin' });
      if (!res.ok) return false;
      const html = await res.text();
      const next = html.match(/<meta\s+name="codex-eval-token"\s+content="([a-f0-9]+)"/i)?.[1] || '';
      if (!next || next === token) return false;
      token = next;
      const meta = document.querySelector('meta[name="codex-eval-token"]');
      if (meta) meta.content = next;
      return true;
    } catch {
      return false;
    } finally {
      tokenRefreshPromise = null;
    }
  })();
  return tokenRefreshPromise;
}

async function api(path, options = {}, retried = false) {
  const usedToken = token;
  const headers = {
    'x-codex-eval-token': usedToken,
    ...(options.body ? { 'content-type': 'application/json' } : {}),
    ...(options.headers || {}),
  };
  const url = path.startsWith('./') || path.startsWith('../') ? path : `./${path.replace(/^\/+/, '')}`;
  const res = await fetch(url, { ...options, headers });
  if (res.status === 403 && !retried) {
    if (token && token !== usedToken) return api(path, options, true);
    const rotated = await refreshPageToken();
    if (rotated) {
      connectEvents();
      return api(path, options, true);
    }
    if (token && token !== usedToken) return api(path, options, true);
  }
  let payload = null;
  try { payload = await res.json(); } catch { /* ignore non-JSON */ }
  if (!res.ok) throw new Error(payload?.error || `HTTP ${res.status}`);
  return payload;
}

function fmtSec(ms) {
  if (!ms || ms < 0) return '0.0s';
  return `${(ms / 1000).toFixed(1)}s`;
}

function fmtTime(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fmtDate(value) {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function fmtTokens(usage) {
  const inp = usage?.inputTokens || 0;
  const out = usage?.outputTokens || 0;
  const rsn = usage?.reasoningTokens || 0;
  const total = inp + out;
  if (total === 0 && rsn === 0) return '0 tok';
  return rsn > 0 ? `${total} tok · 思${rsn}` : `${total} tok`;
}

function testName(test) {
  return t(test === 'candy' ? 'candy' : test === 'fingerprint' ? 'fingerprint' : test === 'custom' ? 'custom' : 'pelican');
}

function tagLabel(tag) {
  if (tag === 'normal') return t('tagNormal');
  if (tag === 'degraded') return t('tagDegraded');
  if (tag === 'anomaly') return t('tagAnomaly');
  if (tag === 'recheck') return t('tagRecheck');
  return t('tagBtn');
}

function statusBadgeInfo(status) {
  switch (status) {
    case 'queued': return { label: t('statusQueued'), cls: '' };
    case 'connecting': return { label: t('statusConnecting'), cls: 'accent' };
    case 'reasoning': return { label: t('statusReasoning'), cls: 'accent' };
    case 'output': return { label: t('statusOutput'), cls: 'accent' };
    case 'running': return { label: t('statusRunning'), cls: 'accent' };
    case 'completed': return { label: t('statusCompleted'), cls: 'good' };
    case 'partial': return { label: t('statusPartial'), cls: 'warn' };
    case 'failed': return { label: t('statusFailed'), cls: 'bad' };
    case 'canceled': return { label: t('statusCanceled'), cls: 'warn' };
    case 'skipped': return { label: t('statusSkipped'), cls: '' };
    default: return { label: status || '—', cls: '' };
  }
}

function previewDocHtml(rawHtml) {
  const html = String(rawHtml || '').trim();
  const baseStyle = '<style>html,body{margin:0;width:100%;height:100%;background:#ffffff;overflow:hidden}body>svg{display:block;width:100%;height:100%;object-fit:contain}</style>';
  const headInject = `<meta charset="utf-8">${PREVIEW_CSP}${baseStyle}`;
  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head[^>]*>/i, (m) => `${m}${headInject}`);
  }
  if (/<html[^>]*>/i.test(html)) {
    return html.replace(/<html[^>]*>/i, (m) => `${m}<head>${headInject}</head>`);
  }
  return `<!doctype html><html><head>${headInject}</head><body>${html}</body></html>`;
}

async function fetchPreview(previewId) {
  if (state.previewCache.has(previewId)) return state.previewCache.get(previewId);
  const artwork = await api(`/api/preview/${encodeURIComponent(previewId)}`);
  state.previewCache.set(previewId, artwork);
  return artwork;
}

function copyToClipboard(text, btn) {
  const done = () => {
    if (!btn) return showToast(t('copied'), 'ok');
    const prev = btn.textContent;
    btn.textContent = t('copied');
    setTimeout(() => { btn.textContent = prev; }, 1200);
  };
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).then(done).catch(() => showToast(t('copied'), 'ok'));
  } else {
    const ta = el('textarea', { style: 'position:fixed;opacity:0' });
    ta.value = text;
    document.body.append(ta);
    ta.select();
    try { document.execCommand('copy'); } catch { /* ignore */ }
    ta.remove();
    done();
  }
}

function downloadJson(filename, data) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = el('a', { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// -----------------------------------------------------------------------------
// Static Chrome & i18n
// -----------------------------------------------------------------------------

function renderStaticChrome() {
  document.documentElement.lang = state.language;
  document.title = `${t('title')} · Magpie`;
  $('language').value = state.language;
  for (const node of document.querySelectorAll('[data-i18n]')) {
    node.textContent = t(node.dataset.i18n);
  }
  for (const node of document.querySelectorAll('[data-i18n-placeholder]')) {
    node.placeholder = t(node.dataset.i18nPlaceholder);
  }
  $('search-ico').innerHTML = ICONS.search;
  $('model-search-ico').innerHTML = ICONS.search;
  $('history-search-ico').innerHTML = ICONS.search;
  $('history-filter-ico').innerHTML = ICONS.filter;
  $('stats-filter-ico').innerHTML = ICONS.filter;
  $('history-more-btn').innerHTML = ICONS.more;
  $('history-more-btn').title = t('moreActions');
  $('history-more-btn').setAttribute('aria-label', t('moreActions'));
  $('stats-more-btn').innerHTML = ICONS.more;
  $('stats-more-btn').title = t('moreActions');
  $('stats-more-btn').setAttribute('aria-label', t('moreActions'));
  $('refresh').innerHTML = ICONS.refresh;
  $('refresh').title = t('refreshCatalog');
  $('bank-refresh-btn').innerHTML = ICONS.refresh;
  $('bank-refresh-btn').title = t('bankUpdate');
  $('modal-close').innerHTML = ICONS.x;
  $('modal-prev').innerHTML = ICONS.arrowLeft;
  $('modal-next').innerHTML = ICONS.arrowRight;
  $('history-back').replaceChildren(iconEl('arrowLeft'), t('backToHistory'));
  applyTheme();
  renderFingerprintUI();
  renderPresetChips();
  renderProviderChips();
  renderAccountList();
  renderModels();
  updateStartButton();
  renderActivePill();
  renderRunStrip();
  if (state.view === 'workbench') renderWorkbenchStage(true);
  else if (state.view === 'history') renderHistoryView();
  else renderStatsView();
}

function renderFingerprintUI() {
  const info = state.fingerprint;
  const checking = state.fingerprintBusy || Boolean(info?.checking);
  const dot = document.querySelector('#bank-pill .bank-dot');
  if (dot) dot.classList.toggle('checking', checking);
  $('bank-pill-text').textContent = info
    ? t('bankPill', { count: info.model_count, date: fmtDate(info.built_at) })
    : '—';
  $('bank-refresh-btn').disabled = checking;
  $('fp-box-meta').textContent = info
    ? `${info.model_count} models · ${fmtDate(info.built_at)} (${info.source || 'bundled'})`
    : '—';
  $('fp-update-btn').textContent = t(checking ? 'bankChecking' : 'bankUpdate');
  $('fp-update-btn').disabled = checking;
  const note = $('fp-box-note');
  note.hidden = !state.fingerprintNote;
  note.textContent = state.fingerprintNote;
  note.className = `fp-note${state.fingerprintNoteErr ? ' error' : ''}`;
}

async function refreshFingerprintBank() {
  if (state.fingerprintBusy) return;
  state.fingerprintBusy = true;
  state.fingerprintNote = '';
  state.fingerprintNoteErr = false;
  renderFingerprintUI();
  try {
    const res = await api('/api/fingerprint/refresh', { method: 'POST' });
    state.fingerprint = res.fingerprint;
    state.fingerprintNote = t(res.updated ? 'bankUpdated' : 'bankLatest');
    showToast(state.fingerprintNote, 'ok');
  } catch (err) {
    state.fingerprintNote = err.message;
    state.fingerprintNoteErr = true;
    showToast(err.message, 'error');
  } finally {
    state.fingerprintBusy = false;
    renderFingerprintUI();
  }
}

function renderPresetChips() {
  const wrap = $('preset-chips');
  wrap.replaceChildren();
  for (const preset of state.customPresets) {
    const label = preset.label?.[state.language] || preset.label?.en || preset.id;
    wrap.append(el('button', {
      type: 'button',
      class: 'preset-chip',
      text: label,
      onclick: () => {
        $('custom-prompt').value = preset.prompt;
        savePrefs();
      },
    }));
  }
}

// -----------------------------------------------------------------------------
// Left Rail: Multi-account picker + Model coverage
// -----------------------------------------------------------------------------

function filteredAccounts() {
  const q = state.accountSearch.trim().toLowerCase();
  return state.accounts.filter((acct) => {
    if (state.providerFilter !== 'all' && acct.provider !== state.providerFilter) return false;
    if (!q) return true;
    return [acct.label, acct.user, acct.pin, acct.providerName, acct.plan].filter(Boolean).join(' ').toLowerCase().includes(q);
  });
}

function sortedProviderGroups(accounts) {
  const groups = new Map();
  for (const acct of accounts) {
    if (!groups.has(acct.provider)) {
      groups.set(acct.provider, {
        provider: acct.provider,
        name: acct.providerName || acct.provider,
        rows: [],
      });
    }
    groups.get(acct.provider).rows.push(acct);
  }
  const list = [...groups.values()];
  for (const g of list) {
    g.hasOn = g.rows.some((r) => r.on);
    g.hasModels = g.rows.some((r) => (r.models || []).length > 0);
    g.rows.sort((a, b) => {
      if (a.on !== b.on) return a.on ? -1 : 1;
      return a.label.localeCompare(b.label);
    });
  }
  list.sort((a, b) => {
    if (a.provider === 'codex' && b.provider !== 'codex') return -1;
    if (b.provider === 'codex' && a.provider !== 'codex') return 1;
    const aTier = a.hasOn && a.hasModels ? 0 : a.hasModels ? 1 : 2;
    const bTier = b.hasOn && b.hasModels ? 0 : b.hasModels ? 1 : 2;
    if (aTier !== bTier) return aTier - bTier;
    return a.name.localeCompare(b.name);
  });
  return list;
}

function renderProviderChips() {
  const select = $('provider-filter');
  if (!select) return;
  const groups = sortedProviderGroups(state.accounts);
  if (groups.length <= 1) {
    select.hidden = true;
    return;
  }
  select.hidden = false;
  select.replaceChildren();
  select.add(new Option(t('allProvidersOption', { n: state.accounts.length }), 'all'));
  for (const g of groups) {
    select.add(new Option(`${g.name} · ${g.rows.length}`, g.provider));
  }
  select.value = groups.some((g) => g.provider === state.providerFilter) ? state.providerFilter : 'all';
}

function renderAccountList() {
  const list = $('account-list');
  list.replaceChildren();
  const rows = filteredAccounts();
  $('selected-count').textContent = t('selectedCount', { n: state.selectedPins.size, total: state.accounts.length });

  if (state.accounts.length === 0) {
    list.append(el('div', { class: 'muted-xs', style: 'padding: 12px 4px', text: t('noAccounts') }));
    return;
  }
  if (rows.length === 0) {
    list.append(el('div', { class: 'muted-xs', style: 'padding: 12px 4px', text: t('noMatchedAccounts') }));
    return;
  }

  const groups = sortedProviderGroups(rows);
  const showGroupHeaders = groups.length > 1 || (groups.length === 1 && state.providerFilter !== 'all');

  for (const group of groups) {
    if (showGroupHeaders) {
      const groupPins = group.rows.map((r) => r.pin);
      const exactMatch = groupPins.length > 0 && state.selectedPins.size === groupPins.length && groupPins.every((p) => state.selectedPins.has(p));
      list.append(el('div', { class: 'provider-group-head' },
        el('span', { class: 'provider-group-title', title: group.provider, text: `${group.name} · ${group.rows.length}` }),
        el('button', {
          type: 'button',
          class: 'provider-group-btn',
          text: exactMatch ? t('selectNone') : t('selectGroup'),
          onclick: (e) => {
            e.stopPropagation();
            if (exactMatch) state.selectedPins.clear();
            else state.selectedPins = new Set(groupPins);
            state.modelSearch = '';
            if ($('model-search')) $('model-search').value = '';
            renderAccountList();
            renderModels();
            updateStartButton();
            savePrefs();
          },
        }),
      ));
    }

    for (const acct of group.rows) {
      const checked = state.selectedPins.has(acct.pin);
      const w5h = acct.quota?.w5h;
      const rem = w5h?.remaining;
      const isEmpty = typeof rem === 'number' && rem <= 0;
      const isLow = typeof rem === 'number' && rem > 0 && rem <= 15;
      const modelCount = (acct.models || []).length;

      const rightNode = typeof rem === 'number'
        ? el('div', { class: 'acct-quota', title: w5h?.resetsAt ? `5h resets ${fmtTime(Date.parse(w5h.resetsAt))}` : '' },
            el('span', { class: `acct-quota-text${isEmpty ? ' empty' : isLow ? ' low' : ''}`, text: `${Math.round(rem)}%` }),
            el('div', { class: 'quota-bar' },
              el('i', { class: isEmpty ? 'empty' : isLow ? 'low' : '', style: `width:${Math.max(0, Math.min(100, rem))}%` }),
            ),
          )
        : el('div', { class: 'acct-quota' },
            el('span', { class: `acct-models-pill${modelCount === 0 ? ' empty' : ''}`, text: t('modelsCount', { n: modelCount }) }),
          );

      const row = el('label', {
        class: `acct-row${checked ? ' selected' : ''}${(!acct.on || isEmpty) ? ' dim' : ''}`,
      },
        el('input', {
          type: 'checkbox',
          checked,
          onchange: (e) => {
            if (e.target.checked) state.selectedPins.add(acct.pin);
            else state.selectedPins.delete(acct.pin);
            row.classList.toggle('selected', e.target.checked);
            $('selected-count').textContent = t('selectedCount', { n: state.selectedPins.size, total: state.accounts.length });
            renderModels();
            updateStartButton();
            savePrefs();
          },
        }),
        el('div', { class: 'acct-info' },
          el('div', { class: 'acct-name', title: acct.pin, text: acct.label }),
          el('div', { class: 'acct-sub' },
            el('span', { class: `state-dot ${acct.on ? 'on' : 'off'}` }),
            el('span', { text: acct.on ? t('accountOn') : t('accountOff') }),
            acct.plan ? el('span', { class: 'mini-tag', text: acct.plan }) : el('span', { class: 'mini-tag', text: acct.kind === 'key' ? t('kindKey') : t('kindAccount') }),
            isEmpty ? el('span', { style: 'color:var(--bad);font-weight:600', text: t('quotaEmpty') }) : null,
          ),
        ),
        rightNode,
      );
      list.append(row);
    }
  }
}

function renderModels() {
  const select = $('model');
  const searchWrap = $('model-search-wrap');
  const noteEl = $('model-note');
  const prev = select.value || state.savedPrefs.model || DEFAULT_PREFS.model;
  const selectedAccounts = state.accounts.filter((a) => state.selectedPins.has(a.pin));
  const pool = selectedAccounts.length > 0 ? selectedAccounts : state.accounts;
  const counts = new Map();
  const acctOrder = new Map();
  let orderIdx = 0;
  for (const acct of pool) {
    for (const id of acct.models || []) {
      counts.set(id, (counts.get(id) || 0) + 1);
      if (!acctOrder.has(id)) acctOrder.set(id, orderIdx++);
    }
  }
  const catalog = new Map(state.models.map((m) => [m.id, m]));
  const catalogIndex = new Map(state.models.map((m, idx) => [m.id, idx]));
  const anyInCatalog = [...counts.keys()].some((id) => catalog.has(id));
  const allIds = [...counts.keys()].sort((a, b) => {
    const ca = counts.get(a);
    const cb = counts.get(b);
    if (ca !== cb) return cb - ca;
    const inA = catalog.has(a);
    const inB = catalog.has(b);
    if (inA !== inB) return Number(inB) - Number(inA);
    if (inA && inB) return (catalogIndex.get(a) ?? 0) - (catalogIndex.get(b) ?? 0);
    return (acctOrder.get(a) ?? 0) - (acctOrder.get(b) ?? 0);
  });

  if (searchWrap) searchWrap.hidden = allIds.length <= 15;
  const query = allIds.length > 15 ? state.modelSearch.trim().toLowerCase() : '';
  const ids = query
    ? allIds.filter((id) => {
        const meta = catalog.get(id);
        return id.toLowerCase().includes(query) || String(meta?.name || '').toLowerCase().includes(query);
      })
    : allIds;

  select.replaceChildren();
  if (ids.length === 0) {
    select.add(new Option(t('noModels'), ''));
    $('model-coverage').textContent = '';
    if (noteEl) noteEl.hidden = true;
    updateStartButton();
    return;
  }
  for (const id of ids) {
    const meta = catalog.get(id);
    const count = counts.get(id);
    const prefix = selectedAccounts.length > 1 && count < selectedAccounts.length ? `[${count}/${selectedAccounts.length}] ` : '';
    const suffix = anyInCatalog && !meta ? ` · ${t('modelUnticked')}` : '';
    const label = meta && meta.name && meta.name !== id ? `${prefix}${meta.name} (${id})` : `${prefix}${id}${suffix}`;
    select.add(new Option(label, id));
  }
  if (ids.includes(prev)) select.value = prev;
  else if (ids.includes(DEFAULT_PREFS.model)) select.value = DEFAULT_PREFS.model;
  else select.selectedIndex = 0;

  const distinctProviders = new Set(selectedAccounts.map((a) => a.provider));
  if (noteEl) {
    noteEl.hidden = distinctProviders.size < 2;
    noteEl.textContent = distinctProviders.size >= 2 ? t('crossProviderHint') : '';
  }

  const updateCov = () => {
    const chosen = select.value;
    if (!chosen || selectedAccounts.length <= 1) {
      $('model-coverage').textContent = '';
      return;
    }
    const ok = selectedAccounts.filter((a) => (a.models || []).includes(chosen)).length;
    $('model-coverage').textContent = t('modelCoverage', { ok, total: selectedAccounts.length });
  };
  select.onchange = () => { updateCov(); updateStartButton(); savePrefs(); };
  updateCov();
  updateStartButton();
}

function updateStartButton() {
  const n = state.selectedPins.size;
  const model = $('model').value;
  const btn = $('start');
  btn.disabled = n === 0 || !model;
  btn.replaceChildren(iconEl('play'), n > 0 ? t('startBtn', { n }) : t('startBtnEmpty'));
}

function chooseTest(test, { persist = true } = {}) {
  state.test = test;
  for (const btn of document.querySelectorAll('.seg-btn')) {
    btn.classList.toggle('active', btn.dataset.test === test);
  }
  $('variant-field').hidden = test !== 'pelican';
  $('runs-field').hidden = test !== 'candy';
  $('fp-field').hidden = test !== 'fingerprint';
  $('custom-field').hidden = test !== 'custom';
  $('effort-field').hidden = test === 'fingerprint';
  if (persist) savePrefs();
}

// -----------------------------------------------------------------------------
// Live Runs & Comparison Cards
// -----------------------------------------------------------------------------

function sortedRuns() {
  return [...state.runs.values()].sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
}

function activeRunsCount() {
  let n = 0;
  for (const r of state.runs.values()) if (r.running) n++;
  return n;
}

function renderActivePill() {
  const n = activeRunsCount();
  const pill = $('active-pill');
  if (n === 0) {
    pill.hidden = true;
    pill.dataset.activeCount = '0';
    stopTicker();
    return;
  }
  pill.hidden = false;
  if (pill.dataset.activeCount !== String(n) || pill.dataset.activeLang !== state.language) {
    pill.dataset.activeCount = String(n);
    pill.dataset.activeLang = state.language;
    pill.replaceChildren(el('span', { class: 'pulse-dot' }), t('activeRuns', { n }));
  }
  startTicker();
}

function startTicker() {
  if (state.tickTimer) return;
  state.tickTimer = setInterval(() => {
    const now = Date.now();
    for (const node of document.querySelectorAll('[data-timer-start]')) {
      const start = Number(node.dataset.timerStart);
      if (start > 0) node.textContent = fmtSec(now - start);
    }
  }, 200);
}

function stopTicker() {
  if (state.tickTimer) { clearInterval(state.tickTimer); state.tickTimer = null; }
}

function renderRunStrip() {
  const strip = $('run-strip');
  const runs = sortedRuns();
  if (runs.length === 0) {
    strip.hidden = true;
    strip.replaceChildren();
    return;
  }
  strip.hidden = false;
  const visible = runs.slice(0, 12);
  const keepIds = new Set(visible.map((r) => r.id));
  const existing = new Map();
  for (const child of [...strip.children]) {
    const id = child.dataset?.runId;
    if (!id || !keepIds.has(id)) child.remove();
    else existing.set(id, child);
  }
  const delLabel = t('deleteRun');
  visible.forEach((run, idx) => {
    let group = existing.get(run.id);
    if (!group) {
      group = el('div', { class: 'run-pill-group', dataset: { runId: run.id } },
        el('button', { type: 'button', class: 'run-pill', dataset: { action: 'select' } },
          el('span', { dataset: { role: 'dot' } }),
          el('span', { dataset: { role: 'name' } }),
          el('span', { class: 'mono', dataset: { role: 'progress' } }),
        ),
        el('button', { type: 'button', class: 'run-pill-del', dataset: { action: 'delete' } }, iconEl('x')),
      );
    }
    group.classList.toggle('active', run.id === state.activeRunId);
    group.classList.toggle('has-del', !run.running);

    const dot = group.querySelector('[data-role="dot"]');
    if (dot) {
      const nextClass = run.running ? 'pulse-dot' : `state-dot ${run.status === 'completed' ? 'on' : 'off'}`;
      const nextBg = run.running ? '' : (run.status === 'failed' ? 'var(--bad)' : (run.status === 'partial' || run.status === 'canceled') ? 'var(--warn)' : '');
      if (dot.className !== nextClass) dot.className = nextClass;
      if (dot.style.background !== nextBg) dot.style.background = nextBg;
    }

    const nameEl = group.querySelector('[data-role="name"]');
    const nextName = testName(run.test);
    if (nameEl && nameEl.textContent !== nextName) nameEl.textContent = nextName;

    const progEl = group.querySelector('[data-role="progress"]');
    const nextProg = `${run.progress?.completed ?? 0}/${run.progress?.total ?? run.items?.length ?? 0}`;
    if (progEl && progEl.textContent !== nextProg) progEl.textContent = nextProg;

    const delBtn = group.querySelector('.run-pill-del');
    if (delBtn) {
      delBtn.hidden = Boolean(run.running);
      if (delBtn.title !== delLabel) {
        delBtn.title = delLabel;
        delBtn.setAttribute('aria-label', delLabel);
      }
    }

    if (strip.children[idx] !== group) {
      strip.insertBefore(group, strip.children[idx] || null);
    }
  });
}

function applyRunDeleted(runId) {
  const wasActive = state.activeRunId === runId;
  const wasHistoryDetail = state.historyDetailRun?.id === runId;
  state.runs.delete(runId);
  if (wasActive) state.activeRunId = sortedRuns()[0]?.id || null;
  if (wasHistoryDetail) state.historyDetailRun = null;
  if (state.modal.open && state.modal.runId === runId) closeModal();
  const prevLen = state.historyItems.length;
  state.historyItems = state.historyItems.filter((row) => row.id !== runId);
  if (state.historyItems.length < prevLen && state.historyTotal > 0) {
    state.historyTotal--;
    $('history-badge').textContent = String(state.historyTotal);
  }
  renderActivePill();
  renderRunStrip();
  if (state.view === 'workbench' && (wasActive || state.runs.size === 0)) {
    renderWorkbenchStage(true);
  } else if (state.view === 'history') {
    renderHistoryView();
  } else if (state.view === 'stats') {
    void loadStats(true);
  }
  void loadHistory(true);
}

function applyRunsCleared(keptRunIds = []) {
  const keep = new Set(keptRunIds);
  for (const id of [...state.runs.keys()]) {
    if (!keep.has(id)) state.runs.delete(id);
  }
  if (state.activeRunId && !state.runs.has(state.activeRunId)) {
    state.activeRunId = sortedRuns()[0]?.id || null;
  }
  if (state.historyDetailRun && !keep.has(state.historyDetailRun.id)) {
    state.historyDetailRun = null;
  }
  if (state.modal.open && state.modal.runId && !keep.has(state.modal.runId)) {
    closeModal();
  }
  state.historyItems = [];
  state.historyTotal = 0;
  $('history-badge').textContent = '0';
  renderActivePill();
  renderRunStrip();
  if (state.view === 'workbench') renderWorkbenchStage(true);
  else if (state.view === 'history') renderHistoryView();
  else void loadStats(true);
  void loadHistory(true);
}

async function deleteRunRecord(runId) {
  try {
    await api(`/api/runs/${runId}`, { method: 'DELETE' });
    applyRunDeleted(runId);
    showToast(t('runDeleted'), 'ok');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function routeIconNode(item) {
  const check = item.routeCheck || 'unverified';
  if (check === 'verified') return el('span', { class: 'route-mark verified', title: t('routeVerified') }, iconEl('shieldCheck'));
  if (check === 'violation') return el('span', { class: 'route-mark violation', title: t('routeViolation') }, iconEl('alert'));
  if (check === 'partial') return el('span', { class: 'route-mark partial', title: t('routePartial') }, iconEl('alert'));
  return null;
}

function buildLivePane(item, run) {
  const live = item.live || {};
  const phase = item.status === 'queued' ? 'queued' : (live.phase || 'connecting');
  const badge = statusBadgeInfo(phase);
  const phaseText = phase === 'reasoning' ? t('phaseThinking') : phase === 'output' ? t('phaseStreaming') : phase === 'queued' ? t('statusQueued') : t('phaseWaiting');
  const stepText = run.test === 'candy'
    ? t('stepRound', { cur: live.currentStep || 1, total: live.totalSteps || run.runs || 1 })
    : run.test === 'fingerprint'
      ? t('stepSample', { cur: live.currentStep || 1, total: 3 })
      : '';
  const hasProgress = (item.progress?.total || 0) > 1;
  const pct = hasProgress ? Math.min(100, Math.round(((item.progress?.completed || 0) / item.progress.total) * 100)) : 0;

  const streamText = live.streamPreview || '';
  const streamBox = el('div', {
    class: `stream-box${streamText ? '' : ' empty-stream'}`,
    dataset: { streamItem: item.itemId },
    text: streamText || phaseText,
  });

  const charsEl = (live.reasoningChars || live.outputChars)
    ? el('div', { class: 'muted-xs mono', dataset: { liveChars: item.itemId }, text: `think ${live.reasoningChars || 0} ch · out ${live.outputChars || 0} ch` })
    : el('div', { class: 'muted-xs mono', dataset: { liveChars: item.itemId }, text: '' });

  return el('div', { class: 'live-pane' },
    el('div', { class: 'live-meta' },
      el('span', { class: 'live-phase', dataset: { livePhase: item.itemId } },
        item.status === 'running' ? el('span', { class: 'pulse-dot' }) : null,
        badge.label,
        stepText ? el('span', { class: 'muted-xs mono', text: `· ${stepText}` }) : null,
        (live.attempt || 1) > 1 ? el('span', { class: 'badge warn', text: t('attemptBadge', { n: live.attempt }) }) : null,
      ),
      el('span', { class: 'mono muted-xs' },
        el('span', { dataset: { liveTtft: item.itemId }, text: live.ttftMs != null ? `${t('ttftLabel', { s: (live.ttftMs / 1000).toFixed(1) })} · ` : '' }),
        item.startedAt ? el('span', { dataset: { timerStart: String(item.startedAt) }, text: fmtSec(Date.now() - item.startedAt) }) : '—',
      ),
    ),
    el('div', { class: 'step-track' },
      el('div', {
        class: `step-fill${hasProgress && pct > 0 ? '' : item.status === 'running' ? ' indeterminate' : ''}`,
        dataset: { liveBar: item.itemId },
        style: hasProgress && pct > 0 ? `width:${pct}%` : item.status === 'queued' ? 'width:0%' : undefined,
      }),
    ),
    streamBox,
    charsEl,
  );
}

function buildPelicanPreviewNode(item, run) {
  const wrap = el('div', { class: 'pelican-frame-wrap' });
  const frame = el('iframe', { sandbox: 'allow-scripts', title: `${item.account.label} Pelican` });
  wrap.append(frame);
  if (item.previewId) {
    fetchPreview(item.previewId).then((art) => {
      frame.srcdoc = previewDocHtml(art.html);
    }).catch(() => {
      wrap.replaceChildren(el('div', { class: 'muted-xs', style: 'padding:20px;text-align:center', text: t('pelicanEmpty') }));
    });
  }
  const actions = el('div', { class: 'card-inline-actions' },
    el('div', { class: 'card-inline-actions-group' },
      el('button', {
        type: 'button', class: 'btn-ghost xs',
        onclick: () => openPelicanModal(run, item.itemId, 'preview'),
      }, iconEl('expand'), t('pelicanZoom')),
      el('button', {
        type: 'button', class: 'btn-ghost xs',
        onclick: () => openPelicanModal(run, item.itemId, 'code'),
      }, iconEl('code'), t('pelicanCode')),
    ),
    item.hasScript ? el('span', { class: 'badge', title: t('pelicanScriptTitle'), text: t('pelicanScriptNote') }) : null,
  );
  return el('div', { style: 'display:flex;flex-direction:column;gap:8px;flex:1' }, wrap, actions);
}

function buildFinishedBody(item, run) {
  if (item.status === 'skipped') {
    return el('div', { class: 'muted-xs', style: 'padding:16px 0', text: item.error || t('statusSkipped') });
  }
  if (item.status === 'canceled' && !item.result) {
    return el('div', { class: 'muted-xs', style: 'padding:16px 0', text: t('statusCanceled') });
  }
  if (item.error && !item.result) {
    return el('div', { class: 'error-box', text: item.error });
  }
  const r = item.result;
  if (!r) return el('div', { class: 'muted-xs', text: '—' });

  if (r.kind === 'pelican') {
    if (r.error || !item.previewId) return el('div', { class: 'error-box', text: r.error || t('pelicanEmpty') });
    return buildPelicanPreviewNode(item, run);
  }

  if (r.kind === 'candy') {
    const pct = r.accuracy == null ? '—' : `${Math.round(r.accuracy * 100)}%`;
    const cls = r.graded === 0 ? 'bad' : r.correct === r.graded ? 'good' : r.correct > 0 ? 'warn' : 'bad';
    const rounds = el('div', { class: 'round-pills' },
      ...(r.records || []).map((rec) => el('span', {
        class: `round-pill ${rec.status}`,
        title: rec.error || rec.answer?.slice(0, 140) || '',
        text: `#${rec.round} ${rec.status === 'correct' ? '✓' : rec.status === 'wrong' ? '✗' : rec.status === 'canceled' ? '−' : '!'}`,
      })),
    );
    const firstAns = (r.records || []).find((rec) => rec.answer)?.answer || '';
    return el('div', { style: 'display:flex;flex-direction:column;gap:8px;flex:1' },
      el('div', { class: 'verdict-row' },
        el('span', { class: `badge ${cls}`, text: r.graded > 0 ? t('candyCorrect', { c: r.correct, g: r.graded }) : t('candyNone') }),
        el('span', { class: `mono`, style: `font-weight:700;font-size:15px;color:var(--${cls})`, text: pct }),
      ),
      rounds,
      firstAns ? el('div', { class: 'output-box', style: 'min-height:60px;max-height:110px;font-size:11.5px', text: firstAns }) : null,
      el('div', { class: 'card-inline-actions' },
        el('button', {
          type: 'button', class: 'btn-ghost xs',
          onclick: () => openRawModal(item, run),
        }, iconEl('code'), t('viewDetails')),
      ),
    );
  }

  if (r.kind === 'fingerprint') {
    const attr = r.attribution;
    const code = r.verdict?.code || 'no_samples';
    const badgeCls = code === 'match' ? 'good' : code === 'differs' ? 'bad' : code === 'partial' || code === 'not_model' ? 'warn' : 'bad';
    const badgeKey = code === 'match' ? 'fpMatch' : code === 'differs' ? 'fpDiffers' : code === 'partial' ? 'fpPartial' : code === 'not_model' ? 'fpNotModel' : 'fpNoSamples';
    const top4 = (attr?.results || []).filter((c) => c.probability != null).slice(0, 4);
    const bars = top4.length > 0
      ? el('div', { class: 'mini-bars' }, ...top4.map((c, idx) => el('div', { class: 'mini-bar-row' },
          el('span', { class: 'mini-bar-name', title: c.model, text: c.display_name || c.model }),
          el('div', { class: 'mini-bar-track' },
            el('div', { class: `mini-bar-fill${idx === 0 ? (code === 'match' ? ' good' : code === 'differs' ? ' bad' : '') : ''}`, style: `width:${Math.max(1, Math.min(100, c.probability * 100))}%` }),
          ),
          el('span', { class: 'mini-bar-val', text: `${(c.probability * 100).toFixed(1)}%` }),
        )))
      : (item.error ? el('div', { class: 'error-box', text: item.error }) : null);
    return el('div', { style: 'display:flex;flex-direction:column;gap:8px;flex:1' },
      el('div', { class: 'verdict-row' },
        el('span', { class: `badge ${badgeCls}`, text: t(badgeKey) }),
        el('span', { class: 'mono muted-xs', text: t('fpSamples', { u: attr?.used_outputs ?? 0 }) }),
      ),
      attr?.prediction_name ? el('div', { class: 'fp-top-label' },
        `${t('fpClosest')}: `, el('strong', { text: attr.prediction_name }),
        attr.family_prediction_name ? el('span', { class: 'muted-xs', text: ` · ${attr.family_prediction_name}` }) : null,
      ) : null,
      bars,
      el('div', { class: 'card-inline-actions' },
        el('button', {
          type: 'button', class: 'btn-ghost xs',
          onclick: () => openRawModal(item, run),
        }, iconEl('code'), t('viewDetails')),
      ),
    );
  }

  // Custom prompt
  if (r.error) return el('div', { class: 'error-box', text: r.error });
  return el('div', { style: 'display:flex;flex-direction:column;gap:8px;flex:1' },
    el('div', { class: 'output-box', text: r.answer || '' }),
    el('div', { class: 'card-inline-actions' },
      el('div', { class: 'card-inline-actions-group' },
        el('button', {
          type: 'button', class: 'btn-ghost xs',
          onclick: (e) => copyToClipboard(r.answer || '', e.currentTarget),
        }, iconEl('copy'), t('copyText')),
        el('button', {
          type: 'button', class: 'btn-ghost xs',
          onclick: () => openRawModal(item, run),
        }, iconEl('code'), t('viewDetails')),
      ),
    ),
  );
}

function buildTagControl(item, run) {
  const key = `${run.id}:${item.itemId}`;
  const wrap = el('div', { class: 'tag-wrap' });
  const btn = el('button', {
    type: 'button',
    class: `tag-btn${item.tag ? ' has-tag' : ''}`,
    dataset: { tag: item.tag || '' },
    title: t('tagBtn'),
    onclick: (e) => {
      e.stopPropagation();
      state.openTagMenuKey = state.openTagMenuKey === key ? null : key;
      document.querySelectorAll('.tag-menu').forEach((m) => m.remove());
      document.querySelectorAll('.eval-card.menu-open').forEach((c) => c.classList.remove('menu-open'));
      if (state.openTagMenuKey === key) {
        wrap.append(renderTagMenu(item, run));
        wrap.closest('.eval-card')?.classList.add('menu-open');
      }
    },
  }, iconEl('tag'), item.tag ? tagLabel(item.tag) : '');
  wrap.append(btn);
  if (state.openTagMenuKey === key) wrap.append(renderTagMenu(item, run));
  return wrap;
}

function renderTagMenu(item, run) {
  const opts = [
    { tag: 'normal', label: t('tagNormal') },
    { tag: 'degraded', label: t('tagDegraded') },
    { tag: 'anomaly', label: t('tagAnomaly') },
    { tag: 'recheck', label: t('tagRecheck') },
    { tag: '', label: t('tagNone') },
  ];
  return el('div', { class: 'tag-menu', onclick: (e) => e.stopPropagation() },
    ...opts.map((opt) => el('button', {
      type: 'button',
      class: 'tag-opt',
      text: opt.label,
      onclick: async () => {
        state.openTagMenuKey = null;
        try {
          await api(`/api/history/${run.id}/items/${item.itemId}/tag`, {
            method: 'POST',
            body: JSON.stringify({ tag: opt.tag }),
          });
          item.tag = opt.tag;
          const memRun = state.runs.get(run.id);
          const memItem = memRun?.items.find((i) => i.itemId === item.itemId);
          if (memItem) memItem.tag = opt.tag;
          if (state.historyDetailRun?.id === run.id) {
            const hItem = state.historyDetailRun.items.find((i) => i.itemId === item.itemId);
            if (hItem) hItem.tag = opt.tag;
          }
          const cards = document.querySelectorAll(`[data-card-key="${run.id}:${item.itemId}"]`);
          for (const cardEl of cards) {
            cardEl.classList.remove('menu-open');
            const tagWrap = cardEl.querySelector('.tag-wrap');
            if (tagWrap) tagWrap.replaceWith(buildTagControl(item, run));
            else cardEl.replaceWith(buildEvalCard(item, run));
          }
          void loadHistory(true);
          if (state.view === 'stats') void loadStats(true);
        } catch (err) {
          showToast(err.message, 'error');
        }
      },
    })),
  );
}

function itemUsage(item) {
  const r = item.result;
  if (r?.usage) return r.usage;
  if (Array.isArray(r?.records)) {
    return r.records.reduce((acc, rec) => ({
      inputTokens: acc.inputTokens + (rec.usage?.inputTokens || 0),
      outputTokens: acc.outputTokens + (rec.usage?.outputTokens || 0),
      reasoningTokens: acc.reasoningTokens + (rec.usage?.reasoningTokens || 0),
    }), { inputTokens: 0, outputTokens: 0, reasoningTokens: 0 });
  }
  return { inputTokens: 0, outputTokens: 0, reasoningTokens: 0 };
}

function buildEvalCard(item, run) {
  const isActive = item.status === 'queued' || item.status === 'running';
  const badge = statusBadgeInfo(item.status);
  const routeNode = routeIconNode(item);
  const usage = itemUsage(item);
  const quotaText = item.quotaDelta5h != null ? ` · ${t('quotaDelta', { v: item.quotaDelta5h })}` : '';
  const ttftText = !isActive && item.ttftMs != null ? ` · TTFT ${(item.ttftMs / 1000).toFixed(1)}s` : '';

  const cancelBtn = isActive && run.running
    ? el('button', {
        type: 'button',
        class: 'icon-btn xs',
        title: t('cancelCard'),
        onclick: async () => {
          try {
            await api(`/api/runs/${run.id}/items/${item.itemId}/cancel`, { method: 'POST' });
          } catch (err) { showToast(err.message, 'error'); }
        },
      }, iconEl('x'))
    : null;

  return el('article', {
    class: `eval-card${isActive ? ' is-running' : item.status === 'failed' ? ' is-failed' : ''}`,
    dataset: { cardKey: `${run.id}:${item.itemId}`, cardStatus: item.status },
  },
    el('header', { class: 'card-head' },
      el('div', { class: 'card-acct' },
        el('div', { class: 'card-email', title: item.account?.pin || '', text: item.account?.label || item.account?.pin || '—' }),
        el('div', { class: 'card-sub' },
          item.account?.plan ? el('span', { class: 'mini-tag', text: item.account.plan }) : null,
          el('span', { text: item.account?.providerName || item.account?.provider || '' }),
          item.quotaBefore?.w5hRemaining != null ? el('span', { class: 'mono', text: `5h ${Math.round(item.quotaBefore.w5hRemaining)}%` }) : null,
        ),
      ),
      el('div', { class: 'card-head-right' }, routeNode, cancelBtn),
    ),
    el('div', { class: 'card-body' },
      isActive ? buildLivePane(item, run) : buildFinishedBody(item, run),
    ),
    el('footer', { class: 'card-foot' },
      el('div', { class: 'card-foot-left' },
        el('div', { class: 'card-status-line' },
          el('span', { class: `badge ${badge.cls}`, text: badge.label }),
          el('span', { class: 'mono muted-xs' },
            isActive && item.startedAt
              ? el('span', { dataset: { timerStart: String(item.startedAt) }, text: fmtSec(Date.now() - item.startedAt) })
              : `${fmtSec(item.durationMs)}${ttftText}`,
          ),
        ),
        el('div', { class: 'card-metrics-line', text: `${fmtTokens(usage)}${quotaText}` }),
      ),
      buildTagControl(item, run),
    ),
  );
}

function computeFallbackStats(run) {
  const items = run.items || [];
  const rawCounts = run.counts && Object.keys(run.counts).length > 0 ? run.counts : null;
  const counts = rawCounts || {
    total: items.length,
    completed: items.filter((i) => i.status === 'completed').length,
    failed: items.filter((i) => i.status === 'failed').length,
    canceled: items.filter((i) => i.status === 'canceled').length,
    skipped: items.filter((i) => i.status === 'skipped').length,
    passed: items.filter((i) => i.status === 'completed' && !i.result?.error && (i.result?.kind !== 'candy' || (i.result.graded > 0 && i.result.correct === i.result.graded)) && (i.result?.kind !== 'fingerprint' || i.result.verdict?.code === 'match')).length,
    warned: items.filter((i) => i.status === 'completed' && ((i.result?.kind === 'candy' && i.result.graded > 0 && i.result.correct < i.result.graded) || (i.result?.kind === 'fingerprint' && ['differs', 'partial', 'not_model'].includes(i.result.verdict?.code)))).length,
  };
  const totalTok = (run.totalUsage?.inputTokens || 0) + (run.totalUsage?.outputTokens || 0);
  const fallbackTok = totalTok > 0 ? totalTok : items.reduce((sum, i) => {
    const u = itemUsage(i);
    return sum + (u.inputTokens || 0) + (u.outputTokens || 0);
  }, 0);
  return { counts, totalTok: fallbackTok };
}

function buildRunView(run, { isHistory = false } = {}) {
  const { counts, totalTok } = computeFallbackStats(run);
  const doneCount = (counts.completed || 0) + (counts.failed || 0) + (counts.canceled || 0) + (counts.skipped || 0);
  const total = counts.total || (run.items || []).length;
  const timedItems = (run.items || []).filter((i) => i.durationMs > 0 && !['queued', 'running', 'skipped'].includes(i.status));
  const avgMs = timedItems.length > 0 ? timedItems.reduce((a, b) => a + b.durationMs, 0) / timedItems.length : 0;
  const failedCount = (counts.failed || 0) + (counts.canceled || 0);
  const statusInfo = statusBadgeInfo(run.status || (run.running ? 'running' : 'completed'));

  const header = el('div', { class: 'run-header' },
    el('div', { class: 'run-header-top' },
      el('div', { class: 'run-title-group' },
        el('h2', { class: 'run-title', text: testName(run.test) }),
        el('span', { class: 'badge mono', text: run.model }),
        el('span', { class: `badge ${statusInfo.cls}`, text: statusInfo.label }),
        run.savedToHistory || isHistory ? el('span', { class: 'badge', text: t('savedBadge') }) : null,
        el('span', { class: 'muted-xs mono', text: fmtTime(run.startedAt) }),
      ),
      el('div', { class: 'run-actions' },
        run.running ? el('button', {
          type: 'button', class: 'btn-ghost sm danger',
          onclick: async () => {
            try { await api(`/api/runs/${run.id}/cancel`, { method: 'POST' }); }
            catch (err) { showToast(err.message, 'error'); }
          },
        }, iconEl('stop'), t('cancelAll')) : null,
        !run.running && failedCount > 0 ? el('button', {
          type: 'button', class: 'btn-ghost sm',
          onclick: async () => {
            try {
              const started = await api(`/api/runs/${run.id}/retry-failed`, { method: 'POST' });
              state.runs.set(started.id, started);
              state.activeRunId = started.id;
              switchView('workbench');
              renderRunStrip();
              renderActivePill();
              renderWorkbenchStage(true);
            } catch (err) { showToast(err.message, 'error'); }
          },
        }, iconEl('retry'), `${t('retryFailed')} (${failedCount})`) : null,
        el('button', {
          type: 'button', class: 'btn-ghost sm',
          onclick: () => reuseRunConfig(run),
        }, iconEl('sliders'), t('reuseConfig')),
        el('button', {
          type: 'button', class: 'btn-ghost sm',
          onclick: () => downloadJson(`codex-eval-${run.test}-${run.id.slice(0, 8)}.json`, run),
        }, iconEl('download'), t('exportJson')),
        !run.running ? el('button', {
          type: 'button', class: 'btn-ghost sm danger',
          onclick: () => { void deleteRunRecord(run.id); },
        }, iconEl('trash'), t('deleteRun')) : null,
      ),
    ),
    run.customPrompt ? el('div', { class: 'prompt-preview', text: run.customPrompt }) : null,
    el('div', { class: 'metric-strip' },
      el('div', { class: 'metric-box' },
        el('div', { class: 'metric-label', text: t('summaryDone') }),
        el('div', { class: 'metric-val', dataset: { runMetric: `${run.id}:done` }, text: `${doneCount}/${total}` }),
      ),
      el('div', { class: 'metric-box' },
        el('div', { class: 'metric-label', text: t('summaryPassed') }),
        el('div', { class: 'metric-val good', dataset: { runMetric: `${run.id}:passed` }, text: String(counts.passed || 0) }),
      ),
      el('div', { class: 'metric-box' },
        el('div', { class: 'metric-label', text: t('summaryWarned') }),
        el('div', { class: `metric-val${(counts.warned || 0) + (counts.failed || 0) > 0 ? ' warn' : ''}`, dataset: { runMetric: `${run.id}:warned` }, text: String((counts.warned || 0) + (counts.failed || 0)) }),
      ),
      el('div', { class: 'metric-box' },
        el('div', { class: 'metric-label', text: t('summaryAvgTime') }),
        el('div', { class: 'metric-val', text: avgMs > 0 ? fmtSec(avgMs) : '—' }),
      ),
      el('div', { class: 'metric-box' },
        el('div', { class: 'metric-label', text: t('summaryTokens') }),
        el('div', { class: 'metric-val', text: String(totalTok) }),
      ),
    ),
  );

  const grid = el('div', { class: `cards-grid${(run.items || []).length === 1 ? ' single' : ''}` },
    ...(run.items || []).map((item) => buildEvalCard(item, run)),
  );
  return el('div', { style: 'display:flex;flex-direction:column;gap:12px', dataset: { renderedRun: run.id } }, header, grid);
}

function renderWorkbenchStage(full = false) {
  const stage = $('stage-body');
  const run = state.activeRunId ? state.runs.get(state.activeRunId) : sortedRuns()[0];
  if (!run) {
    stage.replaceChildren(el('div', { class: 'empty-stage' },
      el('div', { class: 'empty-stage-ico' }, iconEl('sparkles')),
      el('h3', { text: t('emptyStageTitle') }),
      el('p', { text: t('emptyStageDesc') }),
    ));
    return;
  }
  state.activeRunId = run.id;
  if (!full && stage.querySelector(`[data-rendered-run="${run.id}"]`)) {
    // Incremental update handled via patchItemCard.
    return;
  }
  stage.replaceChildren(buildRunView(run, { isHistory: false }));
}

function patchItemCard(runId, item, progress, counts) {
  const run = state.runs.get(runId);
  if (!run) return;
  const idx = run.items.findIndex((i) => i.itemId === item.itemId);
  if (idx >= 0) run.items[idx] = item;
  else run.items.push(item);
  if (progress) run.progress = progress;
  if (counts) run.counts = counts;

  renderRunStrip();
  if (state.view !== 'workbench' || state.activeRunId !== runId) return;

  const doneEl = document.querySelector(`[data-run-metric="${runId}:done"]`);
  if (doneEl && progress) doneEl.textContent = `${progress.completed}/${progress.total}`;
  const passEl = document.querySelector(`[data-run-metric="${runId}:passed"]`);
  if (passEl && counts) passEl.textContent = String(counts.passed || 0);
  const warnEl = document.querySelector(`[data-run-metric="${runId}:warned"]`);
  if (warnEl && counts) warnEl.textContent = String((counts.warned || 0) + (counts.failed || 0));

  const cardEl = document.querySelector(`[data-card-key="${runId}:${item.itemId}"]`);
  if (!cardEl) { renderWorkbenchStage(true); return; }

  const wasActive = cardEl.dataset.cardStatus === 'running' || cardEl.dataset.cardStatus === 'queued';
  const isActive = item.status === 'running' || item.status === 'queued';
  if (wasActive && isActive && cardEl.dataset.cardStatus === item.status) {
    // In-place stream box update so scrolling and timers remain silky smooth.
    const live = item.live || {};
    const streamBox = cardEl.querySelector(`[data-stream-item="${item.itemId}"]`);
    if (streamBox) {
      const nextText = live.streamPreview || (live.phase === 'reasoning' ? t('phaseThinking') : live.phase === 'output' ? t('phaseStreaming') : t('phaseWaiting'));
      const atBottom = streamBox.scrollTop + streamBox.clientHeight >= streamBox.scrollHeight - 24;
      streamBox.classList.toggle('empty-stream', !live.streamPreview);
      if (streamBox.textContent !== nextText) {
        streamBox.textContent = nextText;
        if (atBottom) streamBox.scrollTop = streamBox.scrollHeight;
      }
      const charsNode = cardEl.querySelector(`[data-live-chars="${item.itemId}"]`);
      if (charsNode) {
        charsNode.textContent = (live.reasoningChars || live.outputChars)
          ? `think ${live.reasoningChars || 0} ch · out ${live.outputChars || 0} ch`
          : '';
      }
      const ttftNode = cardEl.querySelector(`[data-live-ttft="${item.itemId}"]`);
      if (ttftNode && live.ttftMs != null) {
        ttftNode.textContent = `${t('ttftLabel', { s: (live.ttftMs / 1000).toFixed(1) })} · `;
      }
      const phaseNode = cardEl.querySelector(`[data-live-phase="${item.itemId}"]`);
      if (phaseNode) {
        const badge = statusBadgeInfo(item.status === 'queued' ? 'queued' : (live.phase || 'connecting'));
        const stepText = run.test === 'candy'
          ? t('stepRound', { cur: live.currentStep || 1, total: live.totalSteps || run.runs || 1 })
          : run.test === 'fingerprint'
            ? t('stepSample', { cur: live.currentStep || 1, total: 3 })
            : '';
        phaseNode.replaceChildren(...[
          item.status === 'running' ? el('span', { class: 'pulse-dot' }) : null,
          badge.label,
          stepText ? el('span', { class: 'muted-xs mono', text: `· ${stepText}` }) : null,
          (live.attempt || 1) > 1 ? el('span', { class: 'badge warn', text: t('attemptBadge', { n: live.attempt }) }) : null,
        ].filter(Boolean));
      }
      const barNode = cardEl.querySelector(`[data-live-bar="${item.itemId}"]`);
      if (barNode && (item.progress?.total || 0) > 1) {
        const pct = Math.min(100, Math.round(((item.progress?.completed || 0) / item.progress.total) * 100));
        if (pct > 0) {
          barNode.classList.remove('indeterminate');
          barNode.style.width = `${pct}%`;
        }
      }
      return;
    }
  }
  cardEl.replaceWith(buildEvalCard(item, run));
}

function reuseRunConfig(run) {
  state.selectedPins = new Set((run.items || []).map((i) => i.account?.pin).filter((pin) => state.accounts.some((a) => a.pin === pin)));
  chooseTest(run.test || 'pelican');
  if (run.variant) $('variant').value = run.variant;
  if (run.runs) $('runs').value = String(run.runs);
  if (run.effort !== undefined) $('effort').value = run.effort || '';
  if (run.concurrency) $('concurrency').value = String(run.concurrency);
  if (run.staggerMs !== undefined) $('stagger').value = String(run.staggerMs);
  if (run.requestMode) $('requestMode').value = run.requestMode;
  if (run.customPrompt) $('custom-prompt').value = run.customPrompt;
  renderAccountList();
  renderModels();
  if ([...$('model').options].some((o) => o.value === run.model)) $('model').value = run.model;
  updateStartButton();
  savePrefs();
  switchView('workbench');
}

// -----------------------------------------------------------------------------
// Modals (Pelican Lightbox w/ ←/→ Navigation + Raw Details)
// -----------------------------------------------------------------------------

function openPelicanModal(run, itemId, mode = 'preview') {
  const artworkItems = (run.items || []).filter((i) => i.previewId && i.result?.kind === 'pelican');
  const idx = Math.max(0, artworkItems.findIndex((i) => i.itemId === itemId));
  state.modal = { open: true, items: artworkItems, index: idx, mode, runId: run.id, rawPayload: null };
  document.body.classList.add('modal-open');
  $('modal-backdrop').hidden = false;
  void renderModal();
}

function openRawModal(item, run) {
  state.modal = { open: true, items: [], index: 0, mode: 'raw', runId: run.id, rawPayload: { item, run } };
  document.body.classList.add('modal-open');
  $('modal-backdrop').hidden = false;
  void renderModal();
}

function closeModal() {
  state.modal.open = false;
  document.body.classList.remove('modal-open');
  $('modal-backdrop').hidden = true;
  $('modal-body').replaceChildren();
}

async function renderModal() {
  const m = state.modal;
  const body = $('modal-body');
  if (m.mode === 'raw' && m.rawPayload) {
    const { item } = m.rawPayload;
    $('modal-title').textContent = item.account?.label || t('modalRaw');
    $('modal-subtitle').textContent = `${item.account?.pin || ''} · ${fmtSec(item.durationMs)}`;
    $('modal-nav').hidden = true;
    $('modal-mode-btn').hidden = true;
    const text = JSON.stringify(item.result || { error: item.error }, null, 2);
    $('modal-copy-btn').hidden = false;
    $('modal-copy-btn').textContent = t('copyText');
    $('modal-copy-btn').onclick = (e) => copyToClipboard(text, e.currentTarget);
    body.replaceChildren(el('pre', { class: 'modal-pre', text }));
    return;
  }

  const item = m.items[m.index];
  if (!item) return closeModal();
  $('modal-title').textContent = item.account?.label || 'Pelican';
  $('modal-subtitle').textContent = `${fmtSec(item.durationMs)} · ${fmtTokens(itemUsage(item))}`;
  $('modal-nav').hidden = m.items.length <= 1;
  $('modal-pos').textContent = `${m.index + 1} / ${m.items.length}`;
  $('modal-prev').disabled = m.index <= 0;
  $('modal-next').disabled = m.index >= m.items.length - 1;
  $('modal-mode-btn').hidden = false;
  $('modal-mode-btn').textContent = m.mode === 'preview' ? t('modalCode') : t('modalPreview');
  $('modal-mode-btn').onclick = () => { m.mode = m.mode === 'preview' ? 'code' : 'preview'; void renderModal(); };
  $('modal-copy-btn').hidden = false;
  $('modal-copy-btn').textContent = t('copyText');

  try {
    const art = await fetchPreview(item.previewId);
    $('modal-copy-btn').onclick = (e) => copyToClipboard(item.result?.answer || art.html, e.currentTarget);
    if (m.mode === 'preview') {
      body.replaceChildren(el('iframe', { class: 'modal-iframe', sandbox: 'allow-scripts', title: item.account?.label || 'Pelican', srcdoc: previewDocHtml(art.html) }));
    } else {
      body.replaceChildren(el('pre', { class: 'modal-pre', text: item.result?.answer || art.html }));
    }
  } catch (err) {
    body.replaceChildren(el('div', { class: 'error-box', text: err.message }));
  }
}

// -----------------------------------------------------------------------------
// History View
// -----------------------------------------------------------------------------

async function loadHistory(silent = false) {
  const f = state.historyFilter;
  const params = new URLSearchParams();
  if (f.test && f.test !== 'all') params.set('test', f.test);
  if (f.account) params.set('account', f.account);
  if (f.tag) params.set('tag', f.tag);
  if (f.q) params.set('q', f.q);
  params.set('limit', '100');
  try {
    const res = await api(`/api/history?${params.toString()}`);
    state.historyItems = res.items || [];
    state.historyTotal = res.total || 0;
    $('history-badge').textContent = String(state.historyTotal);
    if (state.view === 'history' && !state.historyDetailRun && !silent) renderHistoryList();
    else if (state.view === 'history' && !state.historyDetailRun) renderHistoryList();
  } catch { /* ignore silently */ }
}

function renderHistoryFilters() {
  const chips = $('history-test-chips');
  chips.replaceChildren();
  const types = [
    { id: 'all', label: t('historyAllTests') },
    { id: 'pelican', label: t('pelican') },
    { id: 'candy', label: t('candy') },
    { id: 'fingerprint', label: t('fingerprint') },
    { id: 'custom', label: t('custom') },
  ];
  for (const type of types) {
    chips.append(el('button', {
      type: 'button',
      class: `seg-btn${state.historyFilter.test === type.id ? ' active' : ''}`,
      text: type.label,
      onclick: () => { state.historyFilter.test = type.id; renderHistoryFilters(); void loadHistory(); },
    }));
  }

  const acctSel = $('history-account-filter');
  const prevAcct = state.historyFilter.account;
  acctSel.replaceChildren(new Option(t('historyAllAccounts'), ''));
  for (const acct of state.accounts) acctSel.add(new Option(acct.label, acct.pin));
  if (prevAcct && ![...acctSel.options].some((o) => o.value === prevAcct)) acctSel.add(new Option(prevAcct, prevAcct));
  acctSel.value = prevAcct;

  const tagSel = $('history-tag-filter');
  const prevTag = state.historyFilter.tag;
  tagSel.replaceChildren(
    new Option(t('historyAllTags'), ''),
    new Option(t('tagNormal'), 'normal'),
    new Option(t('tagDegraded'), 'degraded'),
    new Option(t('tagAnomaly'), 'anomaly'),
    new Option(t('tagRecheck'), 'recheck'),
  );
  tagSel.value = prevTag;

  const activeFilters = (state.historyFilter.account ? 1 : 0) + (state.historyFilter.tag ? 1 : 0);
  const countEl = $('history-filter-count');
  if (countEl) {
    countEl.hidden = activeFilters === 0;
    countEl.textContent = String(activeFilters);
  }
}

function dateGroupKey(ts) {
  const d = new Date(ts || 0);
  if (Number.isNaN(d.getTime())) return 'unknown';
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

function formatDateGroupLabel(ts) {
  const d = new Date(ts || 0);
  if (Number.isNaN(d.getTime())) return '—';
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const target = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diffDays = Math.round((today - target) / 86_400_000);
  if (diffDays === 0) return t('dateToday');
  if (diffDays === 1) return t('dateYesterday');
  const pad = (n) => String(n).padStart(2, '0');
  if (d.getFullYear() === now.getFullYear()) return `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function formatClockTime(ts) {
  const d = new Date(ts || 0);
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function buildHistoryResultNode(row) {
  const tagCounts = new Map();
  let taggedTotal = 0;
  const accts = row.accounts || [];
  for (const a of accts) {
    if (a.tag) {
      tagCounts.set(a.tag, (tagCounts.get(a.tag) || 0) + 1);
      taggedTotal++;
    }
  }
  const parts = [];
  if (taggedTotal > 0) {
    if (taggedTotal === accts.length && tagCounts.get('normal') === accts.length) {
      parts.push({ text: t('historyAllNormal'), tone: 'good' });
    } else {
      const order = [
        { key: 'degraded', tone: 'bad' },
        { key: 'anomaly', tone: 'warn' },
        { key: 'recheck', tone: 'accent' },
        { key: 'normal', tone: 'muted' },
      ];
      for (const item of order) {
        const cnt = tagCounts.get(item.key);
        if (cnt) parts.push({ text: `${tagLabel(item.key)} ${cnt}`, tone: item.tone });
      }
    }
  } else {
    const c = row.counts || {};
    const total = c.total || accts.length || 0;
    if (row.status === 'canceled') parts.push({ text: t('statusCanceled'), tone: 'warn' });
    else if (c.failed > 0) parts.push({ text: `${t('statusFailed')} ${c.failed}`, tone: 'bad' });
    else parts.push({ text: t('historyDoneRatio', { c: c.completed || 0, t: total }), tone: 'muted' });
  }
  const nodes = [];
  parts.forEach((p, idx) => {
    if (idx > 0) nodes.push(el('span', { class: 'res-dot-sep', text: '·' }));
    nodes.push(el('span', { class: `res-tone ${p.tone}`, text: p.text }));
  });
  return el('div', { class: 'history-result' }, ...nodes);
}

function renderHistoryList() {
  const list = $('history-list');
  list.replaceChildren();
  if (state.historyItems.length === 0) {
    list.append(el('div', { class: 'empty-stage', style: 'min-height:280px' },
      el('div', { class: 'empty-stage-ico' }, iconEl('history')),
      el('h3', { text: t('historyEmpty') }),
      el('p', { text: t('historyEmptyDesc') }),
    ));
    return;
  }

  const groups = [];
  const byKey = new Map();
  for (const row of state.historyItems) {
    const key = dateGroupKey(row.startedAt);
    let group = byKey.get(key);
    if (!group) {
      group = { key, label: formatDateGroupLabel(row.startedAt), rows: [] };
      byKey.set(key, group);
      groups.push(group);
    }
    group.rows.push(row);
  }

  for (const group of groups) {
    const panel = el('div', { class: 'history-panel' }, ...group.rows.map((row) => {
      const accts = row.accounts || [];
      const acctCount = row.counts?.total || accts.length || 0;
      const providers = [...new Set(accts.map((a) => a.providerName || a.provider).filter(Boolean))];
      const subText = row.customPrompt
        || [t('historyAccountsCount', { n: acctCount }), providers.slice(0, 2).join(', ')].filter(Boolean).join(' · ');
      return el('div', {
        class: 'history-row',
        tabindex: '0',
        onclick: () => openHistoryDetail(row.id),
        onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); void openHistoryDetail(row.id); } },
      },
        el('div', { class: 'history-time', text: formatClockTime(row.startedAt) }),
        el('div', { class: 'history-main' },
          el('div', { class: 'history-title-line' },
            el('span', { class: 'history-test', text: testName(row.test) }),
            el('span', { class: 'history-model', text: row.model }),
          ),
          el('div', { class: 'history-sub', title: row.customPrompt || accts.map((a) => a.label).join(', '), text: subText }),
        ),
        buildHistoryResultNode(row),
        el('div', { class: 'history-dur', text: fmtSec(row.durationMs) }),
        el('div', { class: 'history-row-end', onclick: (e) => e.stopPropagation() },
          el('button', {
            type: 'button',
            class: 'row-del-btn',
            title: t('historyDelete'),
            'aria-label': t('historyDelete'),
            onclick: () => { void deleteRunRecord(row.id); },
          }, iconEl('trash')),
          iconEl('chevronRight', 'row-chevron'),
        ),
      );
    }));
    list.append(el('section', { class: 'history-group' },
      el('div', { class: 'history-group-head' },
        el('span', { text: group.label }),
        el('span', { class: 'mono', text: t('groupCount', { n: group.rows.length }) }),
      ),
      panel,
    ));
  }
}

async function openHistoryDetail(runId) {
  try {
    const run = await api(`/api/history/${runId}`);
    state.historyDetailRun = run;
    $('history-list-wrap').hidden = true;
    $('history-detail-wrap').hidden = false;
    $('history-detail-meta').textContent = `${fmtTime(run.startedAt)} · ${run.model}`;
    $('history-detail-body').replaceChildren(buildRunView(run, { isHistory: true }));
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function renderHistoryView() {
  renderHistoryFilters();
  if (state.historyDetailRun) {
    $('history-list-wrap').hidden = true;
    $('history-detail-wrap').hidden = false;
    $('history-detail-body').replaceChildren(buildRunView(state.historyDetailRun, { isHistory: true }));
  } else {
    $('history-list-wrap').hidden = false;
    $('history-detail-wrap').hidden = true;
    renderHistoryList();
  }
}

function tagBadgeClass(tag) {
  if (tag === 'normal') return 'good';
  if (tag === 'degraded') return 'bad';
  if (tag === 'anomaly') return 'warn';
  if (tag === 'recheck') return 'accent';
  return '';
}

function fmtPct(ratio) {
  if (ratio == null || !Number.isFinite(ratio)) return '—';
  return `${Math.round(ratio * 100)}%`;
}

async function loadStats() {
  const f = state.statsFilter;
  const params = new URLSearchParams();
  if (f.days) params.set('days', f.days);
  if (f.test && f.test !== 'all') params.set('test', f.test);
  if (f.model) params.set('model', f.model);
  if (f.provider) params.set('provider', f.provider);
  try {
    const data = await api(`/api/stats?${params.toString()}`);
    state.statsData = data;
    if (state.view === 'stats') renderStatsView();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function renderStatsFilters() {
  const chips = $('stats-range-chips');
  if (!chips) return;
  chips.replaceChildren();
  const ranges = [
    { id: '', label: t('statsAllTime') },
    { id: '1', label: t('stats24h') },
    { id: '7', label: t('stats7d') },
    { id: '30', label: t('stats30d') },
  ];
  for (const r of ranges) {
    chips.append(el('button', {
      type: 'button',
      class: `seg-btn${state.statsFilter.days === r.id ? ' active' : ''}`,
      text: r.label,
      onclick: () => { state.statsFilter.days = r.id; renderStatsFilters(); void loadStats(); },
    }));
  }

  const testSel = $('stats-test-filter');
  testSel.replaceChildren(
    new Option(t('historyAllTests'), 'all'),
    new Option(t('fingerprint'), 'fingerprint'),
    new Option(t('candy'), 'candy'),
    new Option(t('pelican'), 'pelican'),
    new Option(t('custom'), 'custom'),
  );
  testSel.value = state.statsFilter.test || 'all';

  const modelSel = $('stats-model-filter');
  const prevModel = state.statsFilter.model;
  modelSel.replaceChildren(new Option(t('statsAllModels'), ''));
  for (const m of state.statsData?.filters?.models || []) modelSel.add(new Option(m, m));
  modelSel.value = [...modelSel.options].some((o) => o.value === prevModel) ? prevModel : '';

  const provSel = $('stats-provider-filter');
  const prevProv = state.statsFilter.provider;
  provSel.replaceChildren(new Option(t('statsAllProviders'), ''));
  for (const p of state.statsData?.filters?.providers || []) provSel.add(new Option(p.name, p.id));
  provSel.value = [...provSel.options].some((o) => o.value === prevProv) ? prevProv : '';

  const activeFilters = (state.statsFilter.model ? 1 : 0) + (state.statsFilter.provider ? 1 : 0);
  const countEl = $('stats-filter-count');
  if (countEl) {
    countEl.hidden = activeFilters === 0;
    countEl.textContent = String(activeFilters);
  }
}

function describeRecentTrend(recent = []) {
  if (!Array.isArray(recent) || recent.length === 0) {
    return { text: t('statsNoTagYet'), tone: 'muted', priority: 9 };
  }
  const latest = recent[0].tag || '';
  if (latest === 'anomaly') return { text: t('trendAnomaly'), tone: 'warn', priority: 3 };
  if (latest === 'recheck') return { text: t('trendRecheck'), tone: 'accent', priority: 4 };
  if (latest === '') return { text: t('trendUntagged'), tone: 'muted', priority: 8 };

  let runLen = 0;
  while (runLen < recent.length && (recent[runLen].tag || '') === latest) runLen++;
  const afterRun = recent[runLen]?.tag || '';

  const window5 = recent.slice(0, 5).map((r) => r.tag).filter((tag) => tag === 'normal' || tag === 'degraded');
  let flips = 0;
  for (let i = 1; i < window5.length; i++) {
    if (window5[i] !== window5[i - 1]) flips++;
  }
  if (window5.length >= 4 && flips >= 3) {
    return { text: t('trendFluctuating'), tone: 'warn', priority: 2 };
  }

  if (latest === 'degraded') {
    if (recent.length === 1) return { text: t('trendSingleDegraded'), tone: 'bad', priority: 1 };
    if (afterRun === 'normal') {
      return {
        text: runLen >= 2 ? t('trendStartedDegradedN', { n: runLen }) : t('trendStartedDegraded'),
        tone: 'bad',
        priority: 0,
      };
    }
    if (runLen >= 2) return { text: t('trendConsecutiveDegraded', { n: runLen }), tone: 'bad', priority: 1 };
    return { text: t('trendRecentDegraded'), tone: 'bad', priority: 1 };
  }

  // latest === 'normal'
  if (recent.length === 1) return { text: t('trendSingleNormal'), tone: 'good', priority: 7 };
  if (afterRun === 'degraded') return { text: t('trendRecovered', { n: runLen }), tone: 'good', priority: 5 };
  if (runLen >= 3) return { text: t('trendConsecutiveNormal', { n: runLen }), tone: 'good', priority: 6 };
  return { text: t('trendRecentNormal'), tone: 'good', priority: 6 };
}

function accountHealthRatio(acct) {
  const denom = (acct.normal || 0) + (acct.degraded || 0);
  if (denom === 0) return { denom: 0, ratio: null };
  return { denom, ratio: (acct.degraded || 0) / denom };
}

function sortStatsAccounts(list) {
  const mode = state.statsFilter.sort || 'trend';
  return [...list].sort((a, b) => {
    if (mode === 'healthy') {
      const ra = accountHealthRatio(a).ratio;
      const rb = accountHealthRatio(b).ratio;
      const na = ra == null ? -1 : 1 - ra;
      const nb = rb == null ? -1 : 1 - rb;
      return nb - na || (b.normal || 0) - (a.normal || 0) || b.total - a.total;
    }
    if (mode === 'degraded') {
      const ra = accountHealthRatio(a).ratio ?? -1;
      const rb = accountHealthRatio(b).ratio ?? -1;
      return rb - ra || (b.degraded || 0) - (a.degraded || 0) || b.total - a.total;
    }
    if (mode === 'total') return b.total - a.total || (b.degraded || 0) - (a.degraded || 0);
    if (mode === 'recent') return (b.latestAt || 0) - (a.latestAt || 0);
    const ta = describeRecentTrend(a.recent);
    const tb = describeRecentTrend(b.recent);
    return ta.priority - tb.priority || (b.degraded || 0) - (a.degraded || 0) || (b.latestAt || 0) - (a.latestAt || 0);
  });
}

function renderStatsSummary(data) {
  const ov = data.overview;
  const acctCount = (data.byAccount || []).length;
  const stats = [
    { key: 'normal', label: t('tagNormal'), val: ov.normal || 0, cls: '' },
    { key: 'degraded', label: t('tagDegraded'), val: ov.degraded || 0, cls: ov.degraded > 0 ? 'bad' : '' },
    { key: 'recheck', label: t('tagRecheck'), val: ov.recheck || 0, cls: '' },
    { key: 'anomaly', label: t('tagAnomaly'), val: ov.anomaly || 0, cls: '' },
    { key: 'untagged', label: t('statsTagUntagged'), val: ov.untagged || 0, cls: '' },
  ].filter((s) => s.val > 0 || s.key === 'normal' || s.key === 'degraded');

  return el('div', { class: 'stats-summary-strip' },
    el('div', { class: 'summary-left', text: t('statsSummaryMeta', { items: ov.items, accounts: acctCount }) }),
    el('div', { class: 'summary-metrics' },
      ...stats.map((s) => el('span', { class: `summary-stat${s.cls ? ` ${s.cls}` : ''}` },
        el('span', { class: `summary-dot ${s.key}` }),
        el('span', { text: s.label }),
        el('strong', { text: String(s.val) }),
      )),
    ),
  );
}

function renderRecentTimeline(acct) {
  const recent = (acct.recent || []).slice(0, 10);
  const timeline = [...recent].reverse(); // oldest on left -> newest on right
  const pad = Math.max(0, 10 - timeline.length);
  const nodes = [];
  for (let i = 0; i < pad; i++) {
    nodes.push(el('span', { class: 'trend-slot-empty', 'aria-hidden': 'true' }));
  }
  timeline.forEach((dot, idx) => {
    const isLatest = idx === timeline.length - 1;
    const label = `${fmtTime(dot.at)} · ${testName(dot.test)} · ${dot.model}${dot.tag ? ` · ${tagLabel(dot.tag)}` : ` · ${t('statsNoTagYet')}`}${dot.fpModel ? ` (${dot.fpModel})` : ''}`;
    nodes.push(el('button', {
      type: 'button',
      class: `trend-tile${isLatest ? ' is-latest' : ''}`,
      dataset: { tag: dot.tag || '' },
      title: label,
      'aria-label': label,
      onclick: (e) => {
        e.stopPropagation();
        switchView('history');
        void openHistoryDetail(dot.runId);
      },
    }, el('span', { class: 'trend-bar' })));
  });
  return el('div', { class: 'trend-strip' }, ...nodes);
}

function renderAccountHealthList(data) {
  const sortSel = el('select', {
    id: 'stats-sort',
    class: 'stats-sort-select',
    'aria-label': t('statsSortTrend'),
    onchange: (e) => {
      state.statsFilter.sort = e.target.value || 'trend';
      renderStatsView();
    },
  },
    new Option(t('statsSortTrend'), 'trend'),
    new Option(t('statsSortDegraded'), 'degraded'),
    new Option(t('statsSortHealthy'), 'healthy'),
    new Option(t('statsSortTotal'), 'total'),
    new Option(t('statsSortRecent'), 'recent'),
  );
  sortSel.value = state.statsFilter.sort || 'trend';

  const rows = sortStatsAccounts(data.byAccount || []);
  const items = rows.map((acct) => {
    const trend = describeRecentTrend(acct.recent);
    const expanded = state.expandedAccounts.has(acct.pin);
    const { denom, ratio } = accountHealthRatio(acct);
    const ratioMainText = denom === 0 ? '—' : `${acct.degraded}/${denom}`;
    const ratioCls = denom === 0 ? 'muted' : acct.degraded > 0 ? 'bad' : 'good';
    const subModel = acct.fpTopMismatch ? t('statsLikeModel', { m: acct.fpTopMismatch }) : '';

    const tagParts = [
      acct.normal ? `${t('tagNormal')} ${acct.normal}` : '',
      acct.degraded ? `${t('tagDegraded')} ${acct.degraded}` : '',
      acct.recheck ? `${t('tagRecheck')} ${acct.recheck}` : '',
      acct.anomaly ? `${t('tagAnomaly')} ${acct.anomaly}` : '',
      acct.untagged ? `${t('statsTagUntagged')} ${acct.untagged}` : '',
    ].filter(Boolean).join(' · ') || '—';

    const signalParts = [];
    if (acct.fpTotal > 0) signalParts.push(t('statsFpShort', { m: acct.fpMatch, t: acct.fpTotal }));
    if (acct.candyGraded > 0) signalParts.push(t('statsCandyShort', { c: acct.candyCorrect, g: acct.candyGraded }));
    const signalsText = signalParts.join(' · ') || '—';

    const perfParts = [
      acct.avgDurationMs > 0 ? fmtSec(acct.avgDurationMs) : '—',
      acct.avgTtftMs != null ? `TTFT ${(acct.avgTtftMs / 1000).toFixed(1)}s` : '',
      `${acct.totalTokens} tok`,
      acct.totalQuotaDelta5h > 0 ? `5h ${acct.totalQuotaDelta5h}%` : '',
    ].filter(Boolean).join(' · ');

    const detail = el('div', { class: 'health-row-detail', hidden: !expanded },
      el('div', { class: 'detail-meta-grid' },
        el('div', { class: 'detail-kv' },
          el('span', { class: 'detail-k', text: t('statsDetailTags') }),
          el('span', { class: 'detail-v', text: tagParts }),
        ),
        el('div', { class: 'detail-kv' },
          el('span', { class: 'detail-k', text: t('statsDetailSignals') }),
          el('span', { class: 'detail-v', text: signalsText }),
        ),
        el('div', { class: 'detail-kv' },
          el('span', { class: 'detail-k', text: t('statsDetailPerf') }),
          el('span', { class: 'detail-v', text: perfParts }),
        ),
      ),
      el('button', {
        type: 'button',
        class: 'btn-ghost sm',
        onclick: (e) => {
          e.stopPropagation();
          state.historyFilter.account = acct.pin;
          switchView('history');
        },
      }, t('statsViewAcctHistory'), iconEl('arrowRight')),
    );

    const itemEl = el('div', { class: `health-item${expanded ? ' expanded' : ''}`, dataset: { acctPin: acct.pin } },
      el('div', {
        class: 'health-row-main',
        role: 'button',
        tabindex: '0',
        'aria-expanded': String(expanded),
        onclick: () => {
          const next = !state.expandedAccounts.has(acct.pin);
          if (next) state.expandedAccounts.add(acct.pin);
          else state.expandedAccounts.delete(acct.pin);
          itemEl.classList.toggle('expanded', next);
          detail.hidden = !next;
          itemEl.querySelector('.health-row-main')?.setAttribute('aria-expanded', String(next));
        },
        onkeydown: (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            e.currentTarget.click();
          }
        },
      },
        el('div', { class: 'acct-cell' },
          el('div', { class: 'acct-cell-name', title: acct.pin, text: acct.label }),
          el('div', { class: 'acct-cell-sub' },
            acct.plan ? el('span', { class: 'mini-tag', text: acct.plan }) : null,
            el('span', { text: acct.providerName || acct.provider || '—' }),
            el('span', { class: 'mono', text: `· ${acct.total}` }),
          ),
        ),
        renderRecentTimeline(acct),
        el('div', { class: 'trend-summary-cell' },
          el('span', { class: `trend-label ${trend.tone}`, text: trend.text }),
          subModel ? el('span', { class: 'trend-sub', title: acct.fpTopMismatch, text: subModel }) : null,
        ),
        el('div', { class: 'ratio-cell' },
          el('span', { class: `ratio-main ${ratioCls}`, text: ratioMainText }),
          denom >= 3 ? el('span', { class: 'ratio-sub', text: fmtPct(ratio) }) : null,
        ),
        iconEl('chevronRight', 'expand-ico'),
      ),
      detail,
    );
    return itemEl;
  });

  return el('section', { class: 'health-panel' },
    el('div', { class: 'health-panel-head' },
      el('div', { class: 'health-title-group' },
        el('h3', { text: t('statsSectionHealth') }),
        el('button', {
          type: 'button',
          class: 'info-tip',
          title: t('statsTagRuleNote'),
          'aria-label': t('statsTagRuleNote'),
          onclick: () => showToast(t('statsTagRuleNote')),
        }, iconEl('info')),
      ),
      sortSel,
    ),
    el('div', { class: 'health-cols-head' },
      el('span', { text: t('statsColAccount') }),
      el('span', { class: 'col-right', text: t('statsColTimeline') }),
      el('span', { text: t('statsColTrend') }),
      el('span', { class: 'col-right', text: t('statsColRatio') }),
      el('span', {}),
    ),
    ...items,
  );
}

function renderFingerprintSummary(data) {
  const ov = data.overview;
  const fpModels = data.fingerprintModels || [];
  if (!ov.fpTotal && fpModels.length === 0) return null;
  const top = fpModels[0] || null;
  const fpMax = Math.max(1, ...fpModels.map((m) => m.count));

  const bodyEl = el('div', { class: 'fp-footer-body', hidden: !state.fpFooterOpen },
    el('div', { class: 'fp-dist-list' }, ...fpModels.slice(0, 8).map((entry) => {
      const other = Math.max(0, entry.count - entry.matchCount - entry.mismatchCount);
      return el('div', { class: 'fp-dist-row' },
        el('span', { class: 'fp-dist-name', title: entry.model, text: entry.model }),
        el('div', { class: 'fp-dist-track' },
          entry.matchCount > 0 ? el('span', { class: 'fp-dist-fill-match', style: `width:${(entry.matchCount / fpMax) * 100}%` }) : null,
          entry.mismatchCount > 0 ? el('span', { class: 'fp-dist-fill-mismatch', style: `width:${(entry.mismatchCount / fpMax) * 100}%` }) : null,
          other > 0 ? el('span', { class: 'fp-dist-fill-other', style: `width:${(other / fpMax) * 100}%` }) : null,
        ),
        el('span', { class: 'fp-dist-count', text: String(entry.count) }),
      );
    })),
  );

  const toggleText = el('span', { text: t(state.fpFooterOpen ? 'statsCollapse' : 'statsExpand') });
  const toggleIcon = iconEl(state.fpFooterOpen ? 'chevronDown' : 'chevronRight');

  return el('section', { class: 'fp-footer-panel' },
    el('button', {
      type: 'button',
      class: 'fp-footer-head',
      'aria-expanded': String(state.fpFooterOpen),
      onclick: (e) => {
        state.fpFooterOpen = !state.fpFooterOpen;
        bodyEl.hidden = !state.fpFooterOpen;
        toggleText.textContent = t(state.fpFooterOpen ? 'statsCollapse' : 'statsExpand');
        toggleIcon.innerHTML = ICONS[state.fpFooterOpen ? 'chevronDown' : 'chevronRight'];
        e.currentTarget.setAttribute('aria-expanded', String(state.fpFooterOpen));
      },
    },
      el('div', { class: 'fp-footer-summary' },
        el('strong', { text: t('statsFpShort', { m: ov.fpMatch, t: ov.fpTotal }) }),
        top ? el('span', { class: 'res-dot-sep', text: '·' }) : null,
        top ? el('span', { class: 'mono', text: t('statsFpFooterTop', { m: top.model, n: top.count }) }) : null,
      ),
      el('span', { class: 'fp-footer-toggle' }, toggleText, toggleIcon),
    ),
    bodyEl,
  );
}

function renderStatsView() {
  renderStatsFilters();
  const body = $('stats-body');
  if (!body) return;
  const data = state.statsData;
  if (!data || !data.overview || data.overview.items === 0) {
    body.replaceChildren(el('div', { class: 'empty-stage', style: 'min-height:300px' },
      el('div', { class: 'empty-stage-ico' }, iconEl('barChart')),
      el('h3', { text: t('statsEmptyTitle') }),
      el('p', { text: t('statsEmptyDesc') }),
    ));
    return;
  }
  const nodes = [renderStatsSummary(data), renderAccountHealthList(data)];
  const fpFooter = renderFingerprintSummary(data);
  if (fpFooter) nodes.push(fpFooter);
  body.replaceChildren(...nodes);
}

function switchView(view) {
  state.view = view;
  for (const tab of document.querySelectorAll('.nav-tab')) {
    const active = tab.dataset.view === view;
    tab.classList.toggle('active', active);
    tab.setAttribute('aria-selected', String(active));
  }
  $('view-workbench').hidden = view !== 'workbench';
  $('view-history').hidden = view !== 'history';
  $('view-stats').hidden = view !== 'stats';
  if (view === 'history') {
    state.historyDetailRun = null;
    void loadHistory();
    renderHistoryView();
  } else if (view === 'stats') {
    void loadStats();
    renderStatsView();
  } else {
    renderWorkbenchStage(true);
  }
}

// -----------------------------------------------------------------------------
// Data Loading, SSE Stream, and Actions
// -----------------------------------------------------------------------------

async function loadCatalog() {
  if (state.refreshing) return;
  state.refreshing = true;
  $('refresh').disabled = true;
  showNotice('');
  try {
    const catalog = await api('/api/catalog');
    state.accounts = catalog.accounts || [];
    state.models = catalog.models || [];
    state.customPresets = catalog.customPresets || [];
    if (catalog.fingerprint) state.fingerprint = catalog.fingerprint;

    const isFirstLoad = !state.prefsReady;
    if (isFirstLoad) {
      const diskPrefs = catalog.prefs && typeof catalog.prefs === 'object' ? catalog.prefs : {};
      state.savedPrefs = { ...DEFAULT_PREFS, ...loadPrefs(), ...diskPrefs };
      applyPrefsToControls(state.savedPrefs);
    }

    // Restore saved selection or default to enabled codex accounts (never mix providers automatically).
    if (isFirstLoad || state.selectedPins.size === 0) {
      const savedList = isFirstLoad ? state.savedPrefs.selectedPins : (state.savedPrefs.selectedPins || []);
      const saved = (Array.isArray(savedList) ? savedList : []).filter((p) => state.accounts.some((a) => a.pin === p));
      if (saved.length > 0 && state.selectedPins.size === 0) {
        state.selectedPins = new Set(saved);
      } else if (state.selectedPins.size === 0) {
        const groups = sortedProviderGroups(state.accounts);
        const preferred = groups.find((g) => g.provider === 'codex' && g.hasOn) || groups.find((g) => g.hasOn && g.hasModels) || groups[0];
        if (preferred) {
          const withQuota = preferred.rows.filter((a) => a.on && (a.quota?.w5h?.remaining ?? 100) > 0);
          const fallback = withQuota.length > 0 ? withQuota : preferred.rows.filter((a) => a.on);
          state.selectedPins = new Set((fallback.length > 0 ? fallback : preferred.rows.slice(0, 1)).map((a) => a.pin));
        }
      } else {
        state.selectedPins = new Set([...state.selectedPins].filter((p) => state.accounts.some((a) => a.pin === p)));
      }
    } else {
      state.selectedPins = new Set([...state.selectedPins].filter((p) => state.accounts.some((a) => a.pin === p)));
    }

    renderProviderChips();
    renderAccountList();
    renderModels();
    renderPresetChips();
    renderFingerprintUI();
    renderHistoryFilters();
    if (isFirstLoad) state.prefsReady = true;
  } catch (err) {
    showNotice(`${t('catalogFailed')}：${err.message}`);
  } finally {
    state.refreshing = false;
    $('refresh').disabled = false;
    updateStartButton();
  }
}

function connectEvents() {
  if (state.sseRetryTimer) {
    clearTimeout(state.sseRetryTimer);
    state.sseRetryTimer = null;
  }
  if (state.eventSource) {
    try { state.eventSource.close(); } catch { /* ignore */ }
  }
  const url = `./api/events?token=${encodeURIComponent(token)}`;
  const es = new EventSource(url);
  state.eventSource = es;

  es.onerror = () => {
    if (state.eventSource !== es || state.sseRetryTimer) return;
    try { es.close(); } catch { /* ignore */ }
    const delay = state.sseRetryDelay;
    state.sseRetryDelay = Math.min(15_000, Math.round(delay * 1.6));
    state.sseRetryTimer = setTimeout(async () => {
      state.sseRetryTimer = null;
      if (state.eventSource !== es) return;
      const rotated = await refreshPageToken();
      connectEvents();
      if (rotated) {
        void loadCatalog();
        void loadHistory(true);
      }
    }, delay);
  };

  es.addEventListener('snapshot', (e) => {
    state.sseRetryDelay = 1200;
    try {
      const { runs } = JSON.parse(e.data);
      state.runs.clear();
      for (const run of runs || []) state.runs.set(run.id, run);
      if (!state.activeRunId || !state.runs.has(state.activeRunId)) {
        state.activeRunId = sortedRuns()[0]?.id || null;
      }
      renderActivePill();
      renderRunStrip();
      if (state.view === 'workbench') renderWorkbenchStage(true);
    } catch { /* ignore */ }
  });

  es.addEventListener('run:deleted', (e) => {
    try {
      const { runId } = JSON.parse(e.data);
      if (runId) applyRunDeleted(runId);
    } catch { /* ignore */ }
  });

  es.addEventListener('runs:cleared', (e) => {
    try {
      const { keptRunIds } = JSON.parse(e.data);
      applyRunsCleared(keptRunIds || []);
    } catch { /* ignore */ }
  });

  es.addEventListener('run:created', (e) => {
    try {
      const run = JSON.parse(e.data);
      state.runs.set(run.id, run);
      renderActivePill();
      renderRunStrip();
    } catch { /* ignore */ }
  });

  es.addEventListener('item:update', (e) => {
    try {
      const { runId, item, progress, counts } = JSON.parse(e.data);
      patchItemCard(runId, item, progress, counts);
    } catch { /* ignore */ }
  });

  es.addEventListener('run:updated', (e) => {
    try {
      const run = JSON.parse(e.data);
      state.runs.set(run.id, run);
      renderActivePill();
      renderRunStrip();
      if (state.view === 'workbench' && state.activeRunId === run.id) renderWorkbenchStage(true);
    } catch { /* ignore */ }
  });

  es.addEventListener('run:done', (e) => {
    try {
      const run = JSON.parse(e.data);
      state.runs.set(run.id, run);
      renderActivePill();
      renderRunStrip();
      if (state.view === 'workbench' && state.activeRunId === run.id) renderWorkbenchStage(true);
      void loadHistory(true);
      if (state.view === 'stats') void loadStats(true);
    } catch { /* ignore */ }
  });
}

async function startRun() {
  const pins = [...state.selectedPins];
  const model = $('model').value;
  if (pins.length === 0 || !model) {
    showToast(t('startBtnEmpty'), 'error');
    return;
  }
  const body = {
    accounts: pins,
    model,
    test: state.test,
    runs: Number($('runs').value) || 1,
    variant: $('variant').value,
    effort: $('effort').value,
    concurrency: Number($('concurrency').value) || 3,
    staggerMs: Number($('stagger').value) || 0,
    requestMode: $('requestMode').value,
    customPrompt: state.test === 'custom' ? $('custom-prompt').value.trim() : '',
  };
  if (state.test === 'custom' && !body.customPrompt) {
    showToast(t('customPromptPlaceholder'), 'error');
    $('custom-prompt').focus();
    return;
  }
  showNotice('');
  try {
    const started = await api('/api/run', { method: 'POST', body: JSON.stringify(body) });
    state.runs.set(started.id, started);
    state.activeRunId = started.id;
    renderActivePill();
    renderRunStrip();
    renderWorkbenchStage(true);
    savePrefs();
  } catch (err) {
    showNotice(`${t('runFailed')}：${err.message}`);
  }
}

function init() {
  const params = new URLSearchParams(location.search);
  const hostTheme = params.get('theme');
  if (hostTheme === 'dark' || hostTheme === 'light') state.hostTheme = hostTheme;

  let savedLang = '';
  let savedTheme = '';
  try {
    savedLang = localStorage.getItem(LANG_KEY) || '';
    savedTheme = localStorage.getItem(THEME_KEY) || '';
  } catch { /* ignore */ }
  state.language = normalizeLanguage(savedLang || navigator.language || 'zh-Hans');
  if (['auto', 'light', 'dark'].includes(savedTheme)) state.themeMode = savedTheme;

  for (let i = 1; i <= 10; i++) $('runs').add(new Option(String(i), String(i)));

  state.savedPrefs = { ...DEFAULT_PREFS, ...loadPrefs() };
  applyPrefsToControls(state.savedPrefs);

  for (const tab of document.querySelectorAll('.nav-tab')) {
    tab.onclick = () => switchView(tab.dataset.view);
  }
  for (const btn of document.querySelectorAll('.seg-btn')) {
    btn.onclick = () => chooseTest(btn.dataset.test);
  }

  $('theme-btn').onclick = () => {
    state.themeMode = state.themeMode === 'auto' ? 'dark' : state.themeMode === 'dark' ? 'light' : 'auto';
    try { localStorage.setItem(THEME_KEY, state.themeMode); } catch { /* ignore */ }
    applyTheme();
  };
  $('language').onchange = () => {
    state.language = normalizeLanguage($('language').value);
    try { localStorage.setItem(LANG_KEY, state.language); } catch { /* ignore */ }
    renderStaticChrome();
  };
  $('refresh').onclick = () => { void loadCatalog(); };
  $('bank-refresh-btn').onclick = () => { void refreshFingerprintBank(); };
  $('fp-update-btn').onclick = () => { void refreshFingerprintBank(); };
  $('active-pill').onclick = () => {
    const running = sortedRuns().find((r) => r.running);
    if (running) {
      state.activeRunId = running.id;
      switchView('workbench');
      renderRunStrip();
      renderWorkbenchStage(true);
    }
  };
  $('provider-filter').onchange = (e) => {
    state.providerFilter = e.target.value || 'all';
    renderAccountList();
    savePrefs();
  };
  $('model-search').oninput = (e) => {
    state.modelSearch = e.target.value;
    renderModels();
  };
  $('account-search').oninput = (e) => { state.accountSearch = e.target.value; renderAccountList(); };
  $('pick-enabled').onclick = () => {
    for (const a of filteredAccounts()) if (a.on) state.selectedPins.add(a.pin);
    renderAccountList(); renderModels(); updateStartButton(); savePrefs();
  };
  $('pick-all').onclick = () => {
    for (const a of filteredAccounts()) state.selectedPins.add(a.pin);
    renderAccountList(); renderModels(); updateStartButton(); savePrefs();
  };
  $('pick-none').onclick = () => {
    state.selectedPins.clear();
    renderAccountList(); renderModels(); updateStartButton(); savePrefs();
  };
  for (const id of ['variant', 'runs', 'effort', 'concurrency', 'stagger', 'requestMode', 'custom-prompt']) {
    $(id).onchange = savePrefs;
  }
  $('custom-prompt').oninput = savePrefs;
  $('start').onclick = () => { void startRun(); };
  $('run-strip').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-action]');
    const group = btn?.closest('[data-run-id]');
    if (!btn || !group) return;
    const runId = group.dataset.runId;
    if (btn.dataset.action === 'select') {
      if (state.activeRunId !== runId) {
        state.activeRunId = runId;
        renderRunStrip();
        renderWorkbenchStage(true);
      }
    } else if (btn.dataset.action === 'delete') {
      void deleteRunRecord(runId);
    }
  });

  // History controls
  const closePopovers = () => {
    state.openPopover = null;
    for (const id of ['history-filter-panel', 'history-more-panel', 'stats-filter-panel', 'stats-more-panel']) {
      const node = $(id);
      if (node) node.hidden = true;
    }
  };
  const togglePopover = (key, panelId, e) => {
    e.stopPropagation();
    const next = state.openPopover === key ? null : key;
    closePopovers();
    if (next) {
      state.openPopover = next;
      const panel = $(panelId);
      if (panel) panel.hidden = false;
    }
  };
  for (const id of ['history-filter-panel', 'history-more-panel', 'stats-filter-panel', 'stats-more-panel']) {
    $(id)?.addEventListener('click', (e) => e.stopPropagation());
  }

  $('history-back').onclick = () => { state.historyDetailRun = null; renderHistoryView(); };
  $('history-filter-btn').onclick = (e) => togglePopover('history-filter', 'history-filter-panel', e);
  $('history-more-btn').onclick = (e) => togglePopover('history-more', 'history-more-panel', e);
  $('history-filter-reset').onclick = () => {
    state.historyFilter.account = '';
    state.historyFilter.tag = '';
    renderHistoryFilters();
    void loadHistory();
  };
  $('history-account-filter').onchange = (e) => { state.historyFilter.account = e.target.value; renderHistoryFilters(); void loadHistory(); };
  $('history-tag-filter').onchange = (e) => { state.historyFilter.tag = e.target.value; renderHistoryFilters(); void loadHistory(); };
  $('history-search').oninput = (e) => { state.historyFilter.q = e.target.value; void loadHistory(); };
  $('history-export').onclick = () => { closePopovers(); downloadJson(`codex-eval-history-${new Date().toISOString().slice(0, 10)}.json`, state.historyItems); };
  $('history-clear').onclick = async () => {
    closePopovers();
    if (!window.confirm(t('historyConfirmClear'))) return;
    try {
      await api('/api/history', { method: 'DELETE' });
      const kept = [...state.runs.values()].filter((r) => r.running).map((r) => r.id);
      applyRunsCleared(kept);
    } catch (err) { showToast(err.message, 'error'); }
  };

  // Stats controls
  $('stats-filter-btn').onclick = (e) => togglePopover('stats-filter', 'stats-filter-panel', e);
  $('stats-more-btn').onclick = (e) => togglePopover('stats-more', 'stats-more-panel', e);
  $('stats-filter-reset').onclick = () => {
    state.statsFilter.model = '';
    state.statsFilter.provider = '';
    renderStatsFilters();
    void loadStats();
  };
  $('stats-test-filter').onchange = (e) => { state.statsFilter.test = e.target.value || 'all'; void loadStats(); };
  $('stats-model-filter').onchange = (e) => { state.statsFilter.model = e.target.value || ''; renderStatsFilters(); void loadStats(); };
  $('stats-provider-filter').onchange = (e) => { state.statsFilter.provider = e.target.value || ''; renderStatsFilters(); void loadStats(); };
  $('stats-export').onclick = () => {
    closePopovers();
    if (state.statsData) downloadJson(`codex-eval-stats-${new Date().toISOString().slice(0, 10)}.json`, state.statsData);
  };
  $('stats-select-degraded').onclick = () => {
    const accounts = state.statsData?.byAccount || [];
    const latestDegraded = accounts.filter((a) => a.latestTag === 'degraded').map((a) => a.pin);
    const pool = latestDegraded.length > 0 ? latestDegraded : accounts.filter((a) => a.degraded > 0).map((a) => a.pin);
    const valid = pool.filter((pin) => state.accounts.some((a) => a.pin === pin));
    if (valid.length === 0) {
      showToast(t('statsSelectDegradedNone'), 'error');
      return;
    }
    state.selectedPins = new Set(valid);
    renderAccountList();
    renderModels();
    updateStartButton();
    savePrefs();
    switchView('workbench');
    showToast(t('statsSelectDegradedDone', { n: valid.length }), 'ok');
  };

  // Modal controls
  $('modal-close').addEventListener('click', (e) => { e.stopPropagation(); closeModal(); });
  $('modal-backdrop').addEventListener('click', (e) => { if (e.target === $('modal-backdrop')) closeModal(); });
  $('modal-prev').addEventListener('click', (e) => { e.stopPropagation(); if (state.modal.index > 0) { state.modal.index--; void renderModal(); } });
  $('modal-next').addEventListener('click', (e) => { e.stopPropagation(); if (state.modal.index < state.modal.items.length - 1) { state.modal.index++; void renderModal(); } });
  document.addEventListener('click', () => {
    if (state.openTagMenuKey) {
      state.openTagMenuKey = null;
      document.querySelectorAll('.tag-menu').forEach((m) => m.remove());
      document.querySelectorAll('.eval-card.menu-open').forEach((c) => c.classList.remove('menu-open'));
    }
    if (state.openPopover) closePopovers();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.openPopover) closePopovers();
    if (!state.modal.open) return;
    if (e.key === 'Escape') closeModal();
    else if (e.key === 'ArrowLeft' && state.modal.mode !== 'raw' && state.modal.index > 0) { state.modal.index--; void renderModal(); }
    else if (e.key === 'ArrowRight' && state.modal.mode !== 'raw' && state.modal.index < state.modal.items.length - 1) { state.modal.index++; void renderModal(); }
  });

  window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', () => {
    if (state.themeMode === 'auto') applyTheme();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && (!state.eventSource || state.eventSource.readyState === EventSource.CLOSED)) {
      if (state.sseRetryTimer) {
        clearTimeout(state.sseRetryTimer);
        state.sseRetryTimer = null;
      }
      state.sseRetryDelay = 1200;
      void refreshPageToken().then((rotated) => {
        connectEvents();
        if (rotated) {
          void loadCatalog();
          void loadHistory(true);
          if (state.view === 'stats') void loadStats(true);
        }
      });
    }
  });

  applyPrefsToControls(state.savedPrefs);
  renderStaticChrome();
  connectEvents();
  void loadCatalog();
  void loadHistory(true);
}

init();
