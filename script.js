/**
 * doc_comparator_browser_v1
 *
 * Dual-slot document browser for the Doc Comparator agent.
 * Calls Sirion v2/v3 APIs directly from the iframe (session cookie auth).
 *
 * PostMessage in (from agent):
 *   { type: "ui_component_render", payload: { slots, activeSlot, filters,
 *     initialTab, expandEntity, searchText } }
 *
 * PostMessage out (to agent):
 *   { type: "ui_component_user_message", message, llmMessage }  +  ui_component_close
 *   action values: "documents_selected" | "partial_selection"
 */

// ─── State ────────────────────────────────────────────────────────────────────
let parentOrigin = '*';
let _pendingReload = false;

const state = {
  slots: { base: null, deviation: null },
  activeSlot: 'base',

  tab: 'CDR',
  searchTerm: '',
  preFilters: null,

  entities: [],        // title-matched entities from API
  offset: 0,
  pageSize: 15,
  hasMore: false,      // from API's `next` boolean

  // Phase 2: continuous background doc-name scan
  docMatchEntities: [],  // entities found via doc name match
  scanning: false,
  scanAbort: null,
  scanProgress: { checked: 0, found: 0 },

  loading: false,
  uploading: false,
  searchTimer: null,

  // Generation counter — incremented on every intentional new load.
  // In-flight requests from a previous generation discard their results
  // so a slow DOMContentLoaded loadEntities can never overwrite a faster
  // handleExpandEntity result that started after it.
  loadSeq: 0,
};

// ─── Init ─────────────────────────────────────────────────────────────────────
function applyPayload(payload) {
  console.log('[DocBrowser] applyPayload:', JSON.stringify(payload).substring(0, 300));

  // Cancel the DOMContentLoaded safety-net timer — we have a real payload now
  if (state._domReadyTimer) {
    clearTimeout(state._domReadyTimer);
    state._domReadyTimer = null;
  }

  const { slots, activeSlot, initialTab, expandEntity, searchText, pendingSearchHint } = payload || {};

  // If CDR tab is hidden (unavailable tenant), never switch back to CDR
  const cdrTabHidden = document.getElementById('tabCdr')?.style.display === 'none';
  const requestedTab = (initialTab === 'CO' || cdrTabHidden) ? 'CO' : 'CDR';
  const tabChanged   = requestedTab !== state.tab;

  if (slots) {
    state.slots.base      = slots.base      || null;
    state.slots.deviation = slots.deviation || null;
  }
  state.activeSlot = activeSlot || (state.slots.base ? 'deviation' : 'base');
  state.pendingSearchHint = pendingSearchHint || null;

  if (tabChanged) {
    state.tab = requestedTab;
  }

  renderSlots();
  renderTabs();

  // Cancel any running scan when new payload arrives
  cancelDocScan();

  if (payload.triggerUpload) {
    state.activeSlot = payload.triggerUpload || state.activeSlot;
    renderSlots();
    switchTab('UPLOAD');
    return;
  }

  if (expandEntity) {
    const searchEl = document.getElementById('searchInput');
    if (searchEl) searchEl.value = expandEntity;
    state.searchTerm = expandEntity;
    handleExpandEntity(expandEntity, searchText || null);
    return;
  }

  if (searchText) {
    const searchEl = document.getElementById('searchInput');
    if (searchEl) searchEl.value = searchText;
    state.searchTerm = searchText;
    loadEntities(true);
    if (state.pendingSearchHint) {
      setTimeout(() => showSearchHintChip(), 100);
    }
    return;
  }

  // No expandEntity or searchText — load the default unfiltered list
  loadEntities(true);
  if (state.pendingSearchHint) {
    setTimeout(() => showSearchHintChip(), 100);
  }
}

// ─── Tab switching ────────────────────────────────────────────────────────────
function switchTab(tab) {
  state.tab = tab;
  renderTabs();
  const isUpload = tab === 'UPLOAD';
  document.getElementById('searchInput').style.display = isUpload ? 'none' : '';
  document.getElementById('uploadZone').classList.toggle('hidden', !isUpload);
  document.getElementById('entityList').classList.toggle('hidden', isUpload);
  document.getElementById('paginationBar').classList.toggle('hidden', isUpload);
  updateSearchPlaceholder();
  if (!isUpload) {
    cancelDocScan();
    loadEntities(true);
  } else {
    setUploadIdle();
  }
}

function updateSearchPlaceholder() {
  const el = document.getElementById('searchInput');
  if (!el) return;
  if (state.tab === 'CDR') {
    el.placeholder = 'Search CDRs by name, ID or document…';
  } else if (state.tab === 'CO') {
    el.placeholder = 'Search contracts by name, ID or document…';
  }
}

function setUploadIdle() {
  document.getElementById('uploadDropArea').classList.remove('hidden', 'uploading');
  document.getElementById('uploadProgress').classList.add('hidden');
  document.getElementById('uploadError').classList.add('hidden');
}

function setUploadUploading(fileName) {
  document.getElementById('uploadDropArea').classList.add('hidden');
  document.getElementById('uploadProgress').classList.remove('hidden');
  document.getElementById('uploadProgressText').textContent = `Uploading ${fileName}…`;
  document.getElementById('uploadError').classList.add('hidden');
}

function setUploadError(msg) {
  document.getElementById('uploadDropArea').classList.remove('hidden');
  document.getElementById('uploadProgress').classList.add('hidden');
  document.getElementById('uploadError').classList.remove('hidden');
  document.getElementById('uploadErrorText').textContent = msg + '  ';
}

// ─── IndexedDB blob cache (for redline) ──────────────────────────────────────
function cacheDocBlob(drsKey, file) {
  try {
    const req = indexedDB.open('SirionDocComparator', 1);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains('docBlobs')) db.createObjectStore('docBlobs');
    };
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction('docBlobs', 'readwrite');
      tx.objectStore('docBlobs').put(file, drsKey);
    };
  } catch (e) {
    console.warn('[DocBrowser] IndexedDB cache failed:', e);
  }
}

// ─── File upload ──────────────────────────────────────────────────────────────
async function handleFileUpload(file) {
  if (!file || state.uploading) return;
  document.getElementById('fileInput').value = '';
  const slot = state.activeSlot;
  state.uploading = true;
  setUploadUploading(file.name);

  try {
    const fd = new FormData();
    fd.append('file', file, file.name);
    const resp = await fetch('/b2bapi/v3/documents/upload', {
      method: 'POST',
      body: fd,
      credentials: 'include',
    });
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      throw new Error(`HTTP ${resp.status}${errText ? ': ' + errText.substring(0, 80) : ''}`);
    }
    const data = await resp.json();
    const drsKey = data?.data?.key;
    if (!drsKey) throw new Error('Upload succeeded but no DRS key was returned.');

    state.slots[slot] = {
      source: 'uploaded',
      documentName: file.name,
      drsKey,
      locked: true,
    };
    cacheDocBlob(drsKey, file);
    state.uploading = false;
    renderSlots();

    const other = slot === 'base' ? 'deviation' : 'base';
    if (!state.slots[other]) state.activeSlot = other;
    switchTab('CDR');
  } catch (err) {
    state.uploading = false;
    setUploadError(err.message || 'Upload failed.');
  }
}

// ─── Expand entity by ID (from agent payload) ─────────────────────────────────
// docFilter: optional doc name to pre-filter within the expanded entity (from orchestrator searchText)
async function handleExpandEntity(entityId, docFilter) {
  console.log('[DocBrowser] handleExpandEntity:', entityId);

  if (entityId.toUpperCase().startsWith('CO') && !entityId.toUpperCase().startsWith('CDR')) {
    state.tab = 'CO';
    renderTabs();
  } else if (entityId.toUpperCase().startsWith('CDR')) {
    state.tab = 'CDR';
    renderTabs();
  }

  // Claim this generation — any in-flight loadEntities will see mySeq !== state.loadSeq
  // and discard its results, preventing the DOMContentLoaded unfiltered load from overwriting us.
  const mySeq = ++state.loadSeq;
  state.loading = true;
  showLoading(true);

  try {
    const [targetEntityDirect, listData] = await Promise.all([
      fetchEntityById(entityId).catch(() => null),
      fetchEntities(true).catch(() => null),
    ]);

    if (mySeq !== state.loadSeq) return;  // something newer started

    let listEntities = [];
    if (listData) {
      const rows  = listData.data || listData?.body?.data || (Array.isArray(listData) ? listData : []);
      state.hasMore = listData.next === true;
      listEntities = rows.map(row => buildEntityFromRow(row));
    }

    // If direct GET failed, try finding it in the filtered list or scan pages as fallback
    let targetEntity = targetEntityDirect;
    if (!targetEntity) {
      const inList = listEntities.find(e => e.id === entityId.toUpperCase() || e.id === entityId);
      if (inList) {
        targetEntity = inList;
      } else {
        // Neither direct GET nor filtered list found it — scan pages (handles 500s and pagination gaps)
        targetEntity = await findEntityInPages(entityId).catch(() => null);
        if (mySeq !== state.loadSeq) return;
      }
    }

    if (targetEntity) {
      targetEntity.highlighted = true;
      if (docFilter) targetEntity.docFilter = docFilter;
      await expandEntityDocs(targetEntity, false);
      if (mySeq !== state.loadSeq) return;
      const remaining = listEntities.filter(e => e.id !== targetEntity.id);
      state.entities = [targetEntity, ...remaining];
      state.offset   = listEntities.length || 1;
    } else if (listEntities.length > 0) {
      state.entities = listEntities;
      state.offset   = listEntities.length;
    } else {
      state.entities = [];
      state.offset   = 0;
      state.hasMore  = false;
    }
  } finally {
    if (mySeq === state.loadSeq) {
      state.loading = false;
      showLoading(false);
      renderEntityList();
    }
  }
}

// postMessage listener
window.addEventListener('message', (e) => {
  console.log('[DocBrowser] postMessage:', e.data?.type);
  if (e.data?.type === 'ui_component_render') {
    parentOrigin = e.origin || '*';
    applyPayload(e.data.payload || e.data.data || {});
  }
});

// ─── API ──────────────────────────────────────────────────────────────────────
async function fetchEntities(reset, signal) {
  const offset = reset ? 0 : state.offset;
  const term   = state.searchTerm.trim();
  const url = state.tab === 'CDR'
    ? '/b2bapi/v3/contract-draft-requests/search'
    : '/b2bapi/v2/contracts/search';

  // Progressive limit reduction on 504: try pageSize → 10 → 5
  const limits = [state.pageSize];
  if (state.pageSize > 10) limits.push(10);
  if (state.pageSize > 5)  limits.push(5);

  for (let li = 0; li < limits.length; li++) {
    const limit = limits[li];
    const body = { filters: [], offset, limit };
    if (term) {
      body.filters = [{ apiName: state.tab === 'CDR' ? 'title' : 'name', value: term, negate: false }];
    }

    // #region agent log
    console.log('[DocBrowser] fetchEntities:', url, JSON.stringify(body), li > 0 ? '(retry limit=' + limit + ')' : '');
    // #endregion

    for (let attempt = 0; attempt < 2; attempt++) {
      const fetchOpts = {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        credentials: 'include',
      };

      // Hard per-attempt timeout — without this, a hanging backend (no 504, just silence)
      // freezes the entire UI forever since fetch() has no built-in timeout.
      const ac = new AbortController();
      const FETCH_TIMEOUT_MS = 15000;
      const timeoutId = setTimeout(() => ac.abort(), FETCH_TIMEOUT_MS);
      if (signal) signal.addEventListener('abort', () => ac.abort(), { once: true });
      fetchOpts.signal = ac.signal;

      let resp;
      try {
        resp = await fetch(url, fetchOpts);
        clearTimeout(timeoutId);
      } catch (networkErr) {
        clearTimeout(timeoutId);
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        // Treat timeout (AbortError from our own controller) as a 504-equivalent
        const isTimeout = networkErr.name === 'AbortError';
        if (isTimeout || attempt === 0) {
          // #region agent log
          console.log('[DocBrowser] fetchEntities ' + (isTimeout ? 'timeout' : 'network error') + ', retrying in 3s:', networkErr.message);
          // #endregion
          await new Promise(r => setTimeout(r, 3000));
          if (isTimeout && li < limits.length - 1) break; // try smaller limit immediately
          continue;
        }
        throw new Error(`Network error calling ${url}: ${networkErr.message}`);
      }

      if (resp.status === 504 && (attempt === 0 || li < limits.length - 1)) {
        // #region agent log
        console.log('[DocBrowser] fetchEntities 504 — attempt=' + attempt + ' limit=' + limit + ' nextLimit=' + (limits[li + 1] || 'none'));
        // #endregion
        await new Promise(r => setTimeout(r, 2000 * (attempt + 1)));
        if (attempt > 0) break; // move to next (smaller) limit
        continue;
      }

      if (!resp.ok) {
        const errBody = await resp.text().catch(() => '');
        throw new Error(`HTTP ${resp.status} from ${url}. ${errBody.substring(0, 120)}`);
      }
      return resp.json();
    }
  }

  throw new Error(`All retries exhausted for ${url} (504 Gateway Timeout — backend may be overloaded)`);
}

async function fetchDocs(entityId, signal, entityType) {
  const type = entityType || state.tab;
  const url = type === 'CDR'
    ? `/b2bapi/v2/contract-draft-requests/${entityId}/documents/data`
    : `/b2bapi/v2/contracts/${entityId}/documents/data`;

  const ac = new AbortController();
  const DOC_TIMEOUT_MS = 15000;
  const tid = setTimeout(() => ac.abort(), DOC_TIMEOUT_MS);
  if (signal) signal.addEventListener('abort', () => ac.abort(), { once: true });

  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filters: [], offset: 0, limit: 100 }),
      credentials: 'include',
      signal: ac.signal,
    });
    clearTimeout(tid);
    if (!resp.ok) throw new Error(`Doc listing returned HTTP ${resp.status}`);
    return resp.json();
  } catch (e) {
    clearTimeout(tid);
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (e.name === 'AbortError') throw new Error('Document listing timed out — server may be slow');
    throw e;
  }
}

// ─── Direct entity fetch by ID ────────────────────────────────────────────────
async function fetchEntityById(entityId) {
  const isCDR = entityId.toUpperCase().startsWith('CDR') || (!entityId.toUpperCase().startsWith('CO'));
  const url = isCDR
    ? `/b2bapi/v2/contract-draft-requests/${entityId}`
    : `/b2bapi/v2/contracts/${entityId}`;
  try {
    const ac = new AbortController();
    const tid = setTimeout(() => ac.abort(), 10000);
    const resp = await fetch(url, { credentials: 'include', signal: ac.signal });
    clearTimeout(tid);
    if (!resp.ok) return null;
    const json = await resp.json();
    const row  = json.data && typeof json.data === 'object' ? json.data : json;
    const rawId   = row.id   || entityId;
    const rawName = row.title || row.name || row.contractNumber || row.sourceNameTitle || row.agreementNumber || '';
    const status  = row.status || row.documentStatus || row.state || '';
    return {
      id:         parseCompound(rawId) || entityId,
      name:       parseCompound(rawName),
      status:     parseCompound(status),
      s_uuid:     row.s_uuid || null,
      entityType: isCDR ? 'CDR' : 'CO',
      expanded:   false,
      docsLoaded: false,
      docs:       [],
      docsError:  null,
    };
  } catch { return null; }
}

// ─── ID detection ─────────────────────────────────────────────────────────────
function detectEntityId(term) {
  if (!term) return null;
  const t = term.trim().toUpperCase();
  if (/^CDR\d+$/.test(t)) return t;
  if (/^CO\d+$/.test(t))  return t;
  if (/^\d+$/.test(t)) return (state.tab === 'CDR' ? 'CDR' : 'CO') + t;
  return null;
}

// ─── Compound query detection ─────────────────────────────────────────────────
// Handles: "xyz doc in CDR27593", "CDR27577 assembly agreement", "NDA template CO711977"
// Returns { entityId, docTerm } when both an ID and a doc name are present; else null.
function detectCompoundQuery(term) {
  if (!term) return null;
  const t = term.trim();
  // Look for a CDR or CO ID anywhere in the string
  const idMatch = t.match(/\b(CDR\d+|CO\d+)\b/i);
  if (!idMatch) return null;
  const entityId = idMatch[1].toUpperCase();
  // Remove the ID and surrounding prepositions/filler to get the doc term
  const docTerm = t
    .replace(idMatch[0], '')
    .replace(/\b(in|from|of|at|on|within|inside)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!docTerm) return null; // pure ID — let detectEntityId handle it
  return { entityId, docTerm };
}

// ─── Entity row builder helper ────────────────────────────────────────────────
function buildEntityFromRow(row) {
  const rawId   = row.id   || '';
  const rawName = row.title || row.name || row.contractNumber || row.sourceNameTitle || row.agreementNumber || '';
  const status  = row.status || row.documentStatus || row.state || '';
  return {
    id:         parseCompound(rawId),
    name:       parseCompound(rawName),
    status:     parseCompound(status),
    s_uuid:     row.s_uuid || null,
    entityType: state.tab,   // stamp the tab this entity belongs to at creation time
    expanded:   false,
    docsLoaded: false,
    docs:       [],
    docsError:  null,
    docCount:   undefined,
  };
}

// ─── Entity loading ───────────────────────────────────────────────────────────
async function loadEntities(reset) {
  if (state.loading) {
    _pendingReload = true;
    return;
  }

  if (reset) { cancelDocScan(); cancelBgDocCounts(); }
  state.loading = true;
  const mySeq = ++state.loadSeq;  // claim this generation

  try {
    if (reset) {
      state.entities = [];
      state.docMatchEntities = [];
      state.offset   = 0;
      state.hasMore  = false;
      state.scanProgress = { checked: 0, found: 0 };
      showLoading(true);
    }

    // Pure ID shortcut (e.g. "CDR27593", "27593")
    const entityId = reset ? detectEntityId(state.searchTerm) : null;
    if (entityId) {
      let single = await fetchEntityById(entityId);
      // v2 GET returns 500 for some CDRs — fall back to scanning CDR pages client-side
      if (!single) {
        single = await findEntityInPages(entityId);
      }
      if (mySeq !== state.loadSeq) return;  // superseded
      if (single) {
        state.entities  = [single];
        state.offset    = 1;
        state.hasMore   = false;
        renderEntityList();
        backgroundFetchDocCounts([single]);
        return;
      }
      // ID not found at all — show empty state (will fall through to finally)
    }

    // Compound query: entity ID + doc name (e.g. "assembly agreement CDR27577")
    const compound = reset && !entityId ? detectCompoundQuery(state.searchTerm) : null;
    if (compound) {
      let single = await fetchEntityById(compound.entityId);
      if (!single) single = await findEntityInPages(compound.entityId);
      if (mySeq !== state.loadSeq) return;  // superseded
      if (single) {
        single.expanded = true;
        await expandEntityDocs(single, false);
        single.docFilter = compound.docTerm;
        if (mySeq !== state.loadSeq) return;  // superseded
        state.entities   = [single];
        state.offset     = 1;
        state.hasMore    = false;
        renderEntityList();
        return;
      }
    }

    const data  = await fetchEntities(reset);
    if (mySeq !== state.loadSeq) return;  // superseded by handleExpandEntity or new search

    const rows  = data.data || data?.body?.data || (Array.isArray(data) ? data : []);
    state.hasMore = data.next === true;
    console.log('[DocBrowser] parsed rows:', rows.length, 'hasMore:', state.hasMore);

    const newEntities = rows.map(buildEntityFromRow);

    if (reset) {
      state.entities = newEntities;
    } else {
      state.entities.push(...newEntities);
    }
    state.offset += rows.length;

    renderEntityList();
    backgroundFetchDocCounts(newEntities);

  } catch (err) {
    if (mySeq !== state.loadSeq) return;  // superseded
    console.error('[DocBrowser] loadEntities error:', err.message, err.stack);
    const is504 = err.message.includes('504') || err.message.includes('Gateway');
    const label = state.tab === 'CDR' ? 'CDRs' : 'Contracts';
    const msg = is504
      ? `The server is responding slowly. <button class="retry-link" id="retryBtn">Retry</button>`
      : `Failed to load ${label}: <em>${err.message}</em> &nbsp;<button class="retry-link" id="retryBtn">Retry</button>`;
    showError(msg);
    const retryBtn = document.getElementById('retryBtn');
    if (retryBtn) retryBtn.onclick = () => loadEntities(true);
  } finally {
    state.loading = false;
    showLoading(false);

    // Start doc-name scan even if the title search 504'd — the scan uses
    // its own fetch calls so a transient title-search failure shouldn't block it.
    if (reset && mySeq === state.loadSeq && state.searchTerm.trim() && !detectEntityId(state.searchTerm)) {
      startDocScan(state.searchTerm.trim());
    }

    if (mySeq === state.loadSeq) renderEntityList();
    if (_pendingReload) {
      _pendingReload = false;
      loadEntities(true);
    }
  }
}

// Fallback for CDR ID search when v2 GET returns 500
async function findEntityInPages(entityId) {
  const searchUrl = state.tab === 'CDR'
    ? '/b2bapi/v3/contract-draft-requests/search'
    : '/b2bapi/v2/contracts/search';
  const targetId = entityId.toUpperCase();

  for (let page = 0; page < 3; page++) {
    try {
      const resp = await fetch(searchUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filters: [], offset: page * 15, limit: 15 }),
        credentials: 'include',
      });
      if (!resp.ok) break;
      const json = await resp.json();
      const rows = json.data || [];
      for (const row of rows) {
        const rowId = parseCompound(row.id || '');
        if (rowId.toUpperCase() === targetId) {
          return buildEntityFromRow(row);
        }
      }
      if (json.next !== true) break;
    } catch { break; }
  }
  return null;
}

// ─── Document loading ─────────────────────────────────────────────────────────
async function expandEntityDocs(entity, rerender = true) {
  if (entity.docsLoaded) {
    entity.expanded = !entity.expanded;
    if (rerender) renderEntityList();
    return;
  }

  entity.expanded   = true;
  entity.docsLoaded = false;
  entity.docsError  = null;
  if (rerender) renderEntityList();

  try {
    const data = await fetchDocs(entity.id, null, entity.entityType);
    const flat = data.data || data?.body?.data || data.entity || (Array.isArray(data) ? data : []);
    entity.docs = groupByCluster(flat, entity.id);
    entity.docsLoaded = true;
    entity.docCount = entity.docs.reduce((sum, g) => sum + g.versions.length, 0);
  } catch (err) {
    console.error('[DocBrowser] fetchDocs error:', err.message);
    entity.docsError  = err.message;
    entity.docsLoaded = true;
  }
  if (rerender) renderEntityList();
}

// ─── Background doc count fetching ───────────────────────────────────────────
let _bgDocCountAbort = null;

function cancelBgDocCounts() {
  if (_bgDocCountAbort) {
    _bgDocCountAbort.abort();
    _bgDocCountAbort = null;
  }
}

async function backgroundFetchDocCounts(entities) {
  cancelBgDocCounts();
  const abort = new AbortController();
  _bgDocCountAbort = abort;

  const toFetch = entities.slice(0, 8).filter(e => e.docCount === undefined && !e.docsLoaded);
  if (toFetch.length === 0) return;

  const results = await Promise.allSettled(toFetch.map(async entity => {
    if (abort.signal.aborted) return;
    const data = await fetchDocs(entity.id, abort.signal, entity.entityType);
    if (abort.signal.aborted) return;
    const flat = data.data || [];
    let count = 0;
    for (const rec of flat) {
      const items = rec.records || [rec];
      count += items.filter(d => d && (d.id || d.fileId)).length;
    }
    entity.docCount = count;
  }));

  if (abort.signal.aborted) return;

  for (const entity of toFetch) {
    if (entity.docCount === undefined) entity.docCount = 0;
    const badge = document.querySelector(`.entity-row[data-id="${CSS.escape(entity.id)}"] .doc-count-badge`);
    if (badge) {
      const c = entity.docCount;
      badge.textContent = c === 0 ? 'No docs' : `${c} doc${c === 1 ? '' : 's'}`;
      badge.classList.toggle('no-docs', c === 0);
      badge.classList.remove('hidden');
    }
  }
}

// ─── Doc-name scan (Phase 2 search) ──────────────────────────────────────────
// Fuse.js options for single-string doc name matching
const FUSE_OPTS = { threshold: 0.4, ignoreLocation: true, includeScore: true };

function matchDocName(name, term) {
  if (!name || !term) return false;
  const n = name.toLowerCase(), t = term.toLowerCase().trim();

  // Fast path: strict substring
  if (n.includes(t)) return true;

  // Token path: all words in term present individually (handles "agreement assembly")
  const tokens = t.split(/\s+/).filter(Boolean);
  if (tokens.length > 1 && tokens.every(tok => n.includes(tok))) return true;

  // Fuzzy path via Fuse.js (handles typos, abbreviations)
  if (window.Fuse) {
    const fuse = new window.Fuse([name], FUSE_OPTS);
    return fuse.search(term).length > 0;
  }
  return false;
}

function cancelDocScan() {
  if (state.scanAbort) {
    state.scanAbort.abort();
    state.scanAbort = null;
  }
  state.scanning = false;
  state.docMatchEntities = [];
  state.scanProgress = { checked: 0, found: 0, skipped: 0 };
}

async function startDocScan(term) {
  const abort = new AbortController();
  state.scanAbort = abort;
  state.scanning = true;
  state.scanProgress = { checked: 0, found: 0, skipped: 0 };
  state.docMatchEntities = [];
  renderEntityList();

  try {
    await scanDocNamesForEntities(term, abort.signal);
  } catch (e) {
    // AbortError is expected when search term changes
  } finally {
    if (!abort.signal.aborted) {
      state.scanning = false;
      state.scanAbort = null;
      renderEntityList();
    }
  }
}

// Fetch with timeout and retry on 504
async function fetchWithRetry(url, opts, { maxRetries = 2, timeoutMs = 20000, signal } = {}) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const ac = new AbortController();
    if (signal) signal.addEventListener('abort', () => ac.abort(), { once: true });
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const resp = await fetch(url, { ...opts, signal: ac.signal });
      clearTimeout(timer);
      if (resp.status === 504 && attempt < maxRetries) {
        // #region agent log
        console.log('[DocBrowser][SCAN] 504 on ' + url + ' attempt=' + attempt + ' — retrying in ' + (2000 * (attempt + 1)) + 'ms');
        // #endregion
        await new Promise(r => setTimeout(r, 2000 * (attempt + 1)));
        continue;
      }
      return resp;
    } catch (e) {
      clearTimeout(timer);
      if (e.name === 'AbortError' && signal?.aborted) throw e;
      if (attempt >= maxRetries) throw e;
      // #region agent log
      console.log('[DocBrowser][SCAN] fetch error ' + url + ' attempt=' + attempt + ' err=' + e.message + ' — retrying');
      // #endregion
      await new Promise(r => setTimeout(r, 2000 * (attempt + 1)));
    }
  }
}

async function scanDocNamesForEntities(term, signal) {
  const searchUrl = state.tab === 'CDR'
    ? '/b2bapi/v3/contract-draft-requests/search'
    : '/b2bapi/v2/contracts/search';
  const DOC_TIMEOUT_MS = 10000;
  const MAX_WAVES = 3;
  let pageOffset = 0;
  const PAGE_SIZE = 15;
  let lastRenderTime = 0;

  console.log('[DocBrowser][SCAN] START term=' + JSON.stringify(term) + ' tab=' + state.tab);

  const fetchDocsForScan = async (entityId) => {
    const ac = new AbortController();
    if (signal) signal.addEventListener('abort', () => ac.abort(), { once: true });
    const timer = setTimeout(() => ac.abort(), DOC_TIMEOUT_MS);
    try {
      const url = state.tab === 'CDR'
        ? `/b2bapi/v2/contract-draft-requests/${entityId}/documents/data`
        : `/b2bapi/v2/contracts/${entityId}/documents/data`;
      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filters: [], offset: 0, limit: 100 }),
        credentials: 'include',
        signal: ac.signal,
      });
      clearTimeout(timer);
      if (!resp.ok) return { entityId, ok: false };
      const data = await resp.json();
      return { entityId, ok: true, data: data.data || [] };
    } catch (e) {
      clearTimeout(timer);
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      return { entityId, ok: false };
    }
  };

  while (true) {
    if (signal.aborted) return;

    let resp;
    try {
      resp = await fetchWithRetry(searchUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filters: [], offset: pageOffset, limit: PAGE_SIZE }),
        credentials: 'include',
      }, { signal, timeoutMs: 15000 });
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      console.log('[DocBrowser][SCAN] page fetch FAILED: ' + e.message);
      return;
    }
    if (!resp.ok) return;
    let json;
    try { json = await resp.json(); } catch { return; }
    const rows = json.data || [];
    if (rows.length === 0) return;

    const existingIds = new Set(state.entities.map(e => e.id));
    const alreadyDocMatched = new Set(state.docMatchEntities.map(e => e.id));
    const candidates = rows.filter(row => {
      const id = parseCompound(row.id || '');
      return id && !existingIds.has(id) && !alreadyDocMatched.has(id);
    });
    const rowMap = {};
    for (const row of candidates) rowMap[parseCompound(row.id || '')] = row;

    // Fire ALL candidates in parallel, retry failures in waves
    let pending = candidates.map(row => parseCompound(row.id || ''));
    let waveNum = 0;
    let newFound = false;

    while (pending.length > 0 && waveNum < MAX_WAVES) {
      if (signal.aborted) return;
      waveNum++;

      const results = await Promise.all(pending.map(id => fetchDocsForScan(id)));
      if (signal.aborted) return;

      const succeeded = results.filter(r => r.ok);
      const failed = results.filter(r => !r.ok);

      console.log('[DocBrowser][SCAN] page=' + pageOffset + ' wave=' + waveNum +
        ' parallel=' + pending.length + ' ok=' + succeeded.length + ' fail=' + failed.length);

      for (const r of succeeded) {
        const groups = groupByCluster(r.data, r.entityId);
        const matchingClusterIds = new Set();
        for (const g of groups) {
          if (matchDocName(g.baseName, term) || g.versions.some(v => matchDocName(v.name, term))) {
            matchingClusterIds.add(g.clusterId);
          }
        }
        if (matchingClusterIds.size > 0) {
          const row = rowMap[r.entityId];
          const rawName = row.title || row.name || row.contractNumber || row.sourceNameTitle || '';
          const status  = row.status || row.state || '';
          state.docMatchEntities.push({
            id: r.entityId,
            name: parseCompound(rawName),
            status: parseCompound(status),
            s_uuid: row.s_uuid || null,
            entityType: state.tab,
            expanded: true,
            docsLoaded: true,
            docs: groups,
            docsError: null,
            docCount: groups.reduce((s, g) => s + g.versions.length, 0),
            isDocMatch: true,
            docMatchIds: matchingClusterIds,
          });
          newFound = true;
        }
      }

      state.scanProgress.checked += succeeded.length;
      state.scanProgress.found = state.docMatchEntities.length;

      const now = Date.now();
      if (newFound || now - lastRenderTime > 400) {
        renderEntityList();
        lastRenderTime = now;
        newFound = false;
      }

      pending = failed.map(r => r.entityId);

      if (pending.length > 0 && waveNum < MAX_WAVES) {
        await new Promise(r => setTimeout(r, 1000));
      }
    }

    // After all waves, count any remaining as skipped
    if (pending.length > 0) {
      state.scanProgress.skipped = (state.scanProgress.skipped || 0) + pending.length;
      state.scanProgress.checked += pending.length;
      console.log('[DocBrowser][SCAN] ' + pending.length + ' still failed after ' + MAX_WAVES + ' waves: ' + pending.join(', '));
    }

    // Count already-seen entities (from title search) as checked too
    state.scanProgress.checked += (rows.length - candidates.length);
    state.scanProgress.found = state.docMatchEntities.length;
    renderEntityList();

    pageOffset += PAGE_SIZE;

    if (json.next !== true) {
      console.log('[DocBrowser][SCAN] complete. checked=' + state.scanProgress.checked +
        ' found=' + state.scanProgress.found + ' skipped=' + (state.scanProgress.skipped || 0));
      return;
    }

    await new Promise(r => setTimeout(r, 50));
  }
}

// ─── Version grouping via clusterId ──────────────────────────────────────────
function groupByCluster(flatDocs, entityId) {
  const groups = {};

  for (const rec of flatDocs) {
    const items = rec.records ? rec.records : [rec];
    for (const doc of items) {
      if (!doc || typeof doc !== 'object') continue;

      const fileId    = doc.id || doc.fileId || doc.documentFileId;
      if (!fileId) continue;

      const name      = doc.name || doc.documentName || doc.fileName || '';
      const ext       = doc.extension || '';
      const clusterId = doc.clusterId || `single_${fileId}`;
      const versionNo = doc['versionNo.'] || doc.versionNo || doc.version || null;
      const isHead    = doc.isClusterHead === true || doc.isClusterHead === 'true';
      const status    = doc.documentStatus || doc.status || '';
      const uploadedOn = doc.uploadedOn || '';
      const dlLink    = doc.documentDownloadLink || '';

      if (!groups[clusterId]) {
        groups[clusterId] = {
          clusterId,
          baseName: stripVersionSuffix(name),
          extension: ext,
          versions: [],
        };
      }

      groups[clusterId].versions.push({
        fileId: String(fileId),
        name,
        extension: ext,
        versionLabel: versionNo || 'V1',
        isHead,
        status,
        uploadedOn,
        downloadLink: dlLink,
        entityId,
        entityType: state.tab,
      });
    }
  }

  for (const g of Object.values(groups)) {
    g.versions.sort((a, b) => {
      if (a.isHead && !b.isHead) return -1;
      if (!a.isHead && b.isHead) return 1;
      return compareVersionLabels(b.versionLabel, a.versionLabel);
    });
    g.versionCount = g.versions.length;
    if (!g.versions.some(v => v.isHead)) g.versions[0].isHead = true;
  }

  return Object.values(groups);
}

function stripVersionSuffix(name) {
  return name.replace(/[\s._-]*(v|ver|version|rev)[\s._-]*\d+(\.\d+)*\s*$/i, '').trim() || name;
}

function compareVersionLabels(a, b) {
  const parse = s => (s || '').replace(/[^0-9.]/g, '').split('.').map(Number);
  const pa = parse(a), pb = parse(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d;
  }
  return 0;
}

function parseCompound(val) {
  if (val == null) return '';
  if (typeof val === 'boolean' || typeof val === 'number') return String(val);
  if (typeof val === 'string') {
    return val.includes(':;') ? val.split(':;')[0] : val;
  }
  if (Array.isArray(val)) {
    const first = val[0];
    if (!first) return '';
    return typeof first === 'string' ? first : String(first.name || first.label || first.id || '');
  }
  if (typeof val === 'object') {
    return String(val.name || val.label || val.value || val.id || '');
  }
  return '';
}

// ─── Rendering ────────────────────────────────────────────────────────────────
function renderSlots() {
  for (const slot of ['base', 'deviation']) {
    const sel    = state.slots[slot];
    const card   = document.getElementById(slot === 'base' ? 'slotBase' : 'slotDeviation');
    const nameEl = document.getElementById(slot === 'base' ? 'slotBaseName' : 'slotDeviationName');
    const metaEl = document.getElementById(slot === 'base' ? 'slotBaseMeta' : 'slotDeviationMeta');
    const clearBtn = document.getElementById(slot === 'base' ? 'slotBaseClear' : 'slotDeviationClear');
    const lockEl = document.getElementById(slot === 'base' ? 'slotBaseLock' : 'slotDeviationLock');

    card.classList.remove('active-base', 'active-deviation', 'filled-base', 'filled-deviation');
    if (state.activeSlot === slot) {
      card.classList.add(`active-${slot}`);
    } else if (sel) {
      card.classList.add(`filled-${slot}`);
    }

    if (sel) {
      nameEl.textContent = sel.documentName || sel.name || `fileId ${sel.fileId}`;
      nameEl.classList.remove('empty');
      const version = sel.versionLabel ? ` · ${sel.versionLabel}` : '';
      metaEl.textContent = `${sel.entityId || ''}${version}`;
      if (sel.locked) {
        clearBtn.classList.add('hidden');
        lockEl.classList.remove('hidden');
      } else {
        clearBtn.classList.remove('hidden');
        lockEl.classList.add('hidden');
      }
    } else {
      nameEl.textContent = 'Not selected';
      nameEl.classList.add('empty');
      metaEl.textContent = '';
      clearBtn.classList.add('hidden');
      lockEl.classList.add('hidden');
    }
  }

  const both = state.slots.base && state.slots.deviation;
  document.getElementById('compareBtn').classList.toggle('disabled', !both);
  const either = state.slots.base || state.slots.deviation;
  document.getElementById('swapBtn').disabled = !either;
}

function renderTabs() {
  document.getElementById('tabCdr').classList.toggle('active',    state.tab === 'CDR');
  document.getElementById('tabCo').classList.toggle('active',     state.tab === 'CO');
  document.getElementById('tabUpload').classList.toggle('active', state.tab === 'UPLOAD');
}

function showLoading(on) {
  const loadEl = document.getElementById('loadingMsg');
  if (!loadEl) return;
  loadEl.classList.toggle('hidden', !on);
  if (on) {
    const entityList = document.getElementById('entityList');
    if (entityList) {
      entityList.innerHTML = '';
      entityList.appendChild(loadEl);
    }
  }
}

function showError(html) {
  const el = document.getElementById('entityList');
  el.innerHTML = `<div class="error-state">${html}</div>`;
}

// ─── Relevance scoring ────────────────────────────────────────────────────────
function scoreEntity(entity, term) {
  if (!term) return 0;
  const t = term.toLowerCase();
  const name = (entity.name || '').toLowerCase();
  const id = (entity.id || '').toLowerCase();

  // ID exact match → highest priority
  if (id === t || id === t.replace(/^(cdr|co)/, '')) return 100;

  if (entity.isDocMatch) {
    let best = 40;
    if (entity.docs) {
      for (const g of entity.docs) {
        if (!entity.docMatchIds || !entity.docMatchIds.has(g.clusterId)) continue;
        const bn = g.baseName.toLowerCase();
        if (bn === t) { best = Math.max(best, 70); break; }
        if (bn.includes(t)) best = Math.max(best, 60);
        else {
          const tokens = t.split(/\s+/).filter(Boolean);
          if (tokens.length > 1 && tokens.every(tok => bn.includes(tok)))
            best = Math.max(best, 55);
        }
      }
    }
    return best;
  }

  // Title matches
  if (name === t) return 95;
  if (name.startsWith(t)) return 90;
  if (name.includes(t)) return 80;
  const tokens = t.split(/\s+/).filter(Boolean);
  if (tokens.length > 1 && tokens.every(tok => name.includes(tok))) return 75;
  return 60;
}

function renderEntityList() {
  const list = document.getElementById('entityList');
  const frag = document.createDocumentFragment();

  const isSearching = !!state.searchTerm.trim();
  const term = state.searchTerm.trim();

  // Merge title results and doc-match results into one list, deduplicated
  const seen = new Set();
  const merged = [];
  for (const e of state.entities) {
    if (!seen.has(e.id)) { seen.add(e.id); merged.push(e); }
  }
  for (const e of state.docMatchEntities) {
    if (!seen.has(e.id)) { seen.add(e.id); merged.push(e); }
  }

  // Sort by relevance when searching; preserve original order when browsing
  if (isSearching) {
    merged.sort((a, b) => scoreEntity(b, term) - scoreEntity(a, term));
  }

  const hasResults = merged.length > 0;

  if (!hasResults && !state.loading && !state.scanning) {
    const div = document.createElement('div');
    div.className = 'empty-state';
    div.textContent = isSearching
      ? `No results for "${state.searchTerm}"`
      : `No ${state.tab === 'CDR' ? 'CDRs' : 'Contracts'} found.`;
    frag.appendChild(div);
  }

  // Prominent centered scan state when no results found yet
  if (state.scanning && !hasResults) {
    const { checked, found, skipped } = state.scanProgress;
    const label = state.tab === 'CDR' ? 'CDRs' : 'Contracts';
    const div = document.createElement('div');
    div.className = 'scan-empty-state';
    const skippedNote = skipped > 0
      ? `<div class="scan-empty-note scan-skipped">${skipped} unreachable after retries</div>`
      : '';
    div.innerHTML = `
      <div class="scan-empty-spinner"></div>
      <div class="scan-empty-label">Searching ${label} for documents matching <strong>${esc(state.searchTerm)}</strong>…</div>
      <div class="scan-empty-stats">${checked} ${label} checked · ${found} match${found !== 1 ? 'es' : ''} so far</div>
      ${skippedNote}
      <div class="scan-empty-note">This searches document names inside every ${state.tab} and may take a minute.</div>
    `;
    frag.appendChild(div);
  }

  for (const entity of merged) {
    frag.appendChild(buildEntityRow(entity));
    if (entity.expanded) {
      frag.appendChild(buildEntityDocs(entity));
    }
  }

  // Compact progress row appended below results once some are found
  if (state.scanning && hasResults) {
    const scanRow = document.createElement('div');
    scanRow.className = 'scan-list-indicator';
    const { checked, found, skipped } = state.scanProgress;
    const skippedText = skipped > 0 ? ` · ${skipped} unreachable` : '';
    scanRow.innerHTML = `<span class="scan-spinner"></span> Still scanning… <span class="scan-stats">${checked} checked · ${found} match${found !== 1 ? 'es' : ''}${skippedText}</span>`;
    frag.appendChild(scanRow);
  }

  list.innerHTML = '';
  list.appendChild(frag);

  // Pagination bar
  const bar = document.getElementById('paginationBar');
  bar.classList.toggle('hidden', !state.hasMore && merged.length === 0);
  if (!bar.classList.contains('hidden')) {
    const countText = state.hasMore
      ? `Showing ${state.entities.length}+`
      : `${merged.length} result${merged.length !== 1 ? 's' : ''}`;
    document.getElementById('countLabel').textContent = countText;
    document.getElementById('loadMoreBtn').classList.toggle('hidden', !state.hasMore);
  }
}

function buildEntityRow(entity) {
  const row = document.createElement('div');
  row.className = 'entity-row' +
    (entity.expanded    ? ' expanded'    : '') +
    (entity.highlighted ? ' highlighted' : '') +
    (entity.isDocMatch  ? ' doc-match'   : '');
  row.dataset.id = entity.id;

  const docCountBadge = entity.docCount !== undefined
    ? `<span class="doc-count-badge${entity.docCount === 0 ? ' no-docs' : ''}">${entity.docCount === 0 ? 'No docs' : `${entity.docCount} doc${entity.docCount === 1 ? '' : 's'}`}</span>`
    : `<span class="doc-count-badge hidden"></span>`;

  const matchBadge = entity.isDocMatch
    ? `<span class="match-type-badge doc">doc match</span>`
    : '';

  row.innerHTML = `
    <div class="expand-icon">▶</div>
    <div class="entity-info">
      <div class="entity-id">${esc(entity.id)}${matchBadge}</div>
      <div class="entity-name">${esc(entity.name || entity.id)}</div>
    </div>
    ${entity.status ? `<span class="status-badge ${statusClass(entity.status)}">${esc(entity.status)}</span>` : ''}
    ${docCountBadge}
  `;

  row.addEventListener('click', () => expandEntityDocs(entity));
  return row;
}

function buildEntityDocs(entity) {
  const wrap = document.createElement('div');

  if (!entity.docsLoaded) {
    wrap.innerHTML = `<div class="doc-group-row"><span style="color:var(--muted);font-size:12px">Loading documents…</span></div>`;
    return wrap;
  }

  if (entity.docsError) {
    wrap.innerHTML = `<div class="doc-group-row"><span class="error-state" style="padding:6px 0">Failed to load documents. <span class="retry-link">Retry</span></span></div>`;
    wrap.querySelector('.retry-link')?.addEventListener('click', () => {
      entity.docsLoaded = false;
      expandEntityDocs(entity);
    });
    return wrap;
  }

  if (entity.docs.length === 0) {
    wrap.innerHTML = `<div class="doc-group-row"><span style="color:var(--muted);font-size:12px">No documents found.</span></div>`;
    return wrap;
  }

  // Inline doc filter — only show when there are multiple documents
  if (entity.docs.length > 1) {
    const filterRow = document.createElement('div');
    filterRow.className = 'doc-filter-row';
    const filterInput = document.createElement('input');
    filterInput.type = 'text';
    filterInput.className = 'doc-filter-input';
    filterInput.placeholder = 'Filter documents…';
    filterInput.value = entity.docFilter || '';
    filterInput.addEventListener('input', (e) => {
      entity.docFilter = e.target.value;
      // Update just the doc list below without full re-render
      const nextSibling = wrap;
      const newWrap = buildEntityDocs(entity);
      nextSibling.replaceWith(newWrap);
    });
    filterInput.addEventListener('click', e => e.stopPropagation());
    filterInput.addEventListener('keydown', e => e.stopPropagation());
    filterRow.appendChild(filterInput);
    wrap.appendChild(filterRow);
  }

  // Apply inline doc filter (with fuzzy matching via Fuse.js when available)
  const filterTerm = entity.docFilter ? entity.docFilter.trim() : '';
  let visibleDocs;
  if (filterTerm) {
    if (window.Fuse) {
      // Build a Fuse index over basenames + all version names for rich fuzzy search
      const searchItems = entity.docs.map(g => ({
        clusterId: g.clusterId,
        baseName: g.baseName,
        allNames: [g.baseName, ...g.versions.map(v => v.name)].join(' ')
      }));
      const fuse = new window.Fuse(searchItems, {
        keys: ['allNames'],
        threshold: 0.4,
        ignoreLocation: true
      });
      const hits = new Set(fuse.search(filterTerm).map(r => r.item.clusterId));
      // Union with strict substring matches to avoid Fuse false-negatives
      entity.docs.forEach(g => {
        if (g.baseName.toLowerCase().includes(filterTerm.toLowerCase()) ||
            g.versions.some(v => v.name.toLowerCase().includes(filterTerm.toLowerCase()))) {
          hits.add(g.clusterId);
        }
      });
      visibleDocs = entity.docs.filter(g => hits.has(g.clusterId));
    } else {
      const t = filterTerm.toLowerCase();
      visibleDocs = entity.docs.filter(g =>
        g.baseName.toLowerCase().includes(t) || g.versions.some(v => v.name.toLowerCase().includes(t))
      );
    }
  } else {
    visibleDocs = entity.docs;
  }

  if (filterTerm && visibleDocs.length === 0) {
    const emptyRow = document.createElement('div');
    emptyRow.className = 'doc-group-row';
    emptyRow.innerHTML = `<span style="color:var(--muted);font-size:12px">No documents match "${esc(entity.docFilter)}"</span>`;
    wrap.appendChild(emptyRow);
    return wrap;
  }

  for (const group of visibleDocs) {
    const single = group.versionCount === 1;
    const topVer = group.versions[0];

    const selBaseVersion     = group.versions.find(v => v.fileId === state.slots.base?.fileId);
    const selDeviationVersion = group.versions.find(v => v.fileId === state.slots.deviation?.fileId);
    const selVersion         = selBaseVersion || selDeviationVersion;

    // Highlight groups that matched by doc name — from Phase 2 scan OR from compound/docFilter query
    const isDocMatchHighlight =
      (entity.isDocMatch && entity.docMatchIds?.has(group.clusterId)) ||
      (entity.docFilter && matchDocName(group.baseName, entity.docFilter));

    const groupRow = document.createElement('div');
    groupRow.className = 'doc-group-row' +
      (group.expanded          ? ' expanded'   : '') +
      (single                  ? ' single-version' : '') +
      (isDocMatchHighlight     ? ' doc-name-match' : '');

    groupRow.innerHTML = `
      <div class="expand-icon">${single ? '' : '▶'}</div>
      <div class="doc-name-wrap">
        <span class="doc-base-name">${esc(group.baseName || topVer.name)}</span>
        <span class="doc-ext-badge">${esc(group.extension)}</span>
      </div>
      ${single
        ? `<span class="doc-version-badge">${esc(topVer.versionLabel)}</span>`
        : `<span class="doc-version-count">${group.versionCount} versions</span>`}
      ${selVersion ? `<span class="slot-chip ${selBaseVersion ? 'base' : 'deviation'}">${selBaseVersion ? 'Base' : 'Deviation'}</span>` : ''}
    `;

    if (single) {
      groupRow.addEventListener('click', () => selectVersion(topVer));
    } else {
      groupRow.addEventListener('click', () => {
        group.expanded = !group.expanded;
        renderEntityList();
      });
    }
    wrap.appendChild(groupRow);

    if (!single && group.expanded) {
      for (const ver of group.versions) {
        wrap.appendChild(buildVersionRow(ver));
      }
    }
  }
  return wrap;
}

function buildVersionRow(ver) {
  const row = document.createElement('div');
  const isBase      = state.slots.base?.fileId === ver.fileId;
  const isDeviation = state.slots.deviation?.fileId === ver.fileId;
  row.className = 'version-row' +
    (isBase      ? ' selected-base'      : '') +
    (isDeviation ? ' selected-deviation' : '');

  row.innerHTML = `
    <div class="version-radio"></div>
    <span class="version-label">${esc(ver.versionLabel)}</span>
    <span class="version-name">${esc(ver.name)}</span>
    ${ver.isHead ? '<span class="version-latest">latest</span>' : ''}
    ${ver.uploadedOn ? `<span class="version-date">${esc(ver.uploadedOn)}</span>` : ''}
  `;

  row.addEventListener('click', () => selectVersion(ver));
  return row;
}

// ─── Suggestion chip ──────────────────────────────────────────────────────────
function showSearchHintChip() {
  removeSearchHintChip();
  if (!state.pendingSearchHint) return;
  const searchEl = document.getElementById('searchInput');
  if (!searchEl) return;
  const chip = document.createElement('div');
  chip.id = 'searchHintChip';
  chip.className = 'search-hint-chip';
  chip.innerHTML = 'Search for: <strong>' + esc(state.pendingSearchHint) + '</strong>';
  chip.addEventListener('click', () => {
    searchEl.value = state.pendingSearchHint;
    state.searchTerm = state.pendingSearchHint;
    state.pendingSearchHint = null;
    removeSearchHintChip();
    loadEntities(true);
  });
  searchEl.parentNode.insertBefore(chip, searchEl.nextSibling);
}

function removeSearchHintChip() {
  const existing = document.getElementById('searchHintChip');
  if (existing) existing.remove();
}

// ─── Selection ────────────────────────────────────────────────────────────────
function selectVersion(ver) {
  const slot = state.activeSlot;

  if (state.slots[slot]?.locked && state.slots[slot]?.source === 'uploaded') {
    flashWarning(`This slot has an uploaded document. Clear it first to select a system document.`);
    return;
  }

  const other = slot === 'base' ? 'deviation' : 'base';
  if (state.slots[other]?.fileId === ver.fileId) {
    flashWarning('That document is already selected for the other slot. Choose a different version.');
    return;
  }

  state.slots[slot] = {
    fileId:       ver.fileId,
    entityId:     ver.entityId,
    entityType:   ver.entityType,
    documentName: ver.name,
    extension:    ver.extension || null,
    versionLabel: ver.versionLabel,
    downloadLink: ver.downloadLink || null,
    source:       'system',
    locked:       false,
  };

  if (!state.slots[other]) {
    state.activeSlot = other;
    if (state.pendingSearchHint) showSearchHintChip();
  }

  renderSlots();
  renderEntityList();
}

function clearSlot(slot) {
  state.slots[slot] = null;
  state.activeSlot  = slot;
  renderSlots();
  renderEntityList();
}

function swapSlots() {
  const tmp = state.slots.base;
  state.slots.base      = state.slots.deviation;
  state.slots.deviation = tmp;
  renderSlots();
  renderEntityList();
}

// ─── PostMessage out ──────────────────────────────────────────────────────────
function slotLabel(slot) {
  if (!slot) return 'not selected';
  const ver  = slot.versionLabel ? ` ${slot.versionLabel}` : '';
  const ref  = slot.source === 'uploaded' ? '[uploaded]' : `[${slot.entityId || ''}]`;
  return `${slot.documentName}${ver} ${ref}`;
}

function sendResult(action) {
  const { base, deviation } = state.slots;

  let message = '';
  if (action === 'documents_selected') {
    message = `Compare: Base="${slotLabel(base)}" vs Deviation="${slotLabel(deviation)}"`;
  } else {
    const parts = [];
    if (base) parts.push(`Base: ${slotLabel(base)}`);
    else parts.push('Base: not selected');
    if (deviation) parts.push(`Deviation: ${slotLabel(deviation)}`);
    else parts.push('Deviation: not selected');
    message = parts.join(', ');
  }

  window.parent.postMessage({
    type: 'ui_component_user_message',
    message,
    llmMessage: JSON.stringify({ action, slots: { base, deviation } }),
  }, parentOrigin);

  window.parent.postMessage({ type: 'ui_component_close' }, parentOrigin);
}

// ─── UI helpers ───────────────────────────────────────────────────────────────
function statusClass(s) {
  const l = (typeof s === 'string' ? s : parseCompound(s)).toLowerCase();
  if (l.includes('draft') || l.includes('newly')) return 'draft';
  if (l.includes('active') || l.includes('live'))  return 'active';
  if (l.includes('approv')) return 'approved';
  if (l.includes('final'))  return 'final';
  return '';
}

function flashWarning(msg) {
  let t = document.getElementById('warnToast');
  if (!t) {
    t = document.createElement('div');
    t.id = 'warnToast';
    Object.assign(t.style, {
      position: 'fixed', bottom: '60px', left: '50%', transform: 'translateX(-50%)',
      background: '#fef3c7', border: '1px solid #f59e0b', borderRadius: '6px',
      padding: '8px 16px', fontSize: '12px', color: '#92400e', zIndex: 9999,
      boxShadow: '0 2px 8px rgba(0,0,0,0.12)', maxWidth: '80%', textAlign: 'center',
    });
    document.body.appendChild(t);
  }
  t.textContent = msg;
  t.style.display = 'block';
  clearTimeout(t._timer);
  t._timer = setTimeout(() => { t.style.display = 'none'; }, 3500);
}

function esc(s) {
  if (!s) return '';
  const d = document.createElement('div');
  d.textContent = s;
  return d.innerHTML;
}

// ─── CDR availability probe ───────────────────────────────────────────────────
// Some tenants (e.g. IBM) don't have CDRs enabled — probe on startup and
// auto-switch to CO tab if the CDR endpoint returns a non-2xx status.
async function probeCdrAvailability() {
  try {
    const ac = new AbortController();
    const tid = setTimeout(() => ac.abort(), 8000);
    const resp = await fetch('/b2bapi/v3/contract-draft-requests/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ filters: [], offset: 0, limit: 1 }),
      signal: ac.signal,
    });
    clearTimeout(tid);
    if (!resp.ok) {
      console.log(`[DocBrowser] CDR search returned HTTP ${resp.status} — CDRs not available on this tenant`);
      return false;
    }
    return true;
  } catch (e) {
    clearTimeout(0);
    console.log('[DocBrowser] CDR probe failed:', e.message);
    // Timeout = assume CDRs exist but backend is slow; don't hide the tab
    if (e.name === 'AbortError') return true;
    return false;
  }
}

// ─── Event wiring ─────────────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', async () => {
  console.log('[DocBrowser] DOMContentLoaded — waiting for render payload');

  // Probe CDR availability; hide CDR tab and switch to CO if unavailable
  const cdrAvailable = await probeCdrAvailability();
  if (!cdrAvailable) {
    const cdrTab = document.getElementById('tabCdr');
    if (cdrTab) cdrTab.style.display = 'none';
    if (state.tab === 'CDR') {
      state.tab = 'CO';
      console.log('[DocBrowser] CDR unavailable — defaulting to CO tab');
    }
  }

  renderSlots();
  renderTabs();
  updateSearchPlaceholder();

  // Don't call loadEntities here — applyPayload handles it once the render
  // message arrives. Firing it here races with expandEntity / searchText
  // and causes the unfiltered list to overwrite the targeted result.
  // Safety net: if no postMessage arrives within 1s, load the default list.
  state._domReadyTimer = setTimeout(() => {
    if (state.loadSeq === 0) {
      console.log('[DocBrowser] No render payload received — loading default list');
      loadEntities(true);
    }
  }, 1000);

  document.getElementById('slotBase').addEventListener('click', (e) => {
    if (e.target.closest('.slot-clear') || e.target.closest('.slot-lock')) return;
    state.activeSlot = 'base';
    renderSlots();
  });
  document.getElementById('slotDeviation').addEventListener('click', (e) => {
    if (e.target.closest('.slot-clear') || e.target.closest('.slot-lock')) return;
    state.activeSlot = 'deviation';
    renderSlots();
  });

  document.getElementById('slotBaseClear').addEventListener('click', (e) => {
    e.stopPropagation();
    clearSlot('base');
  });
  document.getElementById('slotDeviationClear').addEventListener('click', (e) => {
    e.stopPropagation();
    clearSlot('deviation');
  });

  document.getElementById('swapBtn').addEventListener('click', swapSlots);

  document.getElementById('tabCdr').addEventListener('click', () => {
    if (state.tab === 'CDR') return;
    state.entities = [];
    switchTab('CDR');
  });
  document.getElementById('tabCo').addEventListener('click', () => {
    if (state.tab === 'CO') return;
    state.entities = [];
    switchTab('CO');
  });
  document.getElementById('tabUpload').addEventListener('click', () => {
    if (state.tab === 'UPLOAD') return;
    switchTab('UPLOAD');
  });

  const fileInput = document.getElementById('fileInput');
  document.getElementById('uploadDropArea').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', (e) => {
    if (e.target.files && e.target.files[0]) handleFileUpload(e.target.files[0]);
  });

  const dropArea = document.getElementById('uploadDropArea');
  dropArea.addEventListener('dragover', (e) => { e.preventDefault(); dropArea.classList.add('drag-over'); });
  dropArea.addEventListener('dragleave', () => dropArea.classList.remove('drag-over'));
  dropArea.addEventListener('drop', (e) => {
    e.preventDefault();
    dropArea.classList.remove('drag-over');
    if (e.dataTransfer.files && e.dataTransfer.files[0]) handleFileUpload(e.dataTransfer.files[0]);
  });

  document.getElementById('uploadRetryBtn').addEventListener('click', () => fileInput.click());

  document.getElementById('searchInput').addEventListener('input', (e) => {
    state.searchTerm = e.target.value;
    // Immediate visual feedback — don't wait for debounce
    if (state.searchTerm.trim() && !state.loading) {
      const list = document.getElementById('entityList');
      if (list && !list.querySelector('.search-pending-indicator')) {
        const ind = document.createElement('div');
        ind.className = 'search-pending-indicator';
        ind.innerHTML = '<span class="scan-spinner"></span> Searching…';
        list.prepend(ind);
      }
    }
    clearTimeout(state.searchTimer);
    state.searchTimer = setTimeout(() => loadEntities(true), 350);
  });

  document.getElementById('loadMoreBtn').addEventListener('click', () => loadEntities(false));

  document.getElementById('compareBtn').addEventListener('click', () => {
    if (state.slots.base && state.slots.deviation) sendResult('documents_selected');
  });

  document.getElementById('closeBtn').addEventListener('click', () => sendResult('partial_selection'));
});
