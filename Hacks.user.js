// ==UserScript==
// @name         Puffer Party Cheat (Krillion)
// @namespace    https://github.com/cocolamaalexa/Puffer-Party-Cheats/blob/main/Hacks.user.js
// @version      2.3.0
// @description  Auto-fetches rare, valid answers for the live Puffer Party category, with multi-model consensus, constraint filtering, and cleaner controls.
// @author cocolamaalexa
// @match        https://krillion.io/*
// @match        https://party.krillion.io/*
// @run-at       document-start
// @sandbox      raw
// @inject-into  page
// @grant        none
// ==/UserScript==

/**
 * Puffer Party Cheat
 * ------------------
 * Hooks the party WebSocket / SSE feed, learns the live category and the
 * answers already burned, then ranks the rarest *unused, valid* answers
 * from a local index built out of public answer archives.
 *
 * When the index has nothing, a *batch* of Gemini models is asked. Answers
 * are kept only when at least N models in the same batch agree (cross-check)
 * so a single bad model can't poison the list.
 *
 * Keys (Mac shown; on Windows use Ctrl in place of ⌥ where noted):
 *   ⌥K / ⌘⇧K    toggle the panel           ⌥.   fill the top unused
 *   ⌥R / ⌘⇧R    rebuild the index          ⌥,   toggle "show used"
 *   ⌥A          auto type                  ⌥1-9 fill Nth visible answer
 */

(function () {
  'use strict';

  /* ============================================================ *
   * Configuration
   * ============================================================ */

  const VERSION = 8;
  const META_VERSION = '2.3.0';

  const LS_INDEX = 'pp-cheat:index:v' + VERSION;
  const LS_PREFS = 'pp-cheat:prefs:v' + VERSION;

  // Public answer sources. We try each in order and merge what we get.
  const DATASET_URLS = [
    'https://raw.githubusercontent.com/StruggleYang/krillion-dataset/main/data/krillion_dives.json',
    'https://raw.githubusercontent.com/StruggleYang/krillion-dataset/master/data/krillion_dives.json',
    'https://raw.githubusercontent.com/StruggleYang/krillion-archive/main/data/krillion_dives.json'
  ];
  const ARCHIVE_BASE = 'https://krilliongame.com/data/v2/';
  const ARCHIVE_BACK = 90;
  const ARCHIVE_HARD_CAP = 6;

  const MAX_ANSWERS = 120;
  const BUDGET = 3_500_000;
  const TTL = 12 * 3600 * 1000;

  const AI_TIMEOUT = 12_000;
  const AI_TOTAL_BUDGET = 16_000;
  const AI_BATCH_SIZE = 99;          // legacy, no longer used by round-robin
  const AI_RETRY_BACKOFF = [800];
  const AI_MAX = 45;

  // ============================================================ *
  //  AI providers — each one auto-detected from the key prefix.
  //
  //  Free / cheap recommendations (Nov 2026):
  //    • Google Gemini  — https://aistudio.google.com (AIzaSy… key)
  //    • Groq           — https://console.groq.com (gsk_… key)   ← very fast
  //    • OpenRouter     — https://openrouter.ai (sk-or-… key)    ← many :free
  //    • Mistral AI     — https://console.mistral.ai (sk-… key)  ← small free tier
  //
  //  Each provider exposes a uniform buildRequest / parseResponse so the
  //  AI logic below is provider-agnostic.
  // ============================================================ */

  const PROVIDERS = {
    gemini: {
      label: 'Gemini',
      hint: 'aistudio.google.com  →  AIzaSy…',
      detect: k => /^AIzaSy/.test(k),
      defaults: 'gemini-3.1-flash-lite, gemini-3.5-flash-lite, gemini-2.5-flash-lite, gemma-4-26b-a4b-it, gemini-flash-latest, gemini-3-flash-preview',
      buildRequest(model, prompt, key) {
        return {
          url: 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) +
               ':generateContent?key=' + encodeURIComponent(key),
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            generationConfig: {
              temperature: 0.7,
              topP: 0.95,
              responseMimeType: 'application/json',
              maxOutputTokens: 1500
            }
          })
        };
      },
      parseText(j) { return j?.candidates?.[0]?.content?.parts?.[0]?.text || ''; },
      discoverUrl(key) {
        return 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=200&key=' + encodeURIComponent(key);
      },
      parseDiscover(j) {
        return (j.models || [])
          .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
          .map(m => String(m.name || '').replace(/^models\//, ''))
          .filter(n => /gemini|gemma/i.test(n));
      }
    },
    groq: {
      label: 'Groq',
      hint: 'console.groq.com  →  gsk_…',
      detect: k => /^gsk_/.test(k),
      defaults: 'llama-3.1-8b-instant, llama-3.3-70b-versatile, mixtral-8x7b-32768, gemma2-9b-it',
      buildRequest(model, prompt, key) {
        return {
          url: 'https://api.groq.com/openai/v1/chat/completions',
          method: 'POST',
          headers: { 'content-type': 'application/json', 'authorization': 'Bearer ' + key },
          body: JSON.stringify({
            model, messages: [{ role: 'user', content: prompt }],
            temperature: 0.7, max_tokens: 1500,
            response_format: { type: 'json_object' }
          })
        };
      },
      parseText(j) { return j?.choices?.[0]?.message?.content || ''; },
      discoverUrl() { return 'https://api.groq.com/openai/v1/models'; },
      parseDiscover(j) { return (j.data || []).map(m => m.id).filter(Boolean); }
    },
    openrouter: {
      label: 'OpenRouter',
      hint: 'openrouter.ai  →  sk-or-v1-…  (free models end in :free)',
      detect: k => /^sk-or-/.test(k),
      defaults: 'meta-llama/llama-3.1-8b-instruct:free, meta-llama/llama-3.3-70b-instruct:free, google/gemma-2-9b-it:free, mistralai/mistral-7b-instruct:free',
      buildRequest(model, prompt, key) {
        return {
          url: 'https://openrouter.ai/api/v1/chat/completions',
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'authorization': 'Bearer ' + key,
            'HTTP-Referer': location.href,
            'X-Title': 'PufferPartyCheat'
          },
          body: JSON.stringify({
            model, messages: [{ role: 'user', content: prompt }],
            temperature: 0.7, max_tokens: 1500
          })
        };
      },
      parseText(j) { return j?.choices?.[0]?.message?.content || ''; },
      discoverUrl() { return 'https://openrouter.ai/api/v1/models'; },
      parseDiscover(j) {
        const free = (j.data || []).filter(m => (m.id || '').endsWith(':free')).map(m => m.id);
        const paid = (j.data || []).filter(m => !(m.id || '').endsWith(':free')).map(m => m.id);
        return free.concat(paid);
      }
    },
    mistral: {
      label: 'Mistral',
      hint: 'console.mistral.ai  →  sk-…  (paid: small free trial)',
      detect: k => /^sk-[A-Za-z0-9]{20,}$/.test(k) && !/^sk-or-/.test(k),
      defaults: 'mistral-small-latest, open-mistral-7b, open-mixtral-8x7b',
      buildRequest(model, prompt, key) {
        return {
          url: 'https://api.mistral.ai/v1/chat/completions',
          method: 'POST',
          headers: { 'content-type': 'application/json', 'authorization': 'Bearer ' + key },
          body: JSON.stringify({
            model, messages: [{ role: 'user', content: prompt }],
            temperature: 0.7, max_tokens: 1500,
            response_format: { type: 'json_object' }
          })
        };
      },
      parseText(j) { return j?.choices?.[0]?.message?.content || ''; },
      discoverUrl() { return 'https://api.mistral.ai/v1/models'; },
      parseDiscover(j) { return (j.data || []).map(m => m.id).filter(Boolean); }
    },
    together: {
      label: 'Together',
      hint: 'api.together.xyz  →  sk-…  (free credits)',
      detect: k => false,           // ambiguity with Mistral; user picks via UI hint
      defaults: 'meta-llama/Llama-3.3-70B-Instruct-Turbo, meta-llama/Llama-3.1-8B-Instruct-Turbo, Qwen/Qwen2.5-7B-Instruct-Turbo',
      buildRequest(model, prompt, key) {
        return {
          url: 'https://api.together.xyz/v1/chat/completions',
          method: 'POST',
          headers: { 'content-type': 'application/json', 'authorization': 'Bearer ' + key },
          body: JSON.stringify({
            model, messages: [{ role: 'user', content: prompt }],
            temperature: 0.7, max_tokens: 1500,
            response_format: { type: 'json_object' }
          })
        };
      },
      parseText(j) { return j?.choices?.[0]?.message?.content || ''; },
      discoverUrl() { return 'https://api.together.xyz/v1/models'; },
      parseDiscover(j) { return (Array.isArray(j) ? j : (j.data || [])).map(m => m.id || m.name).filter(Boolean); }
    }
  };

  function detectProvider(key) {
    const k = String(key || '').trim();
    for (const name of ['gemini', 'groq', 'openrouter', 'mistral']) {
      if (PROVIDERS[name].detect(k)) return name;
    }
    return null;
  }

  const DEFAULTS = Object.freeze({
    autofill: false,
    autoSend: false,
    sendDelay: 900,
    open: true,
    showUsed: false,
    hidePlankton: false,
    fuzzy: true,
    tab: 'answers',
    aiFallback: true,
    providers: [],                 // [{name, key, models}]
    crossCheck: 2,
    autoAskWhenLow: true,
    lowThreshold: 6,
    adBlock: true,
    pos: null,
    locked: false,
    newKey: '',                    // transient: when adding a provider
    simpleMode: true,              // collapse advanced controls behind a gear
    humanType: false,              // type one char at a time to look human
    humanMinMs: 45,
    humanMaxMs: 130,
    humanTypoChance: 0.06,
    aiTurbo: true                  // re-fire AI if a request returned nothing
  });

  const TIER_SCORE = {
    'one in a krillion': 100, krillion: 100,
    'deep cut': 85, deepcut: 85,
    rare: 60, schooler: 30, plankton: 10
  };
  const SCORE_COLOR = {
    100: '#ffd166', 85: '#b48cff',
    60: '#4cc2ff', 30: '#7bd88f', 10: '#8a949c'
  };

  const STOP = new Set([
    'name', 'a', 'an', 'the', 'something', 'that', 'is', 'are', 'of', 'or',
    'in', 'to', 'for', 'with', 'you', 'your', 'have', 'has', 'been', 'over',
    'under', 'at', 'on', 'by', 'from', 'and', 'one', 'kind', 'i', 'me', 'my',
    'we', 'us', 'our', 'they', 'their', 'its', 'be', 'do', 'does', 'did', 'it'
  ]);

  /* ============================================================ *
   * Tiny utilities
   * ============================================================ */

  const safeRead = (k, fb) => {
    try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : fb; }
    catch { return fb; }
  };
  const safeWrite = (k, v) => {
    try { localStorage.setItem(k, JSON.stringify(v)); return true; }
    catch { warn('storage write failed for ' + k); return false; }
  };
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
  const debounce = (fn, ms) => {
    let t = 0, a;
    return function (...args) {
      a = args; clearTimeout(t);
      t = setTimeout(() => fn.apply(this, a), ms);
    };
  };
  const norm = (s) => String(s || '')
    .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N} ]+/gu, ' ')
    .replace(/\s+/g, ' ').trim();
  const tokens = (s) => new Set(norm(s).split(' ').filter(t => t.length > 2));
  const keyTokens = (s) => [...tokens(s)].filter(t => !STOP.has(t));
  const jaccard = (a, b) => {
    const A = tokens(a), B = tokens(b);
    if (!A.size || !B.size) return 0;
    let i = 0; for (const t of A) if (B.has(t)) i++;
    return i / (A.size + B.size - i);
  };
  const relevance = (asked, cand) => {
    if (asked === cand) return 1;
    const A = keyTokens(asked), B = keyTokens(cand);
    if (!A.length || !B.length) return 0;
    const Bs = new Set(B); let hit = 0;
    for (const t of A) if (Bs.has(t)) hit++;
    const contain = hit / A.length;
    const jac = jaccard(asked, cand);
    const sub = (asked.includes(cand) || cand.includes(asked)) ? 0.2 : 0;
    return Math.min(1, Math.max(contain * 0.92, jac) + sub);
  };
  const age = (ts) => {
    if (!ts) return '—';
    const s = Math.floor((Date.now() - ts) / 1000);
    if (s < 60) return s + 's ago';
    if (s < 3600) return Math.floor(s / 60) + 'm ago';
    if (s < 86400) return Math.floor(s / 3600) + 'h ago';
    return Math.floor(s / 86400) + 'd ago';
  };
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  async function jget(url, ms = 12_000) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ms);
    try {
      const res = await fetch(url, { signal: ctrl.signal, credentials: 'same-origin' });
      if (!res.ok) throw new Error(res.status + '');
      return await res.json();
    } finally { clearTimeout(timer); }
  }

  /* ============================================================ *
   * Constraint detection
   *
   *   "Animals that start with W"      →  starts with 'w'
   *   "W words" / "W animals"         →  starts with 'w'
   *   "Things ending in -ing"         →  ends with 'ing'
   *   "With more than 7 letters"      →  length > 7
   *   "Two-word countries"            →  exactly 2 words
   * ============================================================ */

  function detectConstraint(question) {
    if (!question) return null;
    const q = question.trim();

    // (1) "with the letter X" — single letter, never a stop word
    let m = q.match(/(?:start|begin|contain)(?:s|ing)?\s+(?:with|in)\s+(?:the\s+)?letter\s+["']?([a-z])/i);
    if (m) return { type: 'starts', value: m[1].toLowerCase() };
    m = q.match(/end(?:s|ing|ed)?\s+(?:with|in)\s+(?:the\s+)?letter\s+["']?([a-z])/i);
    if (m) return { type: 'ends', value: m[1].toLowerCase() };

    // (2) "starts/begin with X" — X may be multi-letter or quoted
    m = q.match(/(?:that\s+)?(?:start|begin)(?:s|ing)?\s+(?:with|in)\s+["']?(-?\w+)/i);
    if (m) return { type: 'starts', value: m[1].toLowerCase().replace(/^-/, '') };

    // (3) "ends/ending in X"
    m = q.match(/(?:that\s+)?end(?:s|ing|ed)?\s+(?:with|in)\s+["']?(-?\w+)/i);
    if (m) return { type: 'ends', value: m[1].toLowerCase().replace(/^-/, '') };

    // (4) "contains the letter X"
    m = q.match(/(?:that\s+)?contain(?:s|ing)?\s+(?:the\s+letter\s+)?["']?([a-z])/i);
    if (m) return { type: 'contains', value: m[1].toLowerCase() };

    // (5) "W animals" / "W words"
    m = q.match(/^["']?([a-z])["']?\s+(?:things?|words?|names?|animals?|foods?|colors?|countries|cars?|movies?|songs?|books?|actors?|cities?|brands?|games?)/i);
    if (m) return { type: 'starts', value: m[1].toLowerCase() };

    return null;
  }

  function matchesConstraint(answer, c) {
    if (!c) return true;
    const a = norm(answer);
    switch (c.type) {
      case 'starts':   return a.startsWith(c.value);
      case 'ends':     return a.endsWith(c.value);
      case 'contains': return a.includes(c.value);
      default: return true;
    }
  }

  /* ============================================================ *
   * Logging & state
   * ============================================================ */

  const logLines = [];
  function log(msg) {
    const line = new Date().toISOString().slice(11, 19) + '  ' + msg;
    logLines.push(line);
    if (logLines.length > 200) logLines.shift();
    if (prefs && prefs.tab === 'log' && host && !typing(false)) render();
  }
  const warn = (...m) => console.warn('[puffer-cheat]', ...m);

  const state = {
    question: null,
    questionStrength: 0,
    matchKind: 'none',
    matchedLabel: null,
    candidates: [],
    knownAnswers: new Set(),
    globalAnswers: new Set(),
    room: null,
    live: false,
    answers: null,
    used: new Set(),
    loading: false,
    progress: { phase: 'idle', done: 0, total: 0 },
    lastFrameAt: 0,
    lastFrame: '',
    errors: 0,
    fillMisses: 0,
    fillHits: 0,
    aiBusy: false,
    aiCalls: 0,
    aiError: null,
    aiPing: null,
    aiTried: new Map(),
    _fastTried: new Map(),
    _aiFailStreak: new Map(),
    models: [],
    filledRound: null,
    submittedRound: null,
    bootAt: Date.now(),
    mounted: false,
    retry: 0,
    cacheBuiltAt: 0,
    cacheAge: '—',
    loadingChunks: 0,
    constraint: null              // detected constraint of current question
  };

  const hooks = { ws: false, es: false };
  let prefs = Object.assign({}, DEFAULTS, safeRead(LS_PREFS, {}));

  // Migrate from older versions: single-key → multi-provider list.
  if (!Array.isArray(prefs.providers)) prefs.providers = [];
  const legacyKey = String(prefs.geminiKey || '').trim();
  if (legacyKey && !prefs.providers.some(p => p.key === legacyKey)) {
    const provider = detectProvider(legacyKey) || 'gemini';
    let models = (typeof prefs.geminiModels === 'string' && prefs.geminiModels.trim())
      ? prefs.geminiModels
      : PROVIDERS[provider].defaults;
    prefs.providers.unshift({ name: provider, key: legacyKey, models });
  }
  // Force-unlock: previous default locked the panel.
  if (prefs.locked === true) prefs.locked = false;

  const savePrefs = debounce(() => safeWrite(LS_PREFS, prefs), 220);
  const debouncedSave = savePrefs;

  /* ============================================================ *
   * Ad blocker (in-page; toggled by prefs.adBlock)
   * ============================================================ */

  const AD_SELECTORS = [
    '[id*="google_ads"]',
    '[id*="adsbox"]',
    '[id*="-ad-"]',
    '[id*="ad-banner"]',
    '[id*="popup"]',
    '[id*="sponsored"]',
    '[class*="banner-ad"]',
    '[class*="ad-banner"]',
    '[class*="sponsored"]',
    '[data-testid*="sponsored"]',
    '[aria-label="advertisement"]',
    '[aria-label*="Sponsored"]',
    'iframe[src*="doubleclick"]',
    'iframe[src*="googlesyndication"]',
    'iframe[src*="adservice"]',
    'ins.adsbygoogle',
    '.ad-banner', '.ad-container', '.ad-wrapper', '.ad-slot', '.ads'
  ];

  // Floating ad detection: covers generic overlays that don't carry an "ad" class
  // but live on top of the page with a high z-index.
  function looksLikeFloatingAd(el) {
    if (!el || el === host || el.contains(host)) return false;
    if (el.tagName === 'SCRIPT' || el.tagName === 'STYLE' || el.tagName === 'LINK') return false;
    if (el.id === 'pp-cheat' || el.closest('#pp-cheat')) return false;
    const cs = getComputedStyle(el);
    if (cs.position !== 'fixed' && cs.position !== 'absolute') return false;
    if ((parseInt(cs.zIndex, 10) || 0) < 999) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 80 || r.height < 60) return false;
    // If text is inside the krillion game UI, leave it alone (heuristic: a known game container)
    if (el.closest('[id*="krillion"], [class*="krillion"], [class*="game"], [class*="round"], [id*="round"]')) {
      const cls = (el.className + ' ' + el.id).toLowerCase();
      if (!/ad|sponsor|promo|banner|popup|overlay/.test(cls)) return false;
    }
    return true;
  }

  function cleanAdsNow() {
    if (!prefs.adBlock) return;
    for (const sel of AD_SELECTORS) {
      try { document.querySelectorAll(sel).forEach(el => { if (el !== host && !host.contains(el)) el.remove(); }); }
      catch { /* sel may be invalid on some pages */ }
    }
    try {
      document.querySelectorAll('body *').forEach(el => {
        const cs = getComputedStyle(el);
        if ((cs.position === 'fixed' || cs.position === 'absolute') &&
            (parseInt(cs.zIndex, 10) || 0) >= 999 &&
            looksLikeFloatingAd(el)) {
          el.remove();
        }
      });
    } catch { /* */ }
  }

  const debouncedCleanAds = debounce(cleanAdsNow, 250);
  let adObserver = null;
  function attachAdObserver() {
    if (adObserver) return;
    try {
      adObserver = new MutationObserver(() => debouncedCleanAds());
      const root = document.body || document.documentElement;
      if (root) adObserver.observe(root, { childList: true, subtree: true });
    } catch { /* */ }
  }
  function detachAdObserver() {
    if (!adObserver) return;
    try { adObserver.disconnect(); } catch { /* */ }
    adObserver = null;
  }
  function syncAdBlock() {
    if (prefs.adBlock) { attachAdObserver(); cleanAdsNow(); }
    else { detachAdObserver(); }
  }

  /* ============================================================ *
   * The answer index
   * ============================================================ */

  let index = new Map();

  function bucket(question) {
    const k = norm(question);
    let e = index.get(k);
    if (!e) { e = { q: question, answers: [] }; index.set(k, e); }
    return e;
  }

  function ingestTiers(question, tiers) {
    if (!question || !Array.isArray(tiers)) return;
    const entry = bucket(question);
    for (const t of tiers) {
      const s = TIER_SCORE[norm(t.name || t.tier)] ?? 0;
      if (!s) continue;
      for (const a of (t.picks || [])) {
        if (typeof a === 'string' && a.trim()) entry.answers.push({ a: a.trim(), s });
      }
    }
  }

  function ingestFlat(question, rows, source) {
    if (!question || !Array.isArray(rows)) return;
    const entry = bucket(question);
    const src = source || 'db';
    for (const r of rows) {
      if (!r || typeof r.answer !== 'string') continue;
      const s = r.score ?? TIER_SCORE[norm(r.tier)] ?? 0;
      if (s) entry.answers.push({ a: r.answer.trim(), s, source: src });
    }
  }

  function compact() {
    for (const entry of index.values()) {
      const seen = new Set();
      entry.answers = entry.answers
        .sort((x, y) => (y.source === 'ai' ? 1 : 0) - (x.source === 'ai' ? 1 : 0) || y.s - x.s)
        .filter(x => {
          const k = norm(x.a);
          if (seen.has(k)) return false;
          seen.add(k);
          return true;
        })
        .slice(0, MAX_ANSWERS);
    }
  }

  function serialise() {
    return JSON.stringify({
      version: VERSION,
      builtAt: Date.now(),
      data: [...index.values()].map(e => [
        e.q,
        e.answers.map(x => [x.a, x.s, x.source || 'db']),
        e.chunks && e.chunks.length ? e.chunks : undefined
      ])
    });
  }

  function saveIndex() {
    compact();
    let json = serialise();
    if (json.length > BUDGET) {
      const order = [...index.entries()].sort((a, b) => {
        const aS = a[1].answers.length + (a[1].chunks?.length || 0) * 20;
        const bS = b[1].answers.length + (b[1].chunks?.length || 0) * 20;
        return aS - bS;
      });
      let dropped = 0;
      while (json.length > BUDGET && order.length) {
        index.delete(order.shift()[0]);
        dropped++;
        json = serialise();
      }
      log('storage pressure · dropped ' + dropped + ' thin categories');
    }
    if (safeWrite(LS_INDEX, JSON.parse(json))) {
      state.cacheBuiltAt = Date.now();
      state.cacheAge = age(state.cacheBuiltAt);
    } else { log('storage write failed'); }
  }

  function loadIndex() {
    const raw = safeRead(LS_INDEX, null);
    if (!raw || raw.version !== VERSION || !Array.isArray(raw.data)) return false;
    index = new Map();
    for (const row of raw.data) {
      const [q, answers, chunks] = row;
      if (!q || !Array.isArray(answers)) continue;
      index.set(norm(q), {
        q,
        answers: answers
          .filter(a => Array.isArray(a) && typeof a[0] === 'string')
          .map(([a, s, source]) => ({ a, s, source: source || 'db' })),
        chunks: Array.isArray(chunks) && chunks.length ? chunks : undefined
      });
    }
    if (index.size) {
      state.cacheBuiltAt = raw.builtAt || 0;
      state.cacheAge = age(state.cacheBuiltAt);
    }
    return index.size > 0;
  }

  function indexStats() {
    let answers = 0, chunks = 0;
    for (const e of index.values()) {
      answers += e.answers.length;
      if (e.chunks?.length) chunks += e.chunks.length;
    }
    return { categories: index.size, answers, chunks };
  }

  async function buildIndex(force) {
    if (state.loading) return;
    const cached = safeRead(LS_INDEX, null);
    if (!force && cached && Date.now() - (cached.builtAt || 0) < TTL && loadIndex()) {
      log('cache hit · ' + index.size + ' categories');
      render();
      return;
    }

    state.loading = true;
    state.progress = { phase: 'dataset', done: 0, total: ARCHIVE_BACK + 3 };
    index = new Map();
    log('index build started' + (force ? ' (forced)' : ''));
    render();

    try {
      // Try multiple public dataset mirrors in parallel.
      let dsAny = null;
      const dsResults = await Promise.allSettled(DATASET_URLS.map(u =>
        jget(u, 15_000).then(data => ({ url: u, data }))));
      for (const r of dsResults) {
        if (r.status === 'fulfilled' && Array.isArray(r.value.data)) {
          dsAny = r.value.data;
          log('dataset: ' + r.value.url.split('/').pop() + ' ingested');
          break;
        }
      }
      if (dsAny) {
        for (const day of dsAny) for (const p of (day.prompts || [])) ingestTiers(p.q, p.tiers);
        log('dataset merged · ' + index.size + ' categories');
      } else {
        log('all dataset mirrors failed; local cache only');
      }
      state.progress.done = 1;
      render();

      let today = null;
      // Try a few endpoints for "today" since the API isn't documented.
      for (const path of ['/api/today', '/api/day', '/api/current-day']) {
        try { today = await jget(path); if (today) break; }
        catch { /* try next */ }
      }
      if (!today) log('/api/today unavailable');

      if (today && Array.isArray(today.prompts)) {
        for (const p of today.prompts) bucket(p.text);
        try {
          const rev = await jget('/api/reveal?date=' + encodeURIComponent(today.date));
          for (const p of (rev.prompts || [])) {
            const q = p.text || p.question
              || (today.prompts.find(x => x.id === p.id) || {}).text;
            ingestFlat(q, p.answers || p.sample);
          }
          log('today reveal ingested');
        } catch { log('today reveal 404 (normal)'); }
      }
      state.progress.done = 2;
      render();

      // Walk back through Krillion public archive manifests up to ARCHIVE_BACK.
      // Even without /api/today we can list today's manifest directly.
      const baseDate = today && today.date
        ? new Date(today.date + 'T12:00:00Z').getTime()
        : Date.now();
      let misses = 0;
      state.progress.phase = 'archive';
      for (let back = 1; back <= ARCHIVE_BACK && misses < ARCHIVE_HARD_CAP; back++) {
        const date = new Date(baseDate - back * 864e5).toISOString().slice(0, 10);
        state.progress.done = back + 2;
        if (state.progress.total < back + 3) state.progress.total = back + 3;
        render();
        let man = null;
        try { man = await jget(ARCHIVE_BASE + date + '/manifest.json', 8_000); }
        catch { misses++; state.errors++; log('archive miss ' + date); await sleep(80); continue; }
        misses = 0;
        for (const p of (man.prompts || [])) {
          const q = p.text || p.q;
          if (!q) continue;
          ingestFlat(q, p.sample);
          const entry = bucket(q);
          if (Array.isArray(p.chunks) && p.chunks.length) {
            const seen = new Set((entry.chunks || []).map(c => c.file + '|' + c.base));
            for (const c of p.chunks) {
              if (!c || !c.file) continue;
              const k = c.file + '|' + date;
              if (seen.has(k)) continue;
              seen.add(k);
              (entry.chunks = entry.chunks || []).push({ file: c.file, base: date });
            }
          }
        }
        await sleep(60);
      }
      state.progress.done = state.progress.total;
      state.progress.phase = 'done';
      saveIndex();
      log('index ready · ' + index.size + ' categories');
      if (state.question) loadQuestion(false);
    } catch (err) {
      state.progress.phase = 'failed';
      state.errors++;
      log('build failed: ' + err.message);
    } finally {
      state.loading = false;
      render();
    }
  }

  async function ensureChunks(entry) {
    if (!entry || !entry.chunks || !entry.chunks.length) return;
    if (state.loadingChunks >= 2) return;
    state.loadingChunks++;
    try {
      const refs = entry.chunks.splice(0, 2);
      await Promise.all(refs.map(async ref => {
        try {
          log('expanding chunk ' + ref.file);
          const j = await jget(ARCHIVE_BASE + ref.base + '/' + ref.file, 20_000);
          const rows = Array.isArray(j) ? j : (j.answers || j.items || []);
          ingestFlat(entry.q, rows);
          log('chunk added ' + rows.length + ' answers');
        } catch (err) { log('chunk failed: ' + err.message); state.errors++; }
      }));
      saveIndex();
      if (state.question) loadQuestion(false);
      render();
    } finally { state.loadingChunks--; }
  }

  /* ============================================================ *
   * Gemini fallback with batch + cross-validation
   * ============================================================ */

  function buildAIPrompt(question, doNotSay, examples) {
    const c = state.constraint;
    const constraintLine = c
      ? `STRICT: every answer must ${c.type} "${c.value}".`
      : `STRICT: every answer must be a real, verifiable example.`;
    const doNotLine = (doNotSay && doNotSay.length)
      ? `\nForbidden (already used or invalid):\n${doNotSay.slice(0, 30).map(a => '- ' + a).join('\n')}`
      : '';
    const examplesLine = (examples && examples.length)
      ? `\nAlready known valid (don't repeat):\n- ${examples.slice(0, 8).join('\n- ')}`
      : '';
    return `Krillion rare-answer game. Category: "${question}"\n${constraintLine}${doNotLine}${examplesLine}\nReturn ${AI_MAX} short answers (1–3 words, easy to spell, no slang). Rarest first. JSON only:\n{"answers":[{"answer":"...","tier":"krillion|deepcut|rare|schooler"}]}`;
  }

  function aiURL(model) {
    return PROVIDERS.gemini.buildRequest(model, '', getKey()).url;
  }

  function parseModelList() { return listAllPairs().map(p => p.model).slice(0, 50); }

  // Cap an AI-reported tier to "deepcut" so the answer list isn't padded with
  // "krillion" everything. Human-curated index entries keep their original tier.
  function capAiTier(t) {
    const x = String(t || '').toLowerCase();
    if (x === 'krillion' || x === 'one in a krillion') return 'deepcut';
    return x || 'rare';
  }

  // Pick the cheapest / lowest-quota {model, name} from a list of pairs.
  function pickFastPair(pairs) {
    if (!pairs.length) return null;
    const ranked = [
      /flash-latest|gemini-3\.1-flash-lite|gemini-3\.5-flash-lite|gemini-2\.5-flash-lite/,
      /gemini-2\.0-flash-lite|gemini-1\.5-flash.*8b|gemma-4-26b-a4b-it|gemma-2/,
      /gemma-4-31b-it|gemini-2\.5-flash|nano|llama-3\.1-8b-instant|8b-instruct|mistral-7b/,
      /llama-3|mixtral|gemini-flash|^gemma/,
      /gemini|instruct|chat/
    ];
    for (const re of ranked) {
      const hit = pairs.find(p => re.test(p.model));
      if (hit) return hit;
    }
    return pairs[0];
  }

  // Flatten prefs.providers into [{name, model, key}] pairs.
  function listAllPairs() {
    const out = [];
    for (const p of (prefs.providers || [])) {
      if (!PROVIDERS[p.name] || !p.key) continue;
      const models = String(p.models || '').split(/[,\n]+/).map(s => s.trim()).filter(Boolean);
      for (const m of models.slice(0, 30)) out.push({ name: p.name, model: m, key: p.key });
    }
    return out;
  }

  function getKey() {
    return ((prefs.providers || [])[0] || {}).key || '';
  }

  function parseModelList() { return listAllPairs().map(p => p.model).slice(0, 50); }

  // Provider-aware single call.
  async function aiCall(pair, question, doNotSay, examples, opts) {
    const prov = PROVIDERS[pair.name];
    if (!prov) throw new Error('unknown provider ' + pair.name);
    const isFast = opts && opts.fast;
    const prompt = isFast ? buildFastPrompt(question, doNotSay)
                           : buildAIPrompt(question, doNotSay, examples);
    const req = prov.buildRequest(pair.model, prompt, pair.key);
    const ctrl = new AbortController();
    const guard = setTimeout(() => ctrl.abort(), (opts && opts.timeout) || AI_TIMEOUT);
    try {
      const res = await fetch(req.url, { method: req.method, signal: ctrl.signal, headers: req.headers, body: req.body });
      if (!res.ok) {
        const body = (await res.text().catch(() => '')) || '';
        const err = new Error(pair.name + '/' + pair.model + ' ' + res.status +
                              (body ? ' · ' + body.slice(0, 120) : ''));
        err.status = res.status;
        throw err;
      }
      const data = await res.json();
      const text = prov.parseText(data);
      const rows = parseAnswerText(text);
      if (!rows.length) throw new Error(pair.name + '/' + pair.model + ' empty');
      const cap = isFast ? 5 : AI_MAX;
      return rows.slice(0, cap).map(r => ({
        answer: String(r.answer).trim(),
        tier: isFast ? 'rare' : (r.tier || 'rare')
      }));
    } finally { clearTimeout(guard); }
  }

  function buildFastPrompt(question, doNotSay) {
    const c = state.constraint;
    const constraintLine = c ? `every answer must ${c.type} "${c.value}".` : '';
    const doNotList = (doNotSay || []).slice(0, 25).map(a => '- ' + a).join('\n');
    return `Krillion. Category: "${question}"\n${constraintLine}\nAlready used:\n${doNotList}\nReturn only 5 short plain answers (1-2 words). JSON only:\n{"answers":[{"answer":"..."}]}`;
  }

  // 3-5 extremely quick answers from a lite/flash model.
  // Returns rows immediately so the panel can show them while the big
  // background batch keeps grinding.
  async function aiFastLane(question) {
    const pairs = listAllPairs();
    if (!pairs.length) return null;
    const k = norm(question);
    const last = state._fastTried.get(k);
    if (last && Date.now() - last < 30 * 60_000) return null;
    state._fastTried.set(k, Date.now());

    const pair = pickFastPair(pairs);
    if (!pair) return null;
    try {
      const rows = await aiCall(pair, question, [...state.used], [], { fast: true, timeout: 6_000 });
      const good = rows.filter(r => {
        if (!matchesConstraint(r.answer, state.constraint)) return false;
        if (state.used.has(norm(r.answer))) return false;
        return true;
      });
      log('fast lane · ' + pair.name + '/' + pair.model + ' · ' + good.length + ' answers');
      return good;
    } catch (e) {
      log('fast lane failed · ' + (e.message || 'unknown'));
      return null;
    }
  }

  // Parse the (sometimes lenient) JSON response from Gemini.
  function parseAnswerText(text) {
    if (!text) return [];
    const rows = [];
    let json = null;
    try { json = JSON.parse(text); } catch { /* try to fix */ }
    if (!json) {
      const m = text.match(/\{[\s\S]*\}/);
      if (m) { try { json = JSON.parse(m[0]); } catch { /* */ } }
    }
    if (!json) {
      // Last-ditch: pull quoted strings.
      const quoted = [...text.matchAll(/"([^"]{2,80})"/g)].map(x => x[1]);
      for (const s of quoted) rows.push({ answer: s, tier: 'rare' });
      return rows.slice(0, AI_MAX);
    }
    const arr = Array.isArray(json.answers) ? json.answers
              : Array.isArray(json)        ? json
              : [];
    for (const r of arr) {
      if (r && typeof r === 'string') { rows.push({ answer: r, tier: 'rare' }); continue; }
      if (r && typeof r.answer === 'string') rows.push({ answer: r.answer, tier: r.tier || 'rare' });
      if (rows.length >= AI_MAX) break;
    }
    return rows;
  }

  async function aiCallOnce(model, question, doNotSay, examples) {
    return aiCall({ name: 'gemini', model, key: getKey() }, question, doNotSay, examples, {});
  }

  // Best tier across a list of votes (krillion > deepcut > rare > schooler)
  const TIER_RANK = { krillion: 4, deepcut: 3, rare: 2, schooler: 1 };
  function bestTier(arr) {
    let best = null, bestN = -1;
    for (const t of arr) {
      const n = TIER_RANK[(t || '').toLowerCase()] || 0;
      if (n > bestN) { best = t; bestN = n; }
    }
    return best || 'rare';
  }

  function buildDoNotSay(question) {
    const out = [...state.used].slice(0, 80).map(n => n.trim()).filter(Boolean);
    return out;
  }

  function buildExamples(question, max) {
    if (!state.answers) return [];
    return state.answers.answers.slice().sort((a, b) => b.s - a.s).slice(0, max).map(x => x.a);
  }

  function isDoNotSay(answer) {
    const k = norm(answer);
    if (state.used.has(k)) return true;
    const c = state.constraint;
    if (c && !matchesConstraint(answer, c)) return true;
    return false;
  }

  // Run a batch of {name, model, key} pairs in parallel; cross-check answers.
  async function aiBatch(question, pairs, doNotSay, examples) {
    log('ai batch [' + pairs.length + '] · ' + question);
    const results = await Promise.allSettled(pairs.map(p =>
      aiCall(p, question, doNotSay, examples, {})));
    const ok = [], failed = [];
    for (let i = 0; i < pairs.length; i++) {
      const r = results[i];
      if (r.status === 'fulfilled') ok.push({ pair: pairs[i], rows: r.value });
      else failed.push({ pair: pairs[i], msg: r.reason?.message || 'failed' });
    }
    for (const f of failed) state.errors++;
    if (!ok.length) {
      state.aiError = failed.map(f => f.pair.name + '/' + f.pair.model + ': ' + f.msg).join(' · ');
      log('ai batch failed · ' + state.aiError.slice(0, 200));
      return null;
    }

    const votes = new Map();
    for (const { pair, rows } of ok) {
      const seenInThisModel = new Set();
      for (const row of rows) {
        if (isDoNotSay(row.answer)) continue;
        const k = norm(row.answer);
        if (seenInThisModel.has(k)) continue;
        seenInThisModel.add(k);
        let v = votes.get(k);
        if (!v) v = { answer: row.answer, votes: 0, votesBy: [] };
        else votes.set(k, v);
        v.votes++;
        v.votesBy.push({ pair, tier: row.tier });
      }
    }

    const minVotes = clamp(Number(prefs.crossCheck) || 1, 1, ok.length);
    const chosen = [...votes.values()]
      .filter(v => v.votes >= minVotes)
      .sort((a, b) => b.votes - a.votes || a.answer.localeCompare(b.answer))
      .slice(0, AI_MAX)
      .map(v => ({
        answer: v.answer,
        tier: capAiTier(bestTier(v.votesBy.map(x => x.tier))),
        votes: v.votes
      }));

    log('ai batch ok · ' + ok.length + '/' + pairs.length + ' ok · ' +
        chosen.length + ' answers ≥' + minVotes + ' votes · ' +
        (failed.length ? failed.length + ' failed' : 'all good'));

    if (!chosen.length) return null;
    ingestFlat(question, chosen, 'ai');
    saveIndex();
    return chosen.length;
  }

  // Per-provider round-robin: round 1 fires all providers' cheapest pair in
  // parallel. If no consensus, round 2 picks the next-cheapest pair per
  // provider, etc. Cross-check works across providers — providers naturally
  // disagree on rare answers, so two agreeing across providers is strong
  // evidence. Bounded by AI_TOTAL_BUDGET (16 s by default).
  async function aiAnswers(question) {
    const all = listAllPairs();
    if (!all.length || state.aiBusy) return null;

    // Group by provider; each provider's pairs sorted cheapest-first.
    const byProvider = {};
    for (const p of all) (byProvider[p.name] = byProvider[p.name] || []).push(p);
    for (const name of Object.keys(byProvider)) {
      byProvider[name].sort((a, b) => scorePair(a) - scorePair(b));
    }

    state.aiBusy = true;
    state.aiCalls++;
    state.aiError = null;
    const providers = Object.keys(byProvider).length;
    log('ai request · ' + question + ' · ' + providers + ' providers · ' + all.length + ' pairs');
    render();

    const deadline = Date.now() + AI_TOTAL_BUDGET;
    const doNotSay = buildDoNotSay(question);
    const examples = buildExamples(question, 20);

    try {
      const maxRounds = Math.max(1, ...Object.values(byProvider).map(arr => arr.length));
      const votes = new Map();
      let totalCalls = 0, totalOK = 0;

      for (let r = 0; r < maxRounds; r++) {
        if (Date.now() > deadline) {
          log('ai budget exhausted after round ' + r);
          break;
        }
        const thisRound = [];
        for (const name of Object.keys(byProvider)) {
          const arr = byProvider[name];
          if (arr[r]) thisRound.push(arr[r]);
        }
        if (!thisRound.length) break;

        log('ai round ' + (r + 1) + ' · ' + thisRound.length + ' pairs in parallel');
        const results = await Promise.allSettled(thisRound.map(p =>
          aiCall(p, question, doNotSay, examples, { timeout: 9_000 })));

        let anyOk = false;
        for (let i = 0; i < thisRound.length; i++) {
          const res = results[i];
          if (res.status !== 'fulfilled') {
            state.errors++;
            state.aiError = res.reason?.message || 'failed';
            continue;
          }
          totalOK++;
          anyOk = true;
          for (const row of res.value) {
            if (isDoNotSay(row.answer)) continue;
            const k = norm(row.answer);
            let v = votes.get(k);
            if (!v) { v = { answer: row.answer, votes: 0, votesBy: [] }; votes.set(k, v); }
            v.votes++;
            v.votesBy.push({ pair: thisRound[i], tier: row.tier });
          }
        }
        totalCalls += thisRound.length;

        // Required votes: capped at the number of *successful* calls so far.
        const minVotes = clamp(Number(prefs.crossCheck) || 1, 1, totalOK);
        const winners = [...votes.values()].filter(v => v.votes >= minVotes);
        if (winners.length) {
          const chosen = winners
            .sort((a, b) => b.votes - a.votes || a.answer.localeCompare(b.answer))
            .slice(0, AI_MAX)
            .map(v => ({ answer: v.answer, tier: capAiTier(bestTier(v.votesBy.map(x => x.tier))) }));
          ingestFlat(question, chosen, 'ai');
          saveIndex();
          log('ai done · round ' + (r + 1) + ' · ' + chosen.length +
              ' answers · ' + totalOK + '/' + totalCalls + ' calls');
          return chosen.length;
        }
      }
      log('ai failed · no consensus · ' + totalOK + '/' + totalCalls + ' ok · ' +
          ([...votes.values()].length) + ' unique answers pending');
      return null;
    } finally {
      state.aiBusy = false;
      render();
    }
  }

  // Lower-score = cheaper/quicker. Used for ordering per-provider.
  function scorePair(p) {
    const m = p.model.toLowerCase();
    if (/flash-latest|flash-lite|^.*-lite|nano|8b-instant/i.test(m)) return 0;
    if (/8b|7b|gemma-2|gemma-4-26b/i.test(m)) return 1;
    if (/70b|33b|mixtral|gemma-4-31b/i.test(m)) return 2;
    if (/instruct|chat/i.test(m)) return 3;
    if (/preview|experimental|exp/i.test(m)) return 4;
    if (/pro|3\.8|3\.6|hydrogen|3-flash/i.test(m)) return 5;
    return 6;
  }

  async function listModels() {
    // Discover models for every configured provider so the datalist + "use top"
    // button work for whichever accounts the user has set up.
    state.models = [];
    const outByProv = {};
    for (const p of (prefs.providers || [])) {
      const prov = PROVIDERS[p.name];
      if (!prov || !p.key) continue;
      try {
        const headers = {};
        if (p.name !== 'gemini') headers.authorization = 'Bearer ' + p.key;
        const res = await fetch(prov.discoverUrl(p.key), { headers });
        if (!res.ok) throw new Error(res.status + '');
        const j = await res.json();
        outByProv[p.name] = prov.parseDiscover(j).slice(0, 60);
        log('models · ' + p.name + ' · ' + outByProv[p.name].length);
      } catch (err) {
        log('models failed · ' + p.name + ' · ' + err.message);
      }
    }
    state.modelsByProv = outByProv;
    state.models = Object.values(outByProv).flat().slice(0, 200);
    host._controlsStable = false;
    render();
  }

  // Drop deprecated, vision-only, or too-old names. Prefer flash/pro/lite.
  function pickBestModel(names) {
    const banned = /embedding|imagen|aqa|audio|speech|tts|robotics|gemini-1\.0|^gemini-experimental|\-exp[0-9]|deprecated|vision/i;
    const wanted = /flash|pro|lite/i;
    const ver = m => {
      const r = m.match(/(\d+(?:\.\d+)?)/);
      return r ? parseFloat(r[1]) : 0;
    };
    const cleaned = names.filter(n => !banned.test(n));
    cleaned.sort((a, b) => {
      const aw = wanted.test(a) ? 1 : 0;
      const bw = wanted.test(b) ? 1 : 0;
      if (aw !== bw) return bw - aw;
      const av = ver(a), bv = ver(b);
      if (av !== bv) return bv - av;
      return b.localeCompare(a);
    });
    return cleaned[0] || names[0] || '';
  }

  async function pingAI() {
    const first = (prefs.providers || [])[0];
    if (!first || !first.key) { log('no key to test'); render(); return; }
    const models = String(first.models || '').split(/[,\n]+/).map(s => s.trim()).filter(Boolean);
    if (!models.length) { log('no models configured'); render(); return; }
    const pair = { name: first.name, model: models[0], key: first.key };
    log('ping · ' + pair.name + '/' + pair.model);
    render();
    const t0 = performance.now();
    try {
      const req = PROVIDERS[pair.name].buildRequest(pair.model, 'Reply with the single word OK.', pair.key);
      req.body = JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'Reply with the single word OK.' }] }],
        generationConfig: { maxOutputTokens: 8, temperature: 0 } });
      const res = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body });
      const ms = Math.round(performance.now() - t0);
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        state.aiPing = null;
        state.aiError = 'ping ' + res.status + (body ? ' · ' + body.slice(0, 90) : '');
        log('ping failed · ' + res.status);
      } else {
        await res.json();
        state.aiPing = ms + ' ms';
        state.aiError = null;
        log('ping ok · ' + ms + 'ms');
      }
    } catch (err) {
      state.aiPing = null;
      state.aiError = 'ping ' + err.message;
      log('ping failed · ' + err.message);
    }
    render();
  }

  /* ============================================================ *
   * Feed tracking
   * ============================================================ */

  const Q_STRONG = /^(category|prompt|question)$/i;
  const Q_WEAK = /^(q|text|label|title)$/i;
  // Keys/keys-prefixes whose value (or whose entries' .answer) represents
  // answers that have ALREADY been used by anyone — including opponents.
  const USED_KEY = /^(used|taken|passes|answers|submitted|claimed|pass|picks|history|submissions|round_answers|other_answers|all_answers|player_answers|guesses|results)$/i;
  const PASS_TYP = /^(pass|skip|skip_|skip_answer|skipped)$/i;

  function looksLikeQuestion(s) {
    const t = s.trim();
    if (t.length < 8 || t.length > 220) return false;
    if (t.endsWith('?')) return true;
    return /^(name|which|what|who|where|when|how|give|list|say|tell|words?)\b/i.test(t);
  }

  function isKnownAnswer(s) {
    const k = norm(s);
    return state.knownAnswers.has(k) || state.used.has(k) || state.globalAnswers.has(k);
  }

  function onFrame(raw) {
    state.lastFrameAt = Date.now();
    state.lastFrame = String(raw).slice(0, 1200);
    let data = raw;
    if (typeof raw === 'string') {
      if (!raw || (raw[0] !== '{' && raw[0] !== '[')) return;
      try { data = JSON.parse(raw); } catch { return; }
    }
    if (!data || typeof data !== 'object') return;

    let bestQ = null, bestStrength = 0;
    const foundUsed = [];

    (function walk(node, depth, keyHint) {
      if (!node || depth > 8) return;
      if (typeof node === 'string') {
        const hint = keyHint || '';
        if (Q_STRONG.test(hint) || Q_WEAK.test(hint)) {
          const strength = Q_STRONG.test(hint) ? 2 : 1;
          if (strength > bestStrength && looksLikeQuestion(node)) {
            bestQ = node; bestStrength = strength;
          }
        } else if (USED_KEY.test(hint) && node.length > 1 && node.length < 90) {
          foundUsed.push(node);
        }
        return;
      }
      if (Array.isArray(node)) {
        const hint = keyHint || '';
        const isUsedList = USED_KEY.test(hint);
        for (const item of node) {
          if (typeof item === 'string') {
            if (isUsedList && item.length > 1 && item.length < 90) foundUsed.push(item);
          } else if (item && typeof item === 'object') {
            const a = item.answer ?? item.value ?? item.text;
            if (typeof a === 'string' && a.length > 1 && a.length < 90) {
              if (isUsedList || item.taken || item.used || item.passed || item.skipped ||
                  item.player || item.user || item.userId || item.by) {
                foundUsed.push(a);
              } else {
                walk(item, depth + 1, hint);
              }
            } else {
              walk(item, depth + 1, hint);
            }
          }
        }
        return;
      }
      if (depth === 0) {
        const typ = data.t || data.type || data.event;
        if (typ && PASS_TYP.test(typ) && typeof data.answer === 'string') {
          foundUsed.push(data.answer);
        }
        if (!bestQ) {
          for (const k of ['q', 'text', 'label', 'title', 'prompt', 'category', 'question']) {
            const c = data[k];
            if (typeof c === 'string' && looksLikeQuestion(c)) {
              bestQ = c; bestStrength = 1; break;
            }
          }
        }
      }
      for (const k of Object.keys(node)) walk(node[k], depth + 1, k);
    })(data, 0, '');

    let usedChanged = false;
    for (const u of foundUsed) {
      if (!u || u.length >= 90) continue;
      const k = norm(u);
      if (!state.used.has(k)) { state.used.add(k); state.globalAnswers.add(k); usedChanged = true; }
    }

    if (bestQ) {
      const same = norm(bestQ) === norm(state.question);
      if (!same) {
        const currentBroken = !state.question || isKnownAnswer(state.question);
        const candidateIsAnswer = isKnownAnswer(bestQ);
        if (currentBroken || (!candidateIsAnswer && bestStrength >= state.questionStrength)) {
          setQuestion(bestQ, bestStrength);
        } else if (candidateIsAnswer) {
          log('ignored answer-as-category: ' + bestQ);
        }
      }
    }
    if (usedChanged || bestQ) render();
  }

  function setQuestion(q, strength) {
    state.question = q;
    state.questionStrength = strength;
    state.answers = null;
    state.candidates = [];
    state.knownAnswers = new Set();
    state.retry = 0;
    state.filledRound = null;
    state.submittedRound = null;
    state.constraint = detectConstraint(q);
    if (state.constraint) log('constraint · ' + state.constraint.type + ' "' + state.constraint.value + '"');
    log('category[' + strength + ']: ' + q);
    loadQuestion(true);
  }

  function loadQuestion(initial) {
    if (!state.question) return;
    // Prevent the cascade: aiAnswers → loadQuestion → aiAnswers → …
    // The aiTried map already enforces a 5-min cooldown per category, but
    // guard once more so a single render never fires twice in a row.
    const k = norm(state.question);
    if (state._lastReloadKey === k && Date.now() - (state._lastReloadAt || 0) < 500) return;
    state._lastReloadKey = k;
    state._lastReloadAt = Date.now();
    const { entry, kind, cands } = resolve(state.question);

    if (!entry && initial && state.retry < 4) {
      state.retry++;
      state.matchKind = 'retry ' + state.retry;
      state.candidates = cands;
      render();
      setTimeout(() => loadQuestion(true), 800);
      return;
    }

    state.answers = entry;
    state.matchKind = entry ? kind : 'none';
    state.candidates = cands;
    state.matchedLabel = entry && kind !== 'exact' ? entry.q : null;
    state.knownAnswers = entry ? new Set(entry.answers.map(a => norm(a.a))) : new Set();
    state.globalAnswers = new Set([...state.globalAnswers, ...state.knownAnswers]);
    render();

    if (entry) {
      const unused = entry.answers.filter(a => !state.used.has(norm(a.a))).length;
      log('match ' + kind + ' · ' + unused + ' unused');
      if (unused < 25) ensureChunks(entry);
      // Always run AI in background so the pool deepens even if Gemini times out.
      // Use a per-category 5-min cooldown so we don't burn quota.
      const k = norm(state.question);
      const last = state.aiTried.get(k);
      if (prefs.aiFallback && listAllPairs().length && (!last || Date.now() - last > 5 * 60_000)) {
        log('shadow-ask: ai in background to deepen the pool');
        // Don't show "ai…" state — user still sees normal answers.
        aiAnswers(state.question).then(n => {
          if (n) loadQuestion(false);
        });
      }
    } else {
      log('no data · ' + cands.length + ' candidate(s)');
      maybeAI();
    }
  }

function maybeAI(force) {
if (!state.question) return;
if (!prefs.aiFallback || !listAllPairs().length) return;
// Skip automatic AI when the DB already has answers for this category — the
// index is curated and trusted, AI is only a last resort for true misses.
// Manual triggers (button / ask-now) pass force=true and bypass this.
const hasDb = !!(state.answers && state.answers.answers.some(a => !a.source || a.source === 'db'));
if (!force && hasDb) return;
const k = norm(state.question);
const last = state.aiTried.get(k);
const turbo = !!force || !!state._aiFailStreak.get(k);
if (!turbo && last && Date.now() - last < 24 * 3600 * 1000) return;
state.aiTried.set(k, Date.now());
state.matchKind = 'ai…';
render();

aiFastLane(state.question).then(rows => {
if (rows && rows.length) {
ingestFlat(state.question, rows, 'ai');
saveIndex();
loadQuestion(false);
}
return aiAnswers(state.question).then(n => {
if (n) {
state._aiFailStreak.delete(k);
loadQuestion(false);
} else if (!rows || !rows.length) {
state.matchKind = 'none';
if (prefs.aiTurbo) {
const fails = (state._aiFailStreak.get(k) || 0) + 1;
state._aiFailStreak.set(k, fails);
if (fails <= 4) {
log('ai turbo · retry ' + fails + '/4 · ' + state.question);
setTimeout(() => maybeAI(true), 1500);
} else { log('ai turbo gave up after 4 attempts'); render(); }
} else { render(); }
}
});
});
}


  function adopt(key) {
    const entry = index.get(key);
    if (!entry) return;
    state.answers = entry;
    state.matchKind = 'manual';
    state.matchedLabel = entry.q;
    state.candidates = [];
    state.knownAnswers = new Set(entry.answers.map(a => norm(a.a)));
    state.globalAnswers = new Set([...state.globalAnswers, ...state.knownAnswers]);
    log('adopted ' + entry.q);
    render();
  }

  /* ============================================================ *
   * Matching
   * ============================================================ */

  const ACCEPT = 0.72;

  function resolve(question) {
    const asked = norm(question);
    if (index.has(asked)) {
      return { entry: index.get(asked), kind: 'exact', score: 1, cands: [] };
    }
    if (!prefs.fuzzy) return { entry: null, kind: 'none', score: 0, cands: [] };

    const scored = [];
    for (const [key, entry] of index) {
      const s = relevance(asked, key);
      if (s >= 0.35) scored.push({ entry, score: s });
    }
    scored.sort((a, b) => b.score - a.score);

    if (scored.length && scored[0].score >= ACCEPT) {
      return {
        entry: scored[0].entry, kind: 'fuzzy ' + scored[0].score.toFixed(2),
        score: scored[0].score, cands: scored.slice(1, 4)
      };
    }
    return { entry: null, kind: 'none', score: scored[0]?.score || 0, cands: scored.slice(0, 3) };
  }

  function ranked() {
    if (!state.answers) return [];
    const c = state.constraint;
    const out = [];
    const seen = new Set();
    for (const row of state.answers.answers) {
      if (prefs.hidePlankton && row.s < 30) continue;
      if (!matchesConstraint(row.a, c)) continue;
      const k = norm(row.a);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({
        text: row.a,
        score: row.s,
        used: state.used.has(k),
        source: row.source || 'db'
      });
    }
    // DB answers come first when both exist — the curated index is trusted
    // over model guesses, so AI rows only fill the gaps below.
    out.sort((a, b) => (a.source === 'ai' ? 1 : 0) - (b.source === 'ai' ? 1 : 0) ||
                       b.score - a.score ||
                       a.text.localeCompare(b.text));
    return out;
  }

  function visibleRows() { return ranked().filter(r => prefs.showUsed || !r.used); }

  /* ============================================================ *
   * Connectivity hooks
   * ============================================================ */

  function patchConstructor(Native, label, hook) {
    if (!Native) return;
    try {
      function Wrapped(url, protocols) {
        const inst = protocols === undefined ? new Native(url) : new Native(url, protocols);
        try { hook(inst, url); } catch (e) { warn(label + ' hook inner failed', e); }
        return inst;
      }
      Wrapped.prototype = Native.prototype;
      try { Object.setPrototypeOf(Wrapped, Native); } catch { /* */ }
      for (const k of ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED']) {
        try { Object.defineProperty(Wrapped, k, { value: Native[k], enumerable: true, configurable: true }); }
        catch { /* */ }
      }
      window[label] = Wrapped;
    } catch (e) { warn(label + ' hook failed', e); }
  }

  function hookWS() {
    patchConstructor(window.WebSocket, 'WebSocket', (ws, url) => {
      const m = url && url.match(/\/rooms\/([A-Z0-9]{4})\/ws/i);
      if (!m) return;
      hooks.ws = true;
      state.room = m[1].toUpperCase();
      state.live = true;
      log('ws hooked · room ' + state.room);
      ws.addEventListener('message', e => onFrame(e.data));
      ws.addEventListener('close', () => { state.live = false; log('ws closed'); render(); });
      ws.addEventListener('error', () => { state.errors++; log('ws error'); });
      render();
    });
  }

  function hookES() {
    patchConstructor(window.EventSource, 'EventSource', (es, url) => {
      const m = url && url.match(/\/api\/party\/([A-Z0-9]{4})\/stream/i);
      if (!m) return;
      hooks.es = true;
      state.room = m[1].toUpperCase();
      state.live = true;
      log('sse hooked · room ' + state.room);
      es.addEventListener('room', e => onFrame(e.data));
      es.addEventListener('message', e => onFrame(e.data));
      es.addEventListener('error', () => { state.live = false; render(); });
      render();
    });
  }

  /* ============================================================ *
   * Filling
   * ============================================================ */

  function collectInputs(rootNode, out) {
    if (!rootNode) return out;
    try {
      const els = rootNode.querySelectorAll ? rootNode.querySelectorAll('input, textarea') : [];
      for (const el of els) out.push(el);
    } catch { /* */ }
    try {
      const all = rootNode.querySelectorAll ? rootNode.querySelectorAll('*') : [];
      for (const el of all) if (el.shadowRoot) collectInputs(el.shadowRoot, out);
    } catch { /* */ }
    return out;
  }

  function inputCandidates() {
    const els = collectInputs(document, []);
    const scored = [];
    for (const el of els) {
      if (el.disabled || el.readOnly) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 8 || r.height < 8) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.opacity === '0' || cs.display === 'none') continue;
      const hay = ((el.placeholder || '') + ' ' + (el.getAttribute('aria-label') || '') + ' ' +
                   (el.name || '') + ' ' + (el.id || '') + ' ' + (el.className || '')).toLowerCase();
      let s = 0;
      if (/answer|guess|type|word|response/.test(hay)) s += 6;
      if (/name|nick|player|code|room|email/.test(hay)) s -= 4;
      if (r.width > 140) s += 1;
      if (el === document.activeElement) s += 2;
      if (el.maxLength > 0 && el.maxLength < 4) s -= 2;
      scored.push({ el, s, top: r.top });
    }
    return scored.sort((a, b) => b.s - a.s || a.top - b.top);
  }

  function nativeValueSetter(el) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    try { return Object.getOwnPropertyDescriptor(proto, 'value')?.set; }
    catch { return null; }
  }

  // Set the value using React/Vue-safe native setter, then dispatch both an
  // `Event('input')` and an `InputEvent('input', {inputType:'insertText'})`
  // so framework listeners that look for either pattern see the change.
  function setValue(el, text) {
    try { el.focus({ preventScroll: true }); } catch { el.focus(); }
    const setter = nativeValueSetter(el);
    if (setter) setter.call(el, text);
    else el.value = text;
    try {
      el.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data: text, bubbles: true, cancelable: true }));
    } catch { /* older engines */ }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return el.value === text;
  }

  // Press Enter by every mechanism we know: keyboard events on the input,
  // on the document, on the form, then `requestSubmit()` and finally a
  // best-effort click on the closest visible submit button. Returns true
  // if we found a button to click (so the caller can log it).
  function pressEnter(el) {
    for (const type of ['keydown', 'keypress', 'keyup']) {
      const ev = new KeyboardEvent(type, {
        key: 'Enter', code: 'Enter', keyCode: 13, which: 13,
        bubbles: true, cancelable: true
      });
      el.dispatchEvent(ev);
      document.dispatchEvent(new KeyboardEvent(type, ev));
      const form = el.closest('form');
      if (form) form.dispatchEvent(new KeyboardEvent(type, ev));
    }
    const form = el.closest('form');
    let clicked = false;
    if (form) {
      try { form.requestSubmit?.(); clicked = true; } catch { /* */ }
      const btn = [...form.querySelectorAll('button, input[type=submit], input[type=button]')]
        .find(b => {
          const cs = getComputedStyle(b);
          if (cs.visibility === 'hidden' || cs.display === 'none') return false;
          const r = b.getBoundingClientRect();
          return r.width > 4 && r.height > 4;
        });
      if (btn) { try { btn.click(); clicked = true; } catch { /* */ } }
    }
    return clicked;
  }

  // Type one char at a time with variable delay + occasional typo + backspace
  // so the input looks like a human typed it. Falls back to setValue if the
  // answer is too long (would be too slow).
  async function humanType(el, text) {
    try { el.focus({ preventScroll: true }); } catch { el.focus(); }
    const setter = nativeValueSetter(el);
    const minMs = Number(prefs.humanMinMs) || 45;
    const maxMs = Number(prefs.humanMaxMs) || 130;
    const typoChance = Number(prefs.humanTypoChance) || 0;
    const neighbours = 'qwertyuiopasdfghjklzxcvbnm';
    let buf = '';
    let aborted = false;
    const abortedCheck = setInterval(() => {
      if (state.filledRound !== state.question && state.filledRound != null) aborted = true;
    }, 200);
    try {
      for (let i = 0; i < text.length; i++) {
        if (aborted) break;
        let ch = text[i];
        // Inject a typo + correct it ~6% of the time.
        if (typoChance > 0 && Math.random() < typoChance && /[a-z]/i.test(ch)) {
          const wrong = neighbours[Math.floor(Math.random() * neighbours.length)];
          buf += wrong;
          if (setter) setter.call(el, buf); else el.value = buf;
          el.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data: wrong, bubbles: true }));
          await sleep(minMs + Math.random() * (maxMs - minMs));
          // backspace + retype
          buf = buf.slice(0, -1);
          if (setter) setter.call(el, buf); else el.value = buf;
          el.dispatchEvent(new InputEvent('input', { inputType: 'deleteContentBackward', bubbles: true }));
          await sleep(minMs + Math.random() * (maxMs - minMs));
        }
        buf += ch;
        if (setter) setter.call(el, buf); else el.value = buf;
        try {
          el.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data: ch, bubbles: true }));
        } catch { el.dispatchEvent(new Event('input', { bubbles: true })); }
        await sleep(minMs + Math.random() * (maxMs - minMs));
      }
    } finally { clearInterval(abortedCheck); }
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return el.value === text || buf === text;
  }

  // Top-level: pick the right fill strategy based on prefs.humanType.
  async function fillText(el, text) {
    if (prefs.humanType && text.length <= 24) return humanType(el, text);
    return setValue(el, text);
  }

  async function fill(text, submit = false) {
    if (!text) return false;
    const cands = inputCandidates();
    if (!cands.length) { state.fillMisses++; log('fill failed · no input'); flash('no input'); return false; }
    for (const { el } of cands) {
      const ok = await fillText(el, text);
      if (ok) {
        state.used.add(norm(text));
        state.globalAnswers.add(norm(text));
        state.fillHits++;
        state.filledRound = state.question;
        log('filled: ' + text + (prefs.humanType ? ' [human]' : ''));
        if (submit) {
          setTimeout(() => {
            if (state.submittedRound === state.question) return;
            const clicked = pressEnter(el);
            state.submittedRound = state.question;
            log(clicked ? 'submitted (button)' : 'submitted');
            render();
          }, Math.max(80, Math.min(160, Number(prefs.sendDelay) || 900) / 6));
        }
        render();
        return true;
      }
    }
    state.fillMisses++;
    log('fill failed · value rejected');
    flash('rejected');
    return false;
  }

  function autoPlay() {
    if (!prefs.autofill || !state.question || !state.answers) {
      maybeAutoAsk();
      return;
    }
    if (state.submittedRound === state.question) return;
    const cands = inputCandidates();
    if (!cands.length) return;
    const el = cands[0].el;
    const value = el.value || '';
    const mine = state.filledRound === state.question;
    if (value && !mine) return;

    if (!value) {
      const top = ranked().find(r => !r.used);
      if (!top) return;
      fillText(el, top.text).then(ok => {
        if (!ok) return;
        state.used.add(norm(top.text));
        state.globalAnswers.add(norm(top.text));
        state.filledRound = state.question;
        log('auto-typed: ' + top.text);
        render();
        if (prefs.autoSend) {
          setTimeout(() => {
            if (state.submittedRound === state.question) return;
            if (!el.value || el.value !== top.text) return;
            const clicked = pressEnter(el);
            state.submittedRound = state.question;
            log(clicked ? 'auto-sent (button)' : 'auto-sent');
            render();
          }, Math.max(150, Number(prefs.sendDelay) || 900));
        }
      });
      return;
    }
    if (mine && prefs.autoSend) {
      const clicked = pressEnter(el);
      state.submittedRound = state.question;
      log(clicked ? 'auto-sent (button)' : 'auto-sent');
      render();
    }
    maybeAutoAsk();
  }

  // Fire AI automatically when a category's answer pool is nearly empty.
  // Cooldown: once per category per 5 minutes. Coexists with manual asks.
  function maybeAutoAsk() {
    if (!prefs.autoAskWhenLow) return;
    if (!prefs.aiFallback || !listAllPairs().length) return;
    if (state.aiBusy) return;
    if (!state.question) return;
    if (!state.answers) return;
    const k = norm(state.question);
    const last = state.aiTried.get(k);
    if (last && Date.now() - last < 5 * 60 * 1000) return;
    const unused = state.answers.answers.filter(a => !state.used.has(norm(a.a))).length;
    const th = clamp(Number(prefs.lowThreshold) || 6, 1, 30);
    if (unused <= th) {
      const dbLeft = state.answers.answers.filter(a => !a.source || a.source === 'db').length;
      if (dbLeft === 0) {
        log('auto-asking AI · no DB answers left · ' + state.question);
        maybeAI();
      } else {
        log('auto-skip AI · ' + dbLeft + ' DB answer(s) still present');
      }
    }
  }

  async function copy(text) {
    try { await navigator.clipboard.writeText(text); log('copied · ' + text); flash('copied'); }
    catch { log('copy blocked'); flash('copy denied'); }
  }

  function flash(msg) {
    if (!host) return;
    const tip = root.getElementById('tip');
    if (!tip) return;
    tip.textContent = msg;
    tip.classList.add('on');
    clearTimeout(flash._t);
    flash._t = setTimeout(() => tip.classList.remove('on'), 1100);
  }

  /* ============================================================ *
   * UI
   * ============================================================ */

  let host, root, bodyEl, panelEl;

  function typing(includeRoot) {
    const a = includeRoot ? document.activeElement : (root && root.activeElement);
    return !!a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA');
  }

  function applyPos() {
    if (!host) return;
    const r = host.getBoundingClientRect();
    const W = r.width || 360, H = r.height || 44;
    if (prefs.pos) {
      host.style.left = clamp(prefs.pos.left, 0, Math.max(0, innerWidth - W)) + 'px';
      host.style.top  = clamp(prefs.pos.top,  0, Math.max(0, innerHeight - H)) + 'px';
      host.style.right = 'auto';
      host.style.bottom = 'auto';
    } else {
      host.style.left = 'auto';
      host.style.top = 'auto';
      host.style.right = '14px';
      host.style.bottom = '14px';
    }
  }

  function startDrag(ev, isLauncher) {
    if (prefs.locked) return;
    if (ev.cancelable) ev.preventDefault();
    if (ev.stopPropagation) ev.stopPropagation();

    const pt0 = pointOf(ev);
    if (!pt0) return;
    const r = host.getBoundingClientRect();
    const ox = pt0.x - r.left, oy = pt0.y - r.top;
    let moved = false;
    let ended = false;

    // Pointer-capture on the host makes subsequent pointermove/up events
    // route to the host even when the cursor leaves its bounds or another
    // element steals focus (common on games that hook pointer events).
    try {
      if (ev.pointerId != null && host.setPointerCapture) host.setPointerCapture(ev.pointerId);
    } catch { /* fallback to window listeners */ }

    function move(e) {
      const p = pointOf(e);
      if (!p) return;
      if (Math.abs(p.x - pt0.x) > 3 || Math.abs(p.y - pt0.y) > 3) moved = true;
      const r2 = host.getBoundingClientRect();
      const W2 = r2.width || 360, H2 = r2.height || 44;
      prefs.pos = {
        left: clamp(p.x - ox, 0, Math.max(0, innerWidth - W2)),
        top:  clamp(p.y - oy, 0, Math.max(0, innerHeight - H2))
      };
      applyPos();
    }
    function up() {
      if (ended) return;
      ended = true;
      window.removeEventListener('pointermove', move, true);
      window.removeEventListener('mousemove',  move, true);
      window.removeEventListener('touchmove',  move, true);
      window.removeEventListener('pointerup',  up, true);
      window.removeEventListener('mouseup',    up, true);
      window.removeEventListener('touchend',   up, true);
      window.removeEventListener('touchcancel', up, true);
      if (ev.pointerId != null && host.releasePointerCapture) {
        try { host.releasePointerCapture(ev.pointerId); } catch { /* */ }
      }
      if (isLauncher && !moved) { prefs.open = !prefs.open; paint(); }
      savePrefs();
    }

    window.addEventListener('pointermove', move, true);
    window.addEventListener('mousemove',  move, true);
    window.addEventListener('touchmove',  move, { passive: false, capture: true });
    window.addEventListener('pointerup',  up, true);
    window.addEventListener('mouseup',    up, true);
    window.addEventListener('touchend',   up, true);
    window.addEventListener('touchcancel', up, true);
  }

  function pointOf(ev) {
    if (ev.touches && ev.touches[0]) return { x: ev.touches[0].clientX, y: ev.touches[0].clientY };
    if (ev.changedTouches && ev.changedTouches[0]) return { x: ev.changedTouches[0].clientX, y: ev.changedTouches[0].clientY };
    if (typeof ev.clientX === 'number') return { x: ev.clientX, y: ev.clientY };
    return null;
  }

  function mount() {
    if (state.mounted) return;
    const parent = document.documentElement;
    if (!parent) return;

    host = document.createElement('div');
    host.id = 'pp-cheat';
    host.style.cssText = 'position:fixed;z-index:2147483647;right:14px;bottom:14px;';
    root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>
        :host { all: initial; }
        .wrap { display: flex; flex-direction: column; align-items: flex-end; gap: 10px;
                font: 12px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace; }
        .panel { width: 326px; max-height: 66vh; display: flex; flex-direction: column;
                 background: linear-gradient(180deg, #11181f 0%, #0c1318 100%);
                 color: #dbe6ee; border: 1px solid #2a3a47;
                 border-radius: 14px; box-shadow: 0 20px 60px #000d, 0 0 0 1px #0006 inset;
                 overflow: hidden; }

        /* Header */
        header { display: flex; align-items: center; gap: 8px; padding: 9px 12px;
                 background: linear-gradient(180deg, #18232d, #131b22);
                 border-bottom: 1px solid #24323c;
                 cursor: grab; user-select: none; touch-action: none; }
        header:active { cursor: grabbing; }
        .title { font-weight: 700; letter-spacing: .12em; font-size: 10px;
                 color: #6fe3c4; text-transform: uppercase; }
        .badge { font-size: 9px; color: #5f7280; margin-left: auto; letter-spacing: .08em;
                 padding: 2px 6px; background: #1d2630; border-radius: 999px; }
        .head-btn { font-size: 13px; padding: 3px 7px; line-height: 1; color: #b6c4cf;
                    background: transparent; border: 1px solid transparent;
                    border-radius: 8px; cursor: pointer; transition: background .15s; }
        .head-btn:hover { color: #6fe3c4; background: #1d2a35; border-color: #2a3a47; }

        /* Tabs */
        .tabs { display: flex; gap: 0; padding: 4px 6px 0;
                background: #131b22; border-bottom: 1px solid #1d2933; }
        .tabs button { flex: 1; font: inherit; font-size: 10px; letter-spacing: .1em;
                       text-transform: uppercase; padding: 8px 0; background: transparent;
                       border: 0; color: #6f808c; cursor: pointer;
                       border-bottom: 2px solid transparent; transition: color .15s, border-color .15s; }
        .tabs button:hover { color: #b6c4cf; }
        .tabs button.on { color: #fff; border-bottom-color: #6fe3c4; }

        .q { padding: 9px 12px; font-size: 12px; color: #fff;
             background: linear-gradient(180deg, #0e2520, #0a1814);
             border-bottom: 1px solid #1d2933; min-height: 30px; line-height: 1.5; }
        .q b { color: #6fe3c4; font-weight: 600; }
        .constraint { padding: 5px 12px; font-size: 10px; color: #f0b429;
                      background: #0e2520; border-bottom: 1px solid #1d2933;
                      letter-spacing: .03em; }
        .matched { padding: 5px 12px; font-size: 10px; color: #f0b429;
                   background: #0e2520; border-bottom: 1px solid #1d2933; }
        .meta-row { display: flex; justify-content: space-between; align-items: center; gap: 8px;
                    padding: 5px 12px; font-size: 9.5px; color: #7b8b97;
                    background: #0c1518; border-bottom: 1px solid #1d2933; letter-spacing: .03em; }
        .meta-row .b { color: #b6c4cf; }
        .meta-row .pill { font-size: 9px; }
        .body { overflow-y: auto; padding: 6px; flex: 1; background: transparent; }

        .row { display: flex; align-items: center; gap: 8px; padding: 6px 8px;
               border-radius: 7px; cursor: pointer; transition: background .12s; }
        .row:hover { background: #182530; }
        .row + .row { margin-top: 2px; }
        .row.used { opacity: .35; }
        .row.used .txt { text-decoration: line-through; }
        .row.ai { border-left: 2px solid #f0b429; background: linear-gradient(90deg, #2a2210 0%, transparent 40%); }
        .row.ai .badge-ai { display: inline-block; margin-left: 4px;
                              padding: 1px 5px; font-size: 8.5px; letter-spacing: .04em;
                              background: #f0b429; color: #1a1206; border-radius: 3px;
                              font-weight: 700; vertical-align: 1px; }
        .row.db .badge-ai { display: none; }
        .score { flex: 0 0 28px; text-align: center; font-size: 9px; font-weight: 700;
                 border-radius: 5px; padding: 2px 0; letter-spacing: .03em; }
        .txt { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .sendbtn { padding: 2px 7px; font-size: 10px; opacity: 0; }
        .row:hover .sendbtn { opacity: 1; }
        .empty { padding: 22px 14px; color: #6d7d89; text-align: center; line-height: 1.6; font-size: 11px; }

        .cand { padding: 7px 9px; margin: 3px 4px; border: 1px solid #2a3a47;
                border-radius: 7px; cursor: pointer; color: #c3d0d9; font-size: 11px;
                transition: background .12s, border-color .12s; }
        .cand:hover { background: #182530; border-color: #3a566b; }
        .cand i { color: #6fe3c4; font-style: normal; margin-right: 6px; font-weight: 700; }

        /* Footer */
        .foot { display: flex; gap: 5px; padding: 7px;
                background: linear-gradient(180deg, #131b22, #0d1318);
                border-top: 1px solid #1d2933; }
        .foot button { flex: 1; font: inherit; font-size: 10px;
                       letter-spacing: .05em; padding: 6px 0;
                       background: #1d2a35; color: #b6c4cf; border: 1px solid #2a3a47;
                       border-radius: 7px; cursor: pointer; transition: all .12s; }
        .foot button:hover { background: #243540; color: #fff; border-color: #3a4d5c; }
        .foot button.on { background: #1d7a5f; color: #c9fbe5; border-color: #1d7a5f;
                          box-shadow: 0 0 8px #1d7a5f66; }

        /* Launcher */
        .launcher { display: flex; align-items: center; gap: 8px; padding: 8px 14px;
                    background: linear-gradient(180deg, #18232d, #0d1318);
                    color: #8ff0d0; border: 1px solid #1d7a5f;
                    border-radius: 999px; box-shadow: 0 8px 24px #000a, 0 0 0 1px #0004;
                    font-weight: 700; font-size: 11px; letter-spacing: .08em;
                    user-select: none; touch-action: none; position: relative;
                    cursor: grab; transition: transform .15s, box-shadow .15s; }
        .launcher:hover { transform: translateY(-1px); box-shadow: 0 10px 28px #000d, 0 0 12px #1d7a5f33; }
        .launcher:active { cursor: grabbing; transform: translateY(0); }
        .launcher .dot { width: 8px; height: 8px; border-radius: 50%; background: #5c6b76;
                         transition: background .15s; }
        .launcher .dot.live { background: #38d39f; box-shadow: 0 0 10px #38d39f; }
        .launcher .dot.busy { background: #f0b429; animation: p 1s infinite; }
        .launcher .dot.err  { background: #e5645f; box-shadow: 0 0 10px #e5645f; }
        @keyframes p { 50% { opacity: .25; } }
        .tip { position: absolute; right: 100%; top: 50%; transform: translateY(-50%);
               margin-right: 10px; padding: 4px 9px; background: #0d1318;
               color: #fff; border: 1px solid #1d7a5f; border-radius: 7px;
               font-size: 10px; opacity: 0; transition: opacity .15s;
               pointer-events: none; white-space: nowrap;
               box-shadow: 0 4px 14px #000a; }
        .tip.on { opacity: 1; }

        /* Controls */
        .sect { font-size: 9px; letter-spacing: .14em; text-transform: uppercase;
                color: #6fe3c4; padding: 12px 12px 4px; opacity: .8; }
        .row2 { display: flex; gap: 6px; padding: 4px 8px; }
        .row2 > * { flex: 1; min-width: 0; }
        .field { padding: 4px 8px; }
        .field small { color: #7b8b97; display: block; margin-bottom: 4px; font-size: 10px; }
        input[type=text], input[type=password], textarea {
          width: 100%; box-sizing: border-box; font: inherit; font-size: 11px;
          padding: 7px 9px; color: #eaf3f8; background: #0c151b;
          border: 1px solid #2a3a47; border-radius: 7px;
          user-select: text; -webkit-user-select: text; caret-color: #6fe3c4;
          resize: vertical; transition: border-color .15s, box-shadow .15s;
        }
        textarea { min-height: 70px; line-height: 1.5; font-family: inherit; }
        input:focus, textarea:focus { outline: none; border-color: #1d7a5f;
                                      box-shadow: 0 0 0 3px #1d7a5f33; }
        .toggle { display: flex; align-items: center; justify-content: space-between;
                  padding: 8px 12px; border-bottom: 1px solid #1a2632;
                  cursor: pointer; transition: background .12s; }
        .toggle:hover { background: #131d27; }
        .toggle.disabled { opacity: .35; cursor: not-allowed; pointer-events: none; }
        .toggle .label { font-size: 11.5px; color: #c3d0d9; display: block; }
        .toggle .hint { font-size: 9.5px; color: #7b8b97; display: block; margin-top: 2px; }
        .sw { width: 34px; height: 18px; border-radius: 10px; background: #2a3a47;
              position: relative; flex: 0 0 auto; transition: background .2s; }
        .sw i { position: absolute; top: 2px; left: 2px; width: 14px; height: 14px;
                border-radius: 50%; background: #8b9aa5;
                transition: transform .2s cubic-bezier(.4,1.4,.6,1), background .2s; }
        .sw.on { background: #1d7a5f; box-shadow: 0 0 8px #1d7a5f66 inset; }
        .sw.on i { transform: translateX(16px); background: #c9fbe5;
                   box-shadow: 0 1px 4px #0008; }
        .btn { font: inherit; font-size: 10.5px; padding: 6px 10px;
               color: #b6c4cf; background: #1d2a35;
               border: 1px solid #2a3a47; border-radius: 7px; cursor: pointer;
               transition: all .12s; }
        .btn:hover { background: #243540; color: #fff; border-color: #3a4d5c; }
        .btn.primary { background: #1d7a5f; color: #c9fbe5; border-color: #1d7a5f; }
        .btn.primary:hover { background: #258d6f; color: #fff;
                            box-shadow: 0 0 8px #1d7a5f66; }
        .pill { display: inline-flex; align-items: center; gap: 5px; padding: 3px 8px;
                font-size: 9.5px; letter-spacing: .04em; border-radius: 999px;
                background: #1d2a35; color: #b6c4cf; border: 1px solid #2a3a47;
                font-weight: 600; }
        .pill.good { background: #143e30; color: #6fe3c4; border-color: #1d7a5f; }
        .pill.warn { background: #3b2e10; color: #f0b429; border-color: #5a4423; }
        .pill.bad  { background: #3b1818; color: #e5645f; border-color: #5a2828; }
        .kv { display: flex; justify-content: space-between; gap: 8px;
              padding: 5px 12px; font-size: 10.5px; }
        .kv span:first-child { color: #7b8b97; letter-spacing: .03em; }
        .kv span:last-child { color: #cfdbe4; text-align: right;
                              white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
                              max-width: 60%; }
        .bar { height: 4px; background: #16212a; border-radius: 3px;
               overflow: hidden; margin: 6px 12px; }
        .bar i { display: block; height: 100%; background: linear-gradient(90deg,#38d39f,#6fe3c4);
                 transition: width .25s; }
        .log { margin: 4px 8px 8px; padding: 7px; background: #070c10;
               border: 1px solid #1d2933; border-radius: 7px; max-height: 160px;
               overflow-y: auto; font-size: 9.5px; line-height: 1.55;
               color: #7f909c; white-space: pre-wrap;
               font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
        .prov-row { background: #0c151b; border: 1px solid #2a3a47;
                    border-radius: 7px; padding: 6px; margin-top: 6px; }
        .prov-head { display: flex; align-items: center; gap: 8px;
                     padding-bottom: 5px; border-bottom: 1px solid #1d2933; }
        .prov-name { font-size: 10.5px; color: #6fe3c4; font-weight: 600;
                     letter-spacing: .04em; text-transform: uppercase; }
        .prov-key { font-size: 9.5px; color: #7b8b97; flex: 1; }
        .btn-prov { font-size: 12px; padding: 1px 6px; line-height: 1;
                    background: transparent; color: #7b8b97;
                    border: 1px solid transparent; border-radius: 6px;
                    cursor: pointer; }
        .btn-prov:hover { color: #e5645f; background: #2a1d1d; border-color: #5a2828; }
        ::-webkit-scrollbar { width: 8px; height: 8px; }
        ::-webkit-scrollbar-track { background: transparent; }
        ::-webkit-scrollbar-thumb { background: #24323c; border-radius: 4px; }
        ::-webkit-scrollbar-thumb:hover { background: #2f4250; }
      </style>
      <div class="wrap">
        <div class="panel" id="panel" style="display:none">
          <header id="drag">
            <span class="title">Puffer Cheat</span>
            <span class="badge" id="badge">v${META_VERSION}</span>
            <button class="head-btn" id="refresh" title="Rebuild index (⌥R)">⟳</button>
            <button class="head-btn" id="aiNow"  title="Ask AI now">✨</button>
            <button class="head-btn" id="gear"   title="Advanced">⚙</button>
            <button class="head-btn" id="min"    title="Minimise">▾</button>
          </header>
          <div class="tabs">
            <button data-tab="answers">answers</button>
            <button data-tab="controls">controls</button>
            <button data-tab="log">log</button>
          </div>
          <div class="q" id="q"><b>waiting</b> for a party room…</div>
          <div class="constraint" id="constraint" style="display:none"></div>
          <div class="matched" id="matched" style="display:none"></div>
          <div class="meta-row" id="meta"></div>
          <div class="body" id="body"></div>
          <div class="foot" id="foot">
            <button data-act="fill"  title="Fill the top unused answer (⌥.)">fill best</button>
            <button data-act="send"  title="Fill + Enter (⌥⏎)">fill+⏎</button>
            <button data-act="used"  title="Toggle show used (⌥,)">used</button>
            <button data-act="auto"  title="Toggle auto type (⌥A)">auto</button>
          </div>
        </div>
        <div class="launcher" id="launcher">
          <span class="dot" id="ldot"></span>
          <span>PUFFER</span>
          <span id="tip" class="tip"></span>
        </div>
      </div>`;

    bodyEl = root.getElementById('body');
    panelEl = root.getElementById('panel');

    // Header behaviour - bind each input type so drag always works.
    const drag = root.getElementById('drag');
    const launcher = root.getElementById('launcher');
    const bind = (el, isLauncher) => {
      el.addEventListener('pointerdown', e => {
        if (e.target && e.target.closest('button') && !isLauncher) return;
        startDrag(e, isLauncher);
      });
      el.addEventListener('mousedown', e => {
        if (e.target && e.target.closest('button') && !isLauncher) return;
        if (e.button !== 0) return; // ignore right/middle click for drag
        startDrag(e, isLauncher);
      });
      el.addEventListener('touchstart', e => {
        if (e.target && e.target.closest('button') && !isLauncher) return;
        startDrag(e, isLauncher);
      }, { passive: false });
    };
    bind(drag, false);
    bind(launcher, true);

    // Tab switching (delegated)
    root.querySelector('.tabs').addEventListener('click', e => {
      const b = e.target.closest('button[data-tab]');
      if (!b) return;
      prefs.tab = b.dataset.tab;
      host._controlsStable = false;
      host._logStable = false;
      savePrefs();
      render();
    });

    // Header buttons
    root.getElementById('min').onclick = () => { prefs.open = false; savePrefs(); paint(); };
    root.getElementById('refresh').onclick = () => buildIndex(true);
    root.getElementById('aiNow').onclick = () => { maybeAI(true); flash('asking…'); };
    root.getElementById('gear').onclick  = () => {
      prefs.simpleMode = !prefs.simpleMode;
      if (!prefs.simpleMode && prefs.tab === 'answers') prefs.tab = 'controls';
      savePrefs(); flash(prefs.simpleMode ? 'simple' : 'advanced'); render();
    };

    // Foot buttons (delegated)
    root.getElementById('foot').addEventListener('click', e => {
      const b = e.target.closest('button[data-act]');
      if (!b) return;
      const act = b.dataset.act;
      if (act === 'fill') {
        const t = ranked().find(r => !r.used) || ranked()[0];
        if (t) fill(t.text); else flash('none');
      } else if (act === 'send') {
        const t = ranked().find(r => !r.used) || ranked()[0];
        if (t) fill(t.text, true); else flash('none');
      } else if (act === 'used') {
        prefs.showUsed = !prefs.showUsed; savePrefs(); render();
      } else if (act === 'auto') {
        prefs.autofill = !prefs.autofill;
        if (!prefs.autofill) prefs.autoSend = false;
        savePrefs(); log('auto type → ' + prefs.autofill); render();
      }
    });

    // Controls event delegation: toggles, copy report, ping, etc.
    bodyEl.addEventListener('click', e => {
      const tg = e.target.closest('[data-toggle]');
      if (tg) {
        if (tg.classList.contains('disabled')) return;
        const k = tg.dataset.toggle;
        if (k === 'autoSend' && !prefs.autofill) return;
        prefs[k] = !prefs[k];
        if (k === 'autoSend' && prefs[k]) prefs.autofill = true;
        if (k === 'autofill' && !prefs[k]) prefs.autoSend = false;
        savePrefs();
        log('pref ' + k + ' → ' + prefs[k]);
        if (k === 'adBlock') syncAdBlock();
        host._controlsStable = false;
        render();
        return;
      }
      const act = e.target.closest('[data-act2]');
      if (act) {
        const a = act.dataset.act2;
        if (a === 'ping') { pingAI(); flash('ping…'); }
        else if (a === 'list') { listModels(); flash('listing…'); }
        else if (a === 'reset-pos') { prefs.pos = null; savePrefs(); applyPos(); flash('reset'); }
        else if (a === 'rebuild') { buildIndex(true); flash('rebuilding'); }
        else if (a === 'clear-cache') {
          if (!confirm('Clear all cached categories?')) return;
          try { localStorage.removeItem(LS_INDEX); } catch {}
          index = new Map(); state.cacheBuiltAt = 0; state.cacheAge = '—';
          log('cache cleared'); render();
        }
        else if (a === 'copy-report') {
          copy(JSON.stringify({
            v: VERSION, meta: META_VERSION, hooks, live: state.live, room: state.room,
            match: state.matchKind, matchedLabel: state.matchedLabel, question: state.question,
            constraint: state.constraint, strength: state.questionStrength,
            used: [...state.used].slice(0, 50), index: indexStats(), progress: state.progress,
            errors: state.errors, fillMisses: state.fillMisses, fillHits: state.fillHits,
            aiCalls: state.aiCalls, aiError: state.aiError, aiPing: state.aiPing,
            log: logLines.slice(-40)
          }, null, 2));
        }
        else if (a === 'add-provider') {
          const input = root.getElementById('newKey');
          if (!input) return;
          const key = input.value.trim();
          if (!key) { flash('paste a key first'); return; }
          const name = detectProvider(key) || 'mistral';
          if (!prefs.providers) prefs.providers = [];
          if (prefs.providers.some(p => p.key === key)) { flash('already added'); return; }
          prefs.providers.push({ name, key, models: PROVIDERS[name].defaults });
          input.value = '';
          savePrefs();
          flash('added: ' + PROVIDERS[name].label);
          host._controlsStable = false;
          render();
        }
        else if (a === 'remove-provider') {
          const i = parseInt(act.dataset.idx, 10);
          if (!Array.isArray(prefs.providers) || !prefs.providers[i]) return;
          const removed = prefs.providers.splice(i, 1)[0];
          savePrefs();
          flash('removed: ' + (PROVIDERS[removed.name] ? PROVIDERS[removed.name].label : removed.name));
          host._controlsStable = false;
          render();
        }
        else if (a === 'use-top-model') {
          const top = pickBestModel(state.models);
          const first = (prefs.providers || [])[0];
          if (top && first) {
            first.models = PROVIDERS[first.name].defaults.split(/,\s*/).filter(Boolean).concat([top]).filter((v, i, a) => a.indexOf(v) === i).join(', ');
            savePrefs();
            flash('set: ' + top);
            host._controlsStable = false;
            render();
          }
        }
        return;
      }
      // Answer row click
      const row = e.target.closest('.row[data-text]');
      if (row) {
        const text = row.dataset.text;
        if (e.target.tagName === 'BUTTON') return; // copy/send already handled
        fill(text, prefs.submitOnClick);
        return;
      }
      const copyRow = e.target.closest('button[data-copy]');
      if (copyRow) { copy(copyRow.dataset.copy); e.stopPropagation(); return; }
      const sendRow = e.target.closest('button[data-send]');
      if (sendRow) { fill(sendRow.dataset.send, true); e.stopPropagation(); return; }
      const cand = e.target.closest('.cand[data-key]');
      if (cand) { adopt(cand.dataset.key); return; }
      const askNow = e.target.closest('button#askNow');
      if (askNow) { maybeAI(true); flash('asking…'); return; }
    });

    // Settings input handling (delegated)
    bodyEl.addEventListener('input', e => {
      const t = e.target;
      if (!t) return;
      if (t.id === 'newKey') {
        const k = t.value.trim();
        const hint = root.getElementById('newKeyHint');
        if (!k) { if (hint) hint.textContent = ''; return; }
        const name = detectProvider(k);
        if (hint) hint.textContent = name
          ? ('detected: ' + PROVIDERS[name].label + ' (' + PROVIDERS[name].hint + ')')
          : 'unrecognised key format — add it anyway and pick provider manually';
      } else if (t.id === 'delay') {
        prefs.sendDelay = clamp(Number(t.value) || 900, 150, 8000);
        debouncedSave();
      } else if (t.id === 'crossCheck') {
        prefs.crossCheck = clamp(parseInt(t.value, 10) || 2, 1, 5);
        debouncedSave();
      } else if (t.id === 'lowThreshold') {
        prefs.lowThreshold = clamp(parseInt(t.value, 10) || 6, 1, 30);
        debouncedSave();
      } else if (t.dataset && t.dataset.provModels != null) {
        const i = parseInt(t.dataset.provModels, 10);
        if (prefs.providers[i]) {
          prefs.providers[i].models = t.value;
          debouncedSave();
        }
      }
    });

    bodyEl.addEventListener('change', e => {
      const t = e.target;
      if (!t) return;
      if (['gkey', 'gmodels', 'delay', 'crossCheck', 'lowThreshold', 'testQ'].includes(t.id)) {
        host._controlsStable = false;
        render();
      }
      if (t.id === 'testQ' && t.value.trim()) {
        setQuestion(t.value.trim(), 2);
        prefs.tab = 'answers'; savePrefs(); render();
      }
    });

    bodyEl.addEventListener('keydown', e => {
      if (e.target && e.target.id === 'testQ' && e.key === 'Enter' && e.target.value.trim()) {
        setQuestion(e.target.value.trim(), 2);
        prefs.tab = 'answers'; savePrefs(); render();
      }
    });

    parent.appendChild(host);
    state.mounted = true;
    applyPos();
    paint();
    render();

    if (prefs.adBlock) {
      // First sweep, then watch for new arrivals.
      cleanAdsNow();
      attachAdObserver();
    }

    // Resilience: if the game UI removes our host element (or strips our
    // critical styles / listeners), re-bind and re-attach.
    const hostGuard = setInterval(() => {
      if (!host) return;
      if (!host.isConnected || host.parentNode !== document.documentElement) {
        log('host detached — re-attaching');
        document.documentElement.appendChild(host);
        rebindDragListeners();
      }
      if (getComputedStyle(host).position !== 'fixed') {
        host.style.cssText = 'position:fixed;z-index:2147483647;right:14px;bottom:14px;';
      }
      if (parseInt(getComputedStyle(host).zIndex || 0, 10) < 1e9) {
        host.style.zIndex = '2147483647';
      }
    }, 1200);
    state._hostGuard = hostGuard;
    function rebindDragListeners() {
      const drag = root.getElementById('drag');
      const launcher = root.getElementById('launcher');
      if (!drag || !launcher) return;
      // Use named handlers in the closure so we can detect duplicates.
      if (!drag._bound) {
        drag.addEventListener('pointerdown',  e => { if (!e.target.closest('button')) startDrag(e, false); });
        drag.addEventListener('mousedown',    e => { if (!e.target.closest('button') && e.button === 0) startDrag(e, false); });
        drag.addEventListener('touchstart',   e => { if (!e.target.closest('button')) startDrag(e, false); }, { passive: false });
        drag._bound = true;
      }
      if (!launcher._bound) {
        const fn = e => startDrag(e, true);
        launcher.addEventListener('pointerdown', fn);
        launcher.addEventListener('mousedown',   e => { if (e.button === 0) fn(e); });
        launcher.addEventListener('touchstart',  fn, { passive: false });
        launcher._bound = true;
      }
    }

    setInterval(() => {
      if (!host) return;
      state.cacheAge = age(state.cacheBuiltAt);
      paint();
    }, 1500);

    setInterval(() => {
      if (!host || !prefs.open) return;
      // soft updates without rewriting the active focused area
      if (prefs.tab === 'log' && !typing(false)) renderLogSoft();
      if (prefs.tab === 'controls' && !typing(false)) renderControlsSoft();
    }, 700);

    setInterval(autoPlay, 400);

    addEventListener('resize', applyPos);
    addEventListener('beforeunload', () => safeWrite(LS_PREFS, prefs));
  }

  /* ---------- painting + rendering ---------- */

  function paint() {
    if (!host) return;
    panelEl.style.display = prefs.open ? 'flex' : 'none';
    root.getElementById('foot').style.display = prefs.tab === 'answers' ? '' : 'none';
    root.getElementById('q').style.display = (prefs.tab === 'answers' || state.live) ? '' : 'none';
    const m = root.getElementById('matched');
    m.style.display = (prefs.tab === 'answers' && state.matchedLabel) ? '' : 'none';
    const cn = root.getElementById('constraint');
    cn.style.display = (state.constraint && (prefs.tab === 'answers' || state.live)) ? '' : 'none';
    const meta = root.getElementById('meta');
    meta.style.display = (prefs.tab === 'answers' && state.question) ? '' : 'none';
    for (const b of root.querySelectorAll('.tabs button')) b.classList.toggle('on', b.dataset.tab === prefs.tab);
    const cls = 'dot' + (state.loading || state.aiBusy ? ' busy'
              : (state.errors > 0 && !state.live) ? ' err'
              : state.live ? ' live' : '');
    root.getElementById('ldot').className = cls;
    const autoBtn = root.querySelector('button[data-act="auto"]');
    if (autoBtn) autoBtn.classList.toggle('on', !!prefs.autofill);
    const usedBtn = root.querySelector('button[data-act="used"]');
    if (usedBtn) usedBtn.classList.toggle('on', !!prefs.showUsed);
  }

  function render() {
    if (!bodyEl) return;
    paint();
    const qEl = root.getElementById('q');
    qEl.innerHTML = state.question
      ? '<b>category:</b> ' + esc(state.question)
      : '<b>waiting</b> for a party room…';
    const mEl = root.getElementById('matched');
    mEl.innerHTML = state.matchedLabel ? 'matched as: ' + esc(state.matchedLabel) : '';
    const cn = root.getElementById('constraint');
    cn.textContent = state.constraint
      ? 'Constraint detected: ' + state.constraint.type + ' "' + state.constraint.value + '"'
            + (state.answers ? '' : ' — none of the indexed answers obey it yet.')
      : '';
    const meta = root.getElementById('meta');
    const total = state.answers ? state.answers.answers.length : 0;
    const unused = state.answers ? state.answers.answers.filter(a => !state.used.has(norm(a.a))).length : 0;
    const valid = state.answers ? ranked().filter(r => !r.used).length : 0;
    meta.innerHTML = state.question
      ? '<span>' + Math.max(0, valid) + ' unused</span>'
        + '<span>' + total + ' total</span>'
        + '<span class="b">' + state.matchKind + '</span>'
      : '';

    if (prefs.tab === 'answers') renderAnswers();
    else if (prefs.tab === 'controls') renderControls();
    else renderLog();
  }

  function renderSimple() {
  if (!state.question) {
    bodyEl.innerHTML = '<div class="empty">Join or host a Puffer Party room.<br>Answers will appear here.</div>';
    return;
  }
  if (!state.answers) {
    if (state.matchKind.startsWith('ai')) {
      bodyEl.innerHTML = '<div class="empty">Asking AI for answers…</div>';
      return;
    }
    const armed = prefs.aiFallback && listAllPairs().length;
    bodyEl.innerHTML = '<div class="empty">No answers for this category yet.'
      + (armed ? '<br>Tap the ✨ button above to ask AI.' : '<br>Add a key in <b>Advanced → ⚙</b>.')
      + '</div>'
      + (armed ? '<div class="row2"><button class="btn primary" id="askNow">ask ai now</button></div>' : '');
    return;
  }
  const rows = visibleRows().slice(0, 8);
  if (!rows.length) {
    bodyEl.innerHTML = '<div class="empty">Nothing valid left.<br>Tap ✨ above to ask AI again.</div>';
    return;
  }
  bodyEl.innerHTML = rows.map(r => `
    <div class="row${r.used ? ' used' : ''} ${r.source === 'ai' ? 'ai' : 'db'}" data-text="${esc(r.text)}">
      <span class="score" style="background:${SCORE_COLOR[r.score] || '#666'}22;color:${SCORE_COLOR[r.score] || '#999'}">${r.score}</span>
      <span class="txt">${esc(r.text)}${r.source === 'ai' ? ' <span class="badge-ai">AI</span>' : ''}</span>
      <button class="btn sendbtn" data-send="${esc(r.text)}">⏎</button>
    </div>`).join('');
  // Delegate clicks via root so it survives re-renders.
  // (handled by the existing 'row[data-text]' click delegation in bodyEl)
}

function renderAnswers() {
    if (!state.question) {
      bodyEl.innerHTML = '<div class="empty">Join or host a Puffer Party room.<br>Answers appear here automatically.</div>';
      return;
    }
    if (!state.answers) {
      if (state.matchKind.startsWith('ai')) {
        bodyEl.innerHTML = '<div class="empty">Asking Gemini (multi-model + cross-check) for answers…</div>';
        return;
      }
      const armed = prefs.aiFallback && listAllPairs().length;
      const cands = state.candidates.map(c => `
        <div class="cand" data-key="${esc(norm(c.entry.q))}"><i>${Math.round(c.score * 100)}%</i>${esc(c.entry.q)}</div>`).join('');
      bodyEl.innerHTML = `
        <div class="empty">No answers for this category.${armed ? '' : '<br>Add a Gemini key in Controls.'}</div>
        ${armed ? '<div class="row2"><button class="btn primary" id="askNow">ask gemini</button></div>' : ''}
        ${cands ? '<div class="empty" style="padding:6px 12px">Closest indexed:</div>' : ''}
        ${cands}`;
      return;
    }
    const rows = visibleRows();
    if (!rows.length) {
      const c = state.constraint;
      bodyEl.innerHTML = '<div class="empty">Nothing valid here' + (c ? ' (constraint: ' + c.type + ' "' + c.value + '")' : '')
        + '.<br>Try Controls → ✨ Ask AI now.</div>';
      return;
    }
    bodyEl.innerHTML = rows.map(r => `
      <div class="row${r.used ? ' used' : ''} ${r.source === 'ai' ? 'ai' : 'db'}" data-text="${esc(r.text)}">
        <span class="score" style="background:${SCORE_COLOR[r.score] || '#666'}22;color:${SCORE_COLOR[r.score] || '#999'}">${r.score}</span>
        <span class="txt">${esc(r.text)}${r.source === 'ai' ? ' <span class="badge-ai">AI</span>' : ''}</span>
        <button class="btn sendbtn" data-send="${esc(r.text)}">⏎</button>
      </div>`).join('');
  }

  function renderControls() {
    host._controlsStable = true;
    const modelOpts = state.models.map(m => `<option value="${esc(m)}"></option>`).join('');
    const modelsHint = state.models.length ? state.models.length + ' models discoverable' : 'click "list" to discover models';
    const aiErrorClass = state.aiError ? 'bad' : (state.aiPing ? 'good' : '');
    const aiErrorText = state.aiError ? 'error: ' + esc(state.aiError) : (state.aiPing ? 'ping ' + esc(state.aiPing) : 'not tested');

    bodyEl.innerHTML = `
      <div class="sect">auto play</div>
      <div class="toggle" data-toggle="autofill">
        <span><span class="label">auto type</span><br><span class="hint">type the top unused answer when it's your turn</span></span>
        <span class="sw ${prefs.autofill ? 'on' : ''}"><i></i></span>
      </div>
      <div class="toggle${prefs.autofill ? '' : ' disabled'}" data-toggle="autoSend">
        <span><span class="label">also auto send</span><br><span class="hint">press Enter after typing (requires auto type)</span></span>
        <span class="sw ${prefs.autoSend ? 'on' : ''}"><i></i></span>
      </div>
      <div class="field"><small>send delay (ms)</small>
        <input type="text" id="delay" value="${Number(prefs.sendDelay) || 900}"></div>

      <div class="sect">ai fallback</div>
      <div class="toggle" data-toggle="aiFallback">
        <span><span class="label">ask ai on miss</span><br><span class="hint">use the providers below when the index has nothing</span></span>
        <span class="sw ${prefs.aiFallback ? 'on' : ''}"><i></i></span>
      </div>

      <div class="field" style="padding-top:6px">
        <small>paste a key — provider auto-detected (gemini · groq · openrouter · mistral). You can add as many as you want.</small>
        <div class="row2" style="padding:6px 0 0">
          <input type="password" id="newKey" placeholder="AIza… / gsk_… / sk-or-…" spellcheck="false" autocomplete="off">
          <button class="btn primary" data-act2="add-provider" style="flex:0 0 80px">add</button>
        </div>
        <small id="newKeyHint" style="margin-top:4px"></small>
      </div>

      <div class="field">
        <small>providers (${(prefs.providers || []).length} configured)</small>
        ${(prefs.providers || []).map((p, i) => `
          <div class="prov-row">
            <div class="prov-head">
              <span class="prov-name">${PROVIDERS[p.name] ? PROVIDERS[p.name].label : p.name}</span>
              <span class="prov-key">···${(p.key || '').slice(-6)}</span>
              <button class="btn-prov" data-act2="remove-provider" data-idx="${i}" title="remove">×</button>
            </div>
            <textarea data-prov-models="${i}" spellcheck="false" autocomplete="off"
              placeholder="comma-separated model names">${esc(p.models || '')}</textarea>
          </div>`).join('') || '<small style="color:#64757f">no providers yet — paste a key above</small>'}
      </div>

      <div class="field"><small>cross-validate — keep only answers ≥ this many per batch <span style="float:right">${modelsHint}</span></small>
        <input type="text" id="crossCheck" value="${prefs.crossCheck}"></div>
      <datalist id="modellist">${modelOpts}</datalist>
      <div class="row2">
        <button class="btn" data-act2="ping">ping</button>
        <button class="btn" data-act2="list">list</button>
        ${state.models[0] ? '<button class="btn primary" data-act2="use-top-model" title="Set the smartest model in the first provider">use top</button>' : ''}
      </div>
      <div class="field" style="font-size:10px;color:#7b8b97">
        <span class="pill ${aiErrorClass}">${esc(aiErrorText)}</span>
   ${state.models.length ? ' · ' + state.models.length + ' models' : ''}
      </div>
      <div class="toggle" data-toggle="autoAskWhenLow">
        <span><span class="label">auto-ask when low</span><br><span class="hint">trigger Gemini automatically when fewer than N answers are left</span></span>
        <span class="sw ${prefs.autoAskWhenLow ? 'on' : ''}"><i></i></span>
      </div>
      <div class="field"><small>low-answers threshold (1–30)</small>
        <input type="text" id="lowThreshold" value="${prefs.lowThreshold}"></div>

      <div class="sect">display</div>
      <div class="toggle" data-toggle="showUsed">
        <span><span class="label">show used</span><br><span class="hint">keep burned answers in the list, struck out</span></span>
        <span class="sw ${prefs.showUsed ? 'on' : ''}"><i></i></span>
      </div>
      <div class="toggle" data-toggle="hidePlankton">
        <span><span class="label">hide plankton</span><br><span class="hint">drop 10-point answers</span></span>
        <span class="sw ${prefs.hidePlankton ? 'on' : ''}"><i></i></span>
      </div>
      <div class="toggle" data-toggle="fuzzy">
        <span><span class="label">fuzzy match</span><br><span class="hint">approximate category matching</span></span>
        <span class="sw ${prefs.fuzzy ? 'on' : ''}"><i></i></span>
      </div>
      <div class="toggle" data-toggle="locked">
        <span><span class="label">lock position</span><br><span class="hint">disable dragging & the launcher toggle</span></span>
        <span class="sw ${prefs.locked ? 'on' : ''}"><i></i></span>
      </div>

      <div class="sect">page</div>
      <div class="toggle" data-toggle="adBlock">
        <span><span class="label">block floating ads</span><br><span class="hint">hide obvious ad selectors + high-z-index overlays</span></span>
        <span class="sw ${prefs.adBlock ? 'on' : ''}"><i></i></span>
      </div>

      <div class="sect">test a category</div>
      <div class="row2">
        <input type="text" id="testQ" placeholder="paste a category…" spellcheck="false">
      </div>

      <div class="sect">index + status</div>
      <div class="kv"><span>categories</span><span id="stat-categories">${indexStats().categories}</span></div>
      <div class="kv"><span>answers</span><span id="stat-answers">${indexStats().answers}</span></div>
      <div class="kv"><span>cache age</span><span id="stat-cache-age">${state.cacheAge}</span></div>
      <div class="kv"><span>phase</span><span id="stat-phase">${state.progress.phase}${state.progress.total ? ' ' + state.progress.done + '/' + state.progress.total : ''}</span></div>
      <div class="bar" id="stat-bar"><i style="width:${state.loading ? Math.min(100, Math.round(state.progress.done * 100 / Math.max(1, state.progress.total))) : state.progress.phase === 'done' ? 100 : 0}%"></i></div>
      <div class="kv"><span>feed</span><span class="${state.live ? 'good' : 'warn'}" style="color:${state.live ? '#4ad9a4' : '#f0b429'}">${state.live ? 'live · ' + (state.room || '?') : 'idle'}</span></div>
      <div class="kv"><span>last frame</span><span>${age(state.lastFrameAt)}</span></div>
      <div class="kv"><span>errors</span><span id="stat-errors">${state.errors}</span></div>
      <div class="kv"><span>fill hits / misses</span><span><span style="color:#4ad9a4">${state.fillHits}</span> / <span style="color:${state.fillMisses ? '#e5645f' : '#7b8b97'}">${state.fillMisses}</span></span></div>

      <div class="sect">actions</div>
      <div class="row2">
        <button class="btn" data-act2="rebuild">rebuild</button>
        <button class="btn" data-act2="reset-pos">reset pos</button>
      </div>
      <div class="row2">
        <button class="btn" data-act2="clear-cache">clear cache</button>
        <button class="btn" data-act2="copy-report">copy report</button>
      </div>

      <div class="sect">keys</div>
      <div class="kv"><span>menu</span><span>⌥K / ⌘⇧K</span></div>
      <div class="kv"><span>rebuild</span><span>⌥R</span></div>
      <div class="kv"><span>autoplay</span><span>⌥A</span></div>
      <div class="kv"><span>fill best</span><span>⌥.</span></div>
      <div class="kv"><span>toggle used</span><span>⌥,</span></div>
      <div class="kv"><span>fill Nth</span><span>⌥1 … ⌥9</span></div>`;
  }

  function renderControlsSoft() {
    host._controlsStable = true;
    const upd = (id, val) => { const el = root.getElementById(id); if (el) el.textContent = val; };
    upd('stat-categories', indexStats().categories);
    upd('stat-answers', indexStats().answers);
    upd('stat-cache-age', state.cacheAge);
    upd('stat-phase', state.progress.phase + (state.progress.total ? ' ' + state.progress.done + '/' + state.progress.total : ''));
    upd('stat-errors', state.errors);
    const bar = root.getElementById('stat-bar');
    if (bar && bar.firstElementChild) {
      bar.firstElementChild.style.width =
        (state.loading ? Math.min(100, Math.round(state.progress.done * 100 / Math.max(1, state.progress.total)))
                       : state.progress.phase === 'done' ? 100 : 0) + '%';
    }
  }

  function renderLog() {
    host._logStable = true;
    bodyEl.innerHTML = `
      <div class="sect">log (last ${logLines.length})</div>
      <div class="log" id="stat-log">${esc(logLines.join('\n')) || '—'}</div>
      <div class="sect">last frame</div>
      <div class="log" id="stat-frame">${esc(state.lastFrame) || '—'}</div>`;
    const el = root.getElementById('stat-log');
    if (el) el.scrollTop = el.scrollHeight;
  }

  function renderLogSoft() {
    if (!host) return;
    const el = root.getElementById('stat-log');
    if (!el) return;
    const fresh = esc(logLines.join('\n')) || '—';
    if (el.textContent !== fresh) {
      const wasAtBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 8;
      el.textContent = fresh;
      if (wasAtBottom) el.scrollTop = el.scrollHeight;
    }
    const f = root.getElementById('stat-frame');
    if (f) f.textContent = esc(state.lastFrame) || '—';
  }

  /* ============================================================ *
   * Keyboard shortcuts
   * ============================================================ */

  document.addEventListener('keydown', ev => {
    const inField = typing(true);
    if ((ev.altKey && ev.code === 'KeyK') || (ev.metaKey && ev.shiftKey && ev.code === 'KeyK')) {
      prefs.open = !prefs.open; savePrefs(); paint(); ev.preventDefault(); return;
    }
    if ((ev.altKey && ev.code === 'KeyR') || (ev.metaKey && ev.shiftKey && ev.code === 'KeyR')) {
      buildIndex(true); ev.preventDefault(); return;
    }
    if (inField) return;
    if (ev.altKey && ev.code === 'KeyA') {
      prefs.autofill = !prefs.autofill;
      if (!prefs.autofill) prefs.autoSend = false;
      savePrefs();
      log('auto type → ' + prefs.autofill); render();
      ev.preventDefault(); return;
    }
    if (ev.altKey && ev.code === 'Period') {
      const t = ranked().find(r => !r.used); if (t) fill(t.text, prefs.submitOnClick);
      ev.preventDefault(); return;
    }
    if (ev.altKey && ev.code === 'Comma') {
      prefs.showUsed = !prefs.showUsed; savePrefs(); render(); ev.preventDefault(); return;
    }
    if (ev.altKey && /^Digit[1-9]$/.test(ev.code)) {
      const row = visibleRows()[Number(ev.code.slice(5)) - 1];
      if (row) { fill(row.text, prefs.submitOnClick); ev.preventDefault(); }
    }
  }, true);

  /* ============================================================ *
   * Boot
   * ============================================================ */

  try { hookWS(); } catch (e) { warn('ws hook failed', e); }
  try { hookES(); } catch (e) { warn('es hook failed', e); }

  const boot = () => {
    try {
      mount();
      loadIndex();
      log('booted v' + VERSION);
      buildIndex(false);
    } catch (e) { warn('boot failed', e); }
  };
  const whenReady = () => {
    if (document.documentElement) boot();
    else requestAnimationFrame(whenReady);
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', whenReady, { once: true });
    setTimeout(() => { if (!state.mounted) whenReady(); }, 400);
  } else {
    whenReady();
  }
})();
