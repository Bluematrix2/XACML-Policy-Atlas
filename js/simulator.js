'use strict';

// ================================================================
//  POLICY SIMULATOR — Phase 3
//  Client-side XACML evaluation engine + Request UI + Trace view
//  + Request history + named Test Cases
// ================================================================

import { I18n } from './i18n.js';
import { esc } from './parser.js';
import {
  ATTR_ID_OPTIONS as SIM_ATTR_ID_OPTIONS,
  condCatToKey    as _condCatToKey,
} from './constants.js';
import { checkFile, MAX_JSON_SIZE, ALLOWED_JSON_EXT } from './files.js';
import { DECISIONS, isPlainObject, toText, conditionFunction, shortName } from './policy-model.js';
import { REQUEST_CATEGORIES, emptyRequest, addAttribute, evaluatePolicy } from './evaluator.js';

const SIM_HIST_KEY  = 'xacml-sim-history';
const SIM_TESTS_KEY = 'xacml-sim-tests';
const MAX_HISTORY   = 10;
const MAX_TESTS     = 500;
const REGEX_TIMEOUT = 500; // ms, danach gilt ein regulärer Ausdruck als nicht auswertbar

// ── Regulärer Ausdruck mit Zeitlimit ────────────────────────────────────
// Der Ausdruck stammt aus der Policy und kann exponentiell lange laufen.
// Ergebnis: true | false | null (ungültig oder Zeitlimit überschritten)
const RegexRunner = (() => {
  let _worker = null;
  let _nextId = 0;
  const _pending  = new Map(); // id → resolve
  const _tooSlow  = new Set(); // Ausdrücke, die das Limit schon einmal überschritten haben

  function _getWorker() {
    if (!_worker) {
      _worker = new Worker(new URL('./regex-worker.js', import.meta.url));
      _worker.onmessage = e => { _pending.get(e.data.id)?.(e.data.result); };
      _worker.onerror   = _reset;
    }
    return _worker;
  }

  // Beendet den Worker. Alle offenen Anfragen gelten als nicht auswertbar.
  function _reset() {
    _worker?.terminate();
    _worker = null;
    for (const resolve of [..._pending.values()]) resolve(null);
  }

  function test(pattern, value) {
    if (_tooSlow.has(pattern)) return Promise.resolve(null);
    return new Promise(resolve => {
      const id    = _nextId++;
      const timer = setTimeout(() => { _tooSlow.add(pattern); _reset(); }, REGEX_TIMEOUT);
      _pending.set(id, result => { clearTimeout(timer); _pending.delete(id); resolve(result); });
      try { _getWorker().postMessage({ id, pattern, value }); } catch { _reset(); }
    });
  }

  return { test };
})();

// Standardfelder des Formulars: [Feld, Feld der AttributeId, Kategorie, AttributeId ohne Auswahl]
const MAIN_FIELDS = [
  ['role',      'roleAttrId',      'subject',  'urn:oasis:names:tc:xacml:2.0:subject:role'],
  ['subjectId', 'subjectIdAttrId', 'subject',  'urn:oasis:names:tc:xacml:1.0:subject:subject-id'],
  ['action',    'actionAttrId',    'action',   'urn:oasis:names:tc:xacml:1.0:action:action-id'],
  ['resource',  'resourceAttrId',  'resource', 'urn:oasis:names:tc:xacml:1.0:resource:resource-id'],
];

// ── Prüfung importierter und gespeicherter Testfälle ────────────────────
// Übernimmt nur bekannte Felder mit bekannten Typen. Wirft bei unzulässigen Daten.
function sanitizeFormState(s) {
  if (!isPlainObject(s)) throw new Error('Invalid form state');
  const attrs = list => {
    if (list === undefined || list === null) return [];
    if (!Array.isArray(list)) throw new Error('Invalid attributes');
    return list.map(a => {
      if (!isPlainObject(a) || !REQUEST_CATEGORIES.includes(a.cat || 'subject')) throw new Error('Invalid attribute');
      return { cat: a.cat || 'subject', attrId: toText(a.attrId), value: toText(a.value) };
    });
  };
  const out = {};
  for (const [field, attrField, cat] of MAIN_FIELDS) {
    out[field]     = toText(s[field]);
    out[attrField] = toText(s[attrField]);
    // Das Formular kann nur die Attribute der Auswahlliste anzeigen
    if (out[attrField] && !SIM_ATTR_ID_OPTIONS[cat].some(o => o.value === out[attrField])) throw new Error('Invalid attribute id');
  }
  out.extraAttrs     = attrs(s.extraAttrs);
  out.conditionAttrs = attrs(s.conditionAttrs);
  return out;
}

function sanitizeRequest(r) {
  const mode = r.mode === 'xml' ? 'xml' : r.mode === 'simple' ? 'simple' : null;
  if (!mode) throw new Error('Invalid mode');
  return {
    mode,
    formState: mode === 'simple' ? sanitizeFormState(r.formState) : null,
    xmlInput:  mode === 'xml'    ? toText(r.xmlInput)             : null,
  };
}

function sanitizeTest(t) {
  if (!isPlainObject(t) || !t.id || !t.name) throw new Error('Invalid test case');
  if (!DECISIONS.includes(t.expectedDecision)) throw new Error('Invalid expected decision');
  return {
    id: toText(t.id), name: toText(t.name),
    ...sanitizeRequest(t),
    expectedDecision: t.expectedDecision,
  };
}

// Liest eine Liste aus dem sessionStorage und verwirft ungültige Einträge.
function loadList(key, sanitize) {
  try {
    const list = JSON.parse(sessionStorage.getItem(key) || '[]');
    if (!Array.isArray(list)) return [];
    return list.flatMap(item => { try { return [sanitize(item)]; } catch { return []; } });
  } catch { return []; }
}

// SIM_ATTR_ID_OPTIONS und _condCatToKey → importiert aus constants.js

const PolicySimulator = (() => {

  // ── Module state ──────────────────────────────────────────────────────

  let _container       = null;
  let _getPolicy       = null;   // fn() → aktuelles Policy-Objekt aus creator.js
  let _getNodeEditor   = null;   // fn() → NodeEditor-Modul-Referenz für Trace-Highlighting
  let _mode            = 'simple'; // Eingabemodus: 'simple' (Formular) | 'xml' (XACML Request XML)
  let _panel           = 'evaluate'; // Aktives Tab: 'evaluate' | 'history' | 'tests'
  let _result          = null;   // Letztes Evaluierungsergebnis { decision, ruleTraces, … }
  let _resultPolicy    = null;   // _policyKey() zu _result
  // Ergebnisse von „Alle ausführen": Testfall → { decision, passed, notices, error }
  let _testRun         = { policy: null, results: new Map() };
  let _testRunCount    = 0;      // Laufende Nummer, damit nur der neueste Durchlauf angezeigt wird
  let _formState       = {
    // Einfacher Modus: Standard-Felder für typische XACML-Anfragen
    roleAttrId:      'urn:oasis:names:tc:xacml:2.0:subject:role',
    role:            '',
    subjectIdAttrId: 'urn:oasis:names:tc:xacml:1.0:subject:subject-id',
    subjectId:       '',
    actionAttrId:    'urn:oasis:names:tc:xacml:1.0:action:action-id',
    action:          '',
    resourceAttrId:  'urn:oasis:names:tc:xacml:1.0:resource:resource-id',
    resource:        '',
    extraAttrs:      [],     // Benutzerdefinierte Zusatz-Attribute { cat, attrId, value }
    conditionAttrs:  [],     // { cat, attrId, value } – automatisch aus Policy-Conditions befüllt
  };
  let _editingTestIdx  = -1; // Index des aktuell bearbeiteten Testfalls, -1 = neuer Testfall
  let _xmlInput        = '';
  let _history         = _loadHistory();
  let _tests           = _loadTests();
  let _simRun          = 0;      // Laufende Nummer, damit nur die neueste Simulation angezeigt wird
  let _i18nRegistered  = false;  // Verhindert doppelte Event-Listener-Registrierung bei Sprachänderung

  // ── Storage helpers ───────────────────────────────────────────────────

  function _loadHistory() {
    return loadList(SIM_HIST_KEY, h => {
      if (!isPlainObject(h) || !DECISIONS.includes(h.decision)) throw new Error('Invalid history entry');
      return { id: toText(h.id), ts: toText(h.ts), ...sanitizeRequest(h), decision: h.decision };
    });
  }
  function _saveHistory() {
    try { sessionStorage.setItem(SIM_HIST_KEY, JSON.stringify(_history.slice(0, MAX_HISTORY))); } catch { /* ignore */ }
  }
  function _loadTests() {
    return loadList(SIM_TESTS_KEY, sanitizeTest);
  }
  function _saveTests() {
    try { sessionStorage.setItem(SIM_TESTS_KEY, JSON.stringify(_tests)); } catch { /* ignore */ }
  }

  // ── Bezug der Ergebnisse zur Policy ───────────────────────────────────

  // Inhalt der aktuellen Policy oder null. Ein Ergebnis gilt nur für den Inhalt, mit dem es berechnet wurde.
  function _policyKey() {
    const policy = _getPolicy ? _getPolicy() : null;
    return policy ? JSON.stringify(policy) : null;
  }

  function _currentResult() {
    return _result && _resultPolicy === _policyKey() ? _result : null;
  }

  // ── Request builders ──────────────────────────────────────────────────

  // Attribute aller Bedingungen der Policy: „cat::attrId" → { cat, attrId, functionId, arg2Value }
  function _conditionAttributes(policy) {
    const attributes = new Map();
    for (const c of policy.rules.flatMap(rule => rule.conditions)) {
      const cat = _condCatToKey(c.arg1Cat);
      const key = `${cat}::${c.arg1AttrId}`;
      if (!cat || !c.arg1AttrId || attributes.has(key)) continue;
      attributes.set(key, { cat, attrId: c.arg1AttrId, functionId: conditionFunction(c), arg2Value: c.arg2Value });
    }
    return attributes;
  }

  // Erstellt das Request-Objekt aus dem Formular-State.
  // Kombiniert Standard-Felder (Rolle, SubjectId, Aktion, Ressource),
  // Zusatz-Attribute und automatisch erkannte Condition-Attribute.
  function _buildRequestFromForm(formState, policy) {
    const req = emptyRequest();
    const main = [
      ...MAIN_FIELDS.map(([field, attrField, cat, attrId]) => [cat, formState[attrField] || attrId, formState[field]]),
      ...(formState.extraAttrs || []).map(a => [a.cat || 'subject', a.attrId, a.value]),
    ];
    for (const [cat, attrId, value] of main) if (value) addAttribute(req, cat, attrId, value);
    // Ein Wert für eine Bedingung ersetzt die Angabe aus den Standardfeldern. Werte zu Attributen, die in
    // keiner Bedingung der Policy vorkommen, zeigt das Formular nicht an, deshalb zählen sie auch nicht.
    const inPolicy = _conditionAttributes(policy);
    for (const { cat, attrId, value } of (formState.conditionAttrs || [])) {
      if (value && inPolicy.has(`${cat}::${attrId}`)) {
        delete req[cat][attrId];
        addAttribute(req, cat, attrId, value);
      }
    }
    return req;
  }

  // Parst einen XACML Request XML-String in das interne Request-Objekt.
  // Unterstützt XACML 3.0 (<Attributes Category="...">) und
  // XACML 2.0 (<Subject/Resource/Action/Environment> mit direkten <Attribute>-Kindern).
  // Attribute können mehrere Werte haben. Unbekannte Kategorien werden nicht übernommen.
  function _parseXmlRequest(xmlStr) {
    const req = emptyRequest();
    if (!xmlStr || !xmlStr.trim()) return { ...req, error: 'Empty input' };
    try {
      const doc        = new DOMParser().parseFromString(xmlStr, 'application/xml');
      const parseError = doc.querySelector('parsererror');
      if (parseError) throw new Error(parseError.textContent.split('\n')[0].trim());
      if (doc.doctype) throw new Error(I18n.t('xml.err.doctype'));

      const valueText = el => {
        const cv = el.querySelector('CodedValue'), ii = el.querySelector('InstanceIdentifier');
        if (cv) return [cv.getAttribute('code'), cv.getAttribute('codeSystem')].filter(Boolean).join('@');
        if (ii) return [ii.getAttribute('root'), ii.getAttribute('extension')].filter(Boolean).join('^');
        return el.textContent.trim();
      };
      const CATEGORY_20 = { Subject: 'subject', Resource: 'resource', Action: 'action', Environment: 'environment' };
      for (const attr of doc.getElementsByTagNameNS('*', 'Attribute')) {
        const parent = attr.parentElement;
        let cat = '';
        if (parent?.localName === 'Attributes') {
          cat = _condCatToKey(parent.getAttribute('Category') || '');
        } else if (parent && Object.hasOwn(CATEGORY_20, parent.localName)) {
          cat = parent.hasAttribute('SubjectCategory')
            ? _condCatToKey(parent.getAttribute('SubjectCategory')) : CATEGORY_20[parent.localName];
        }
        for (const el of attr.getElementsByTagNameNS('*', 'AttributeValue')) {
          addAttribute(req, cat, attr.getAttribute('AttributeId') || '', valueText(el));
        }
      }
    } catch (e) {
      return { ...req, error: e.message };
    }
    return req;
  }

  // ── History management ────────────────────────────────────────────────

  function _addToHistory(request, result) {
    _history.unshift({
      id:        Date.now().toString(36),
      ts:        new Date().toISOString(),
      mode:      _mode,
      formState: _mode === 'simple' ? { ..._formState, extraAttrs: [...(_formState.extraAttrs || [])] } : null,
      xmlInput:  _mode === 'xml'    ? _xmlInput : null,
      decision:  result.decision,
    });
    if (_history.length > MAX_HISTORY) _history.length = MAX_HISTORY;
    _saveHistory();
  }

  function _replayHistoryItem(item) {
    if (item.mode === 'simple' && item.formState) {
      _mode      = 'simple';
      _formState = { ...item.formState, extraAttrs: [...(item.formState.extraAttrs || [])] };
    } else if (item.mode === 'xml' && item.xmlInput) {
      _mode     = 'xml';
      _xmlInput = item.xmlInput;
    }
    _panel  = 'evaluate';
    _result = null;
    _render();
    _runSimulation();
  }

  // ── Test cases ────────────────────────────────────────────────────────

  function _exportTests() {
    if (_tests.length === 0) return;
    const json = JSON.stringify(_tests, null, 2);
    const blob = new Blob([json], { type: 'application/json' });
    const url  = URL.createObjectURL(blob);
    const a    = document.createElement('a');
    a.href     = url;
    a.download = 'xacml-testcases.json';
    a.click();
    URL.revokeObjectURL(url);
  }

  function _importTests(file) {
    if (!file || !checkFile(file, ALLOWED_JSON_EXT, MAX_JSON_SIZE)) return;
    const reader = new FileReader();
    reader.onload = e => {
      try {
        const imported = JSON.parse(e.target.result);
        if (!Array.isArray(imported)) throw new Error('Not an array');
        // Erst alles prüfen, dann übernehmen. Übersprungen werden nur Testfälle, die es genau so schon gibt.
        // Dieselbe ID mit anderem Inhalt ist ein anderer Testfall und erhält eine neue ID.
        const contentOf = t => JSON.stringify({ ...sanitizeTest(t), id: '' });
        const contents  = new Set(_tests.map(contentOf));
        const usedIds   = new Set(_tests.map(t => t.id));
        const added     = [];
        for (const t of imported.map(sanitizeTest)) {
          if (contents.has(contentOf(t))) continue;
          contents.add(contentOf(t));
          const id = t.id;
          for (let n = 2; usedIds.has(t.id); n++) t.id = `${id}-${n}`;
          usedIds.add(t.id);
          added.push(t);
        }
        if (_tests.length + added.length > MAX_TESTS) throw new Error('Too many test cases');
        _tests.push(...added);
        _saveTests();
        _panel = 'tests';
        _render();
      } catch {
        alert(I18n.t('sim.tests.importError'));
      }
    };
    reader.readAsText(file);
  }

  async function _runAllTests() {
    const policyKey = _policyKey();
    const run       = ++_testRunCount;
    const results   = new Map();
    if (policyKey !== null) {
      const policy = JSON.parse(policyKey); // Eingaben während des Durchlaufs ändern das Original
      for (const test of [..._tests]) {
        const request = test.mode === 'xml' ? _parseXmlRequest(test.xmlInput) : _buildRequestFromForm(test.formState, policy);
        if (request.error) {
          results.set(test, { decision: null, passed: false, notices: [], error: request.error });
          continue;
        }
        const { decision, notices } = await evaluatePolicy(policy, request, RegexRunner.test);
        results.set(test, { decision, passed: decision === test.expectedDecision, notices, error: null });
      }
      if (run !== _testRunCount) return;
    }
    _testRun = { policy: policyKey, results };
    // Re-render tests panel
    const content = document.getElementById('sim-content');
    if (content && _panel === 'tests') content.innerHTML = _renderTestsHtml();
  }

  // ── Main simulation runner ────────────────────────────────────────────

  async function _runSimulation() {
    _collectFormState();
    const errEl = document.getElementById('sim-error');
    if (errEl) errEl.style.display = 'none';

    const policyKey = _policyKey();
    if (policyKey === null) {
      if (errEl) { errEl.textContent = I18n.t('sim.err.noPolicy'); errEl.style.display = ''; }
      return;
    }

    const policy = JSON.parse(policyKey); // Eingaben während der Auswertung ändern das Original
    let request;
    if (_mode === 'simple') {
      request = _buildRequestFromForm(_formState, policy);
    } else {
      const ta = document.getElementById('sim-xml-input');
      if (ta) _xmlInput = ta.value.trim();
      request = _parseXmlRequest(_xmlInput);
      if (request.error) {
        if (errEl) { errEl.textContent = I18n.t('sim.err.xmlParse') + ': ' + request.error; errEl.style.display = ''; }
        return;
      }
    }

    const run    = ++_simRun;
    const result = await evaluatePolicy(policy, request, RegexRunner.test);
    if (run !== _simRun) return; // Inzwischen wurde eine neuere Simulation gestartet
    _result       = result;
    _resultPolicy = policyKey;
    _addToHistory(request, _result);

    // Apply trace to node canvas
    const ne = _getNodeEditor ? _getNodeEditor() : null;
    if (ne && ne.setTraceResult) ne.setTraceResult(_currentResult());

    _renderResult();
  }

  // ── Form state collector ──────────────────────────────────────────────

  function _collectFormState() {
    const role          = document.getElementById('sim-role');
    const roleAtrid     = document.getElementById('sim-role-atrid');
    const subId         = document.getElementById('sim-subjectid');
    const subIdAtrid    = document.getElementById('sim-subjectid-atrid');
    const action        = document.getElementById('sim-action');
    const actionAtrid   = document.getElementById('sim-action-atrid');
    const resource      = document.getElementById('sim-resource');
    const resourceAtrid = document.getElementById('sim-resource-atrid');
    if (role)          _formState.role            = role.value.trim();
    if (roleAtrid)     _formState.roleAttrId      = roleAtrid.value;
    if (subId)         _formState.subjectId       = subId.value.trim();
    if (subIdAtrid)    _formState.subjectIdAttrId = subIdAtrid.value;
    if (action)        _formState.action          = action.value.trim();
    if (actionAtrid)   _formState.actionAttrId    = actionAtrid.value;
    if (resource)      _formState.resource        = resource.value.trim();
    if (resourceAtrid) _formState.resourceAttrId  = resourceAtrid.value;

    const extraRows = document.querySelectorAll('#sim-extra-attrs .sim-extra-attr');
    const newExtras = [];
    extraRows.forEach(row => {
      const catSel    = row.querySelector('.sim-extra-cat');
      const atridSel  = row.querySelector('.sim-extra-atrid-sel');
      const atridCustom = row.querySelector('.sim-extra-atrid');
      const valInput  = row.querySelector('.sim-extra-val');
      const selVal    = atridSel?.value || '';
      const attrId    = selVal === '__custom__' ? (atridCustom?.value || '') : selVal;
      newExtras.push({
        cat:    catSel?.value || 'subject',
        attrId,
        value:  valInput?.value || '',
      });
    });
    _formState.extraAttrs = newExtras;

    const condInputs = document.querySelectorAll('.sim-cond-val');
    const condAttrs  = [];
    condInputs.forEach(inp => {
      condAttrs.push({
        cat:    inp.dataset.condCat   || 'subject',
        attrId: inp.dataset.condAtrid || '',
        value:  inp.value,
      });
    });
    _formState.conditionAttrs = condAttrs;
  }

  // ── HTML helpers ──────────────────────────────────────────────────────
  // _esc → esc (importiert aus parser.js), _t → I18n.t (direkt)

  function _formatAttrId(attrId) {
    if (!attrId) return '?';
    const parts = attrId.split(':');
    return parts[parts.length - 1] || attrId;
  }

  function _histItemSummary(item) {
    if (item.mode === 'simple' && item.formState) {
      const s = item.formState;
      const parts = [];
      if (s.role)      parts.push(`role=${s.role}`);
      if (s.subjectId) parts.push(`id=${s.subjectId}`);
      if (s.action)    parts.push(`action=${s.action}`);
      if (s.resource)  parts.push(`resource=${s.resource}`);
      return parts.join(', ') || '(empty request)';
    }
    if (item.mode === 'xml') return 'XML Request';
    return '–';
  }

  // ── Render functions ──────────────────────────────────────────────────

  function _render() {
    if (!_container) return;
    _container.innerHTML = `
      <div class="sim-wrap">
        <div class="sim-panel-tabs">
          <button class="sim-panel-tab${_panel==='evaluate'?' active':''}" data-simpanel="evaluate">&#x25B6; ${esc(I18n.t('sim.tab.evaluate'))}</button>
          <button class="sim-panel-tab${_panel==='history' ?' active':''}" data-simpanel="history">&#x1F553; ${esc(I18n.t('sim.tab.history'))}</button>
          <button class="sim-panel-tab${_panel==='tests'   ?' active':''}" data-simpanel="tests">&#x1F9EA; ${esc(I18n.t('sim.tab.tests'))}</button>
        </div>
        <div class="sim-content" id="sim-content">
          ${_renderPanelContent()}
        </div>
      </div>`;
    _attachEvents();
  }

  function _renderPanelContent() {
    switch (_panel) {
      case 'evaluate': return _renderEvaluateHtml();
      case 'history':  return _renderHistoryHtml();
      case 'tests':    return _renderTestsHtml();
      default:         return '';
    }
  }

  function _renderConditionSectionHtml() {
    const policy = _getPolicy ? _getPolicy() : null;
    if (!policy) return '';

    const seen = _conditionAttributes(policy);
    if (seen.size === 0) return '';

    const rows = [...seen.values()].map(c => {
      const existing = (_formState.conditionAttrs || []).find(x => x.cat === c.cat && x.attrId === c.attrId);
      const val      = existing?.value ?? '';
      const fnLabel  = shortName(c.functionId);
      return `
        <div class="sim-cond-row">
          <label class="sim-cond-label">${esc(_formatAttrId(c.attrId))}</label>
          <div class="sim-cond-input-wrap">
            <input class="sim-input sim-cond-val" type="text"
                   data-cond-cat="${esc(c.cat)}" data-cond-atrid="${esc(c.attrId)}"
                   placeholder="${esc(I18n.t('sim.cond.valuePh'))}"
                   value="${esc(val)}">
            <span class="sim-cond-check-hint">${esc(fnLabel)} → <code>${esc(c.arg2Value || '?')}</code></span>
          </div>
        </div>`;
    }).join('');

    return `
      <div class="sim-cond-section">
        <div class="sim-cond-header">
          <span>${esc(I18n.t('sim.cond.title'))}</span>
          <span class="sim-cond-hint-small">${esc(I18n.t('sim.cond.hint'))}</span>
        </div>
        <div class="sim-cond-rows">${rows}</div>
      </div>`;
  }

  function _renderEvaluateHtml() {
    const result = _currentResult();
    const editBanner = _editingTestIdx >= 0
      ? `<div class="sim-editing-banner">
           &#x270F; ${esc(I18n.t('sim.edit.banner', { name: _tests[_editingTestIdx]?.name || '' }))}
           <button class="sim-edit-cancel-btn" id="sim-edit-cancel">${esc(I18n.t('sim.edit.cancel'))}</button>
         </div>`
      : '';
    const saveLabel = _editingTestIdx >= 0 ? I18n.t('sim.edit.save') : I18n.t('sim.saveTest.btn');
    return `
      <div class="sim-evaluate-wrap">
        <div class="sim-input-section">
          ${editBanner}
          <div class="sim-mode-toggle">
            <button class="sim-mode-btn${_mode==='simple'?' active':''}" data-simmode="simple">${esc(I18n.t('sim.mode.simple'))}</button>
            <button class="sim-mode-btn${_mode==='xml'   ?' active':''}" data-simmode="xml">${esc(I18n.t('sim.mode.xml'))}</button>
          </div>
          <div class="sim-error" id="sim-error" style="display:none"></div>
          <div id="sim-input-area">
            ${_mode === 'simple' ? _renderSimpleFormHtml() : _renderXmlFormHtml()}
          </div>
          <div class="sim-actions-row">
            <button class="sim-run-btn" id="sim-run-btn">&#x25B6; ${esc(I18n.t('sim.run'))}</button>
            <button class="sim-save-test-btn" id="sim-save-test-btn" title="${esc(I18n.t('sim.saveTest.title'))}">${esc(saveLabel)}</button>
          </div>
        </div>
        <div class="sim-result-section" id="sim-result-section">
          ${result ? _renderResultHtml(result) : `<div class="sim-result-placeholder">${esc(I18n.t('sim.result.placeholder'))}</div>`}
        </div>
      </div>`;
  }

  function _simAttrIdOpts(cat, currentAttrId, includeCustom = true) {
    const opts     = SIM_ATTR_ID_OPTIONS[cat] || [];
    const isCustom = includeCustom && currentAttrId && !opts.find(o => o.value === currentAttrId);
    const optHtml  = opts.map(o =>
      `<option value="${esc(o.value)}"${!isCustom && currentAttrId === o.value ? ' selected' : ''}>${esc(I18n.t(o.labelKey))}</option>`
    ).join('');
    return includeCustom
      ? optHtml + `<option value="__custom__"${isCustom ? ' selected' : ''}>${esc(I18n.t('creator.target.attrId.custom'))}</option>`
      : optHtml;
  }

  function _renderSimpleFormHtml() {
    const s = _formState;
    const extraRows = (s.extraAttrs || []).map((attr, i) => {
      const cat      = attr.cat || 'subject';
      const isCustom = attr.attrId && !(SIM_ATTR_ID_OPTIONS[cat] || []).find(o => o.value === attr.attrId);
      return `
      <div class="sim-extra-attr" data-extra-idx="${i}">
        <select class="sim-select sim-extra-cat">
          <option value="subject"${    cat==='subject'    ?' selected':''}>Subject</option>
          <option value="resource"${   cat==='resource'   ?' selected':''}>Resource</option>
          <option value="action"${     cat==='action'     ?' selected':''}>Action</option>
          <option value="environment"${cat==='environment'?' selected':''}>Environment</option>
        </select>
        <div class="sim-atrid-wrap">
          <select class="sim-select sim-extra-atrid-sel">${_simAttrIdOpts(cat, attr.attrId)}</select>
          <input class="sim-input sim-extra-atrid" type="text"
                 placeholder="${esc(I18n.t('creator.target.attrId.custom.ph'))}"
                 value="${esc(isCustom ? attr.attrId : '')}"
                 style="${isCustom ? '' : 'display:none'}">
        </div>
        <input class="sim-input sim-extra-val" type="text" placeholder="${esc(I18n.t('sim.field.value'))}"
               value="${esc(attr.value||'')}">
        <button class="sim-extra-del" data-extrarem="${i}" title="${esc(I18n.t('sim.extra.remove'))}">&#x2715;</button>
      </div>`;
    }).join('');

    return `
      <div class="sim-simple-form">
        <div class="sim-field-row">
          <label class="sim-label">${esc(I18n.t('sim.field.role'))}</label>
          <div class="sim-field-input-wrap">
            <select id="sim-role-atrid" class="sim-select sim-field-atrid-sel">
              ${_simAttrIdOpts('subject', s.roleAttrId || 'urn:oasis:names:tc:xacml:2.0:subject:role', false)}
            </select>
            <input id="sim-role" class="sim-input" type="text"
                   placeholder="${esc(I18n.t('sim.field.role.ph'))}"
                   value="${esc(s.role||'')}">
          </div>
        </div>
        <div class="sim-field-row">
          <label class="sim-label">${esc(I18n.t('sim.field.subjectId'))}</label>
          <div class="sim-field-input-wrap">
            <select id="sim-subjectid-atrid" class="sim-select sim-field-atrid-sel">
              ${_simAttrIdOpts('subject', s.subjectIdAttrId || 'urn:oasis:names:tc:xacml:1.0:subject:subject-id', false)}
            </select>
            <input id="sim-subjectid" class="sim-input" type="text"
                   placeholder="${esc(I18n.t('sim.field.subjectId.ph'))}"
                   value="${esc(s.subjectId||'')}">
          </div>
        </div>
        <div class="sim-field-row">
          <label class="sim-label">${esc(I18n.t('sim.field.action'))}</label>
          <div class="sim-field-input-wrap">
            <select id="sim-action-atrid" class="sim-select sim-field-atrid-sel">
              ${_simAttrIdOpts('action', s.actionAttrId || 'urn:oasis:names:tc:xacml:1.0:action:action-id', false)}
            </select>
            <input id="sim-action" class="sim-input" type="text"
                   placeholder="${esc(I18n.t('sim.field.action.ph'))}"
                   value="${esc(s.action||'')}">
          </div>
        </div>
        <div class="sim-field-row">
          <label class="sim-label">${esc(I18n.t('sim.field.resource'))}</label>
          <div class="sim-field-input-wrap">
            <select id="sim-resource-atrid" class="sim-select sim-field-atrid-sel">
              ${_simAttrIdOpts('resource', s.resourceAttrId || 'urn:oasis:names:tc:xacml:1.0:resource:resource-id', false)}
            </select>
            <input id="sim-resource" class="sim-input" type="text"
                   placeholder="${esc(I18n.t('sim.field.resource.ph'))}"
                   value="${esc(s.resource||'')}">
          </div>
        </div>
        <div id="sim-extra-attrs" class="sim-extra-attrs">${extraRows}</div>
        <button class="sim-add-attr-btn" id="sim-add-attr">+ ${esc(I18n.t('sim.extra.add'))}</button>
        ${_renderConditionSectionHtml()}
      </div>`;
  }

  function _renderXmlFormHtml() {
    return `
      <div class="sim-xml-form">
        <label class="sim-label">${esc(I18n.t('sim.xml.label'))}</label>
        <textarea id="sim-xml-input" class="sim-xml-input"
                  placeholder="${esc(I18n.t('sim.xml.ph'))}"
                  spellcheck="false">${esc(_xmlInput)}</textarea>
      </div>`;
  }

  function _noticesHtml(notices) {
    if (notices.length === 0) return '';
    const items = notices.map(n => `<li>${esc(I18n.t(n.key, n.params))}</li>`).join('');
    return `<div class="policy-notice">${esc(I18n.t('sim.notice.title'))}<ul>${items}</ul></div>`;
  }

  function _renderResultHtml(result) {
    const { decision, combiningAlg, policyTarget, ruleTraces, notices } = result;
    const decisionKey = `sim.decision.${decision.toLowerCase()}`;
    const cls         = decision === 'Permit' ? 'permit' : decision === 'Deny' ? 'deny' : decision === 'NotApplicable' ? 'na' : 'indet';
    const icon        = cls === 'permit' ? '&#x2705;' : cls === 'deny' ? '&#x274C;' : cls === 'na' ? '&#x26AA;' : '&#x26A0;&#xFE0F;';
    const algShort    = shortName(combiningAlg);
    const traceRows   = (ruleTraces || []).map(_renderRuleTraceHtml).join('');

    return `
      <div class="sim-result-wrap">
        <div class="sim-result-banner sim-result-banner--${esc(cls)}">
          <span class="sim-result-icon">${icon}</span>
          <span class="sim-result-label">${esc(I18n.t(decisionKey))}</span>
        </div>
        ${_noticesHtml(notices)}
        <div class="sim-trace">
          <div class="sim-trace-header">
            <span class="sim-trace-title">${esc(I18n.t('sim.trace.title'))}</span>
            <span class="sim-trace-alg">${esc(I18n.t('sim.trace.alg'))}: <code class="sim-alg-code">${esc(algShort)}</code></span>
          </div>
          ${policyTarget.checks.length ? `
          <div class="sim-check-section">
            <div class="sim-check-section-hdr">${esc(I18n.t('sim.trace.policyTarget'))}: ${_matchLabelHtml(policyTarget.match, 'target')}</div>
            ${_targetChecksHtml(policyTarget.checks)}
          </div>` : ''}
          <div class="sim-trace-rules">
            ${traceRows || `<div class="sim-trace-empty">${esc(I18n.t('sim.trace.norules'))}</div>`}
          </div>
        </div>
      </div>`;
  }

  // kind: 'target' | 'cond'
  function _matchLabelHtml(match, kind) {
    if (match === null) return `<span class="sim-match-no">${esc(I18n.t('sim.trace.undetermined'))}</span>`;
    return match
      ? `<span class="sim-match-yes">${esc(I18n.t(`sim.trace.${kind}Match`))}</span>`
      : `<span class="sim-match-no">${esc(I18n.t(`sim.trace.${kind}Miss`))}</span>`;
  }

  function _checkHtml(match, content) {
    const icon = match === null ? '&#x26A0;&#xFE0F;' : match ? '&#x2705;' : '&#x274C;';
    return `<div class="sim-check sim-check--${match ? 'match' : 'miss'}">${icon} ${content}</div>`;
  }

  function _actualHtml(actual) {
    return actual
      ? `&#8596; <code class="sim-check-actual">${esc(actual)}</code>`
      : `<span class="sim-check-missing">(${esc(I18n.t('sim.check.noValue'))})</span>`;
  }

  function _targetChecksHtml(checks) {
    const grouped = new Set(checks.map(c => c.group)).size > 1;
    let   last    = null;
    return checks.map(c => {
      const hdr = grouped && c.group !== last
        ? `<div class="sim-check-section-hdr">${esc(I18n.t('creator.target.group.num', { n: c.group + 1 }))}</div>` : '';
      last = c.group;
      return hdr + _checkHtml(c.match,
        `<span class="sim-check-label">${esc(_formatAttrId(c.attrId))}</span>:
         <code class="sim-check-val">${esc(c.expected)}</code> ${_actualHtml(c.actual)}`);
    }).join('');
  }

  function _renderRuleTraceHtml(rt) {
    const ruleName = rt.ruleName || I18n.t('sim.trace.unnamed');
    const decisionCls  = rt.decision === 'Permit' ? 'permit' : rt.decision === 'Deny' ? 'deny' : 'na';
    const effectIcon   = rt.ruleEffect === 'Permit' ? '&#x2705;' : '&#x274C;';
    const decisionIcon = rt.decision === 'Permit' ? '&#x2705;' : rt.decision === 'Deny' ? '&#x274C;'
                       : rt.decision === 'Indeterminate' ? '&#x26A0;&#xFE0F;' : '&#x26AA;';

    if (rt.skipped) {
      return `
        <div class="sim-rule-trace sim-rule-trace--skip">
          <div class="sim-rule-hdr">
            <span class="sim-rule-skip-icon">&#x23ED;</span>
            <span class="sim-rule-name">${esc(ruleName)}</span>
            <span class="sim-rule-id">${rt.ruleId ? '#'+esc(rt.ruleId) : ''}</span>
            <span class="sim-rule-decision sim-rule-decision--skip">${esc(I18n.t('sim.trace.skipped'))}</span>
          </div>
        </div>`;
    }

    const targetLabel = rt.targetChecks.length === 0 && rt.targetMatch
      ? `<span class="sim-match-all">${esc(I18n.t('sim.trace.targetAll'))}</span>`
      : _matchLabelHtml(rt.targetMatch, 'target');
    const targetChecksHtml = _targetChecksHtml(rt.targetChecks);
    const condLabel        = _matchLabelHtml(rt.conditionMatch, 'cond');
    const condChecksHtml   = rt.conditionChecks.map(c => _checkHtml(c.match, c.expression
      ? `<code class="sim-check-fn">${esc(c.expression)}</code>`
      : `<span class="sim-check-label">${esc(_formatAttrId(c.attrId))}</span>
         <code class="sim-check-fn">${esc(shortName(c.functionId))}</code>
         <code class="sim-check-val">${esc(c.expected)}</code> ${_actualHtml(c.actual)}`)).join('');

    const hasConditions = rt.conditionChecks && rt.conditionChecks.length > 0;

    return `
      <div class="sim-rule-trace sim-rule-trace--${esc(decisionCls)}">
        <div class="sim-rule-hdr">
          <span class="sim-rule-effect-icon">${effectIcon}</span>
          <span class="sim-rule-name">${esc(ruleName)}</span>
          ${rt.ruleId ? `<span class="sim-rule-id">#${esc(rt.ruleId)}</span>` : ''}
          <span class="sim-rule-decision sim-rule-decision--${esc(decisionCls)}">${decisionIcon} ${esc(I18n.t(`sim.decision.${rt.decision.toLowerCase()}`))}</span>
        </div>
        <div class="sim-rule-body">
          <div class="sim-check-section">
            <div class="sim-check-section-hdr">${esc(I18n.t('sim.trace.target'))}: ${targetLabel}</div>
            ${targetChecksHtml}
          </div>
          ${hasConditions ? `
          <div class="sim-check-section">
            <div class="sim-check-section-hdr">${esc(I18n.t('sim.trace.conditions'))}: ${condLabel}</div>
            ${condChecksHtml}
          </div>` : ''}
        </div>
      </div>`;
  }

  function _renderHistoryHtml() {
    if (_history.length === 0) {
      return `<div class="sim-empty-state">${esc(I18n.t('sim.history.empty'))}</div>`;
    }
    const rows = _history.map((item, i) => {
      const cls  = item.decision === 'Permit' ? 'permit' : item.decision === 'Deny' ? 'deny' : item.decision === 'NotApplicable' ? 'na' : 'indet';
      const icon = cls === 'permit' ? '&#x2705;' : cls === 'deny' ? '&#x274C;' : cls === 'na' ? '&#x26AA;' : '&#x26A0;&#xFE0F;';
      const ts   = new Date(item.ts).toLocaleTimeString();
      return `
        <div class="sim-history-item">
          <span class="sim-hist-icon">${icon}</span>
          <div class="sim-hist-body">
            <div class="sim-hist-summary">${esc(_histItemSummary(item))}</div>
            <div class="sim-hist-meta">${esc(ts)} · <code>${esc(item.decision)}</code></div>
          </div>
          <button class="sim-hist-replay" data-histidx="${i}" title="${esc(I18n.t('sim.history.replay'))}">&#x25B6;</button>
        </div>`;
    }).join('');

    return `
      <div class="sim-history-wrap">
        <div class="sim-section-header">
          <span>${esc(I18n.t('sim.history.title'))}</span>
          <button class="sim-clear-btn" id="sim-history-clear">${esc(I18n.t('sim.history.clear'))}</button>
        </div>
        <div class="sim-history-list">${rows}</div>
      </div>`;
  }

  function _renderTestsHtml() {
    const policyKey = _policyKey();
    const results   = policyKey !== null && _testRun.policy === policyKey ? _testRun.results : new Map();
    const rows = _tests.map((test, i) => {
      const lr        = results.get(test);
      // Mit Hinweisen ist das Ergebnis nicht gesichert und erhält kein Häkchen
      const statusCls = !lr ? 'pending' : !lr.passed ? 'fail' : lr.notices.length ? 'warn' : 'pass';
      const passIcon  = { pending: '–', fail: '&#x274C;', warn: '&#x26A0;&#xFE0F;', pass: '&#x2705;' }[statusCls];
      const expKey    = `sim.decision.${(test.expectedDecision || 'permit').toLowerCase()}`;
      return `
        <div class="sim-test-item">
          <div class="sim-test-row">
            <span class="sim-test-status sim-test-status--${esc(statusCls)}">${passIcon}</span>
            <div class="sim-test-info">
              <span class="sim-test-name">${esc(test.name)}</span>
              <span class="sim-test-expected">&#x2192; ${esc(I18n.t(expKey))}</span>
              ${lr ? `<span class="sim-test-actual sim-test-actual--${lr.passed?'pass':'fail'}">${lr.error
                ? esc(`${I18n.t('sim.err.xmlParse')}: ${lr.error}`) : `got: <code>${esc(lr.decision)}</code>`}</span>` : ''}
              ${lr ? _noticesHtml(lr.notices) : ''}
            </div>
            <div class="sim-test-btns">
              <button class="sim-test-edit" data-testedit="${i}" title="${esc(I18n.t('sim.tests.edit'))}">&#x270F;</button>
              <button class="sim-test-del" data-testdel="${i}" title="${esc(I18n.t('sim.tests.delete'))}">&#x2715;</button>
            </div>
          </div>
        </div>`;
    }).join('');

    return `
      <div class="sim-tests-wrap">
        <div class="sim-section-header">
          <span>${esc(I18n.t('sim.tests.title'))}</span>
          <div class="sim-tests-actions">
            ${_tests.length > 0 ? `<button class="sim-run-all-btn" id="sim-tests-run-all">&#x25B6; ${esc(I18n.t('sim.tests.runAll'))}</button>` : ''}
            ${_tests.length > 0 ? `<button class="sim-icon-btn" id="sim-tests-export" title="${esc(I18n.t('sim.tests.export'))}">&#x2B07; ${esc(I18n.t('sim.tests.export'))}</button>` : ''}
            <button class="sim-icon-btn" id="sim-tests-import" title="${esc(I18n.t('sim.tests.import'))}">&#x2B06; ${esc(I18n.t('sim.tests.import'))}</button>
            <input type="file" id="sim-tests-import-file" accept=".json" style="display:none">
          </div>
        </div>
        ${policyKey === null ? `<div class="policy-notice">${esc(I18n.t('sim.err.noPolicy'))}</div>` : ''}
        ${_tests.length === 0
          ? `<div class="sim-empty-state">${esc(I18n.t('sim.tests.empty'))}</div>`
          : `<div class="sim-tests-list">${rows}</div>`}
      </div>`;
  }

  function _renderResult() {
    const el = document.getElementById('sim-result-section');
    if (!el) return;
    const result = _currentResult();
    el.innerHTML = result
      ? _renderResultHtml(result)
      : `<div class="sim-result-placeholder">${esc(I18n.t('sim.result.placeholder'))}</div>`;
  }

  function _refreshInputArea() {
    const el = document.getElementById('sim-input-area');
    if (!el) return;
    el.innerHTML = _mode === 'simple' ? _renderSimpleFormHtml() : _renderXmlFormHtml();
  }

  // ── Event handling ────────────────────────────────────────────────────

  function _attachEvents() {
    const wrap = _container.querySelector('.sim-wrap');
    if (!wrap) return;
    wrap.addEventListener('click',  _handleClick);
    wrap.addEventListener('input',  _handleInput);
    wrap.addEventListener('change', _handleChange);
    wrap.addEventListener('keydown', e => {
      if (e.key === 'Enter' && e.target.closest('.sim-simple-form')) {
        e.preventDefault();
        _runSimulation();
      }
    });
  }

  function _handleClick(e) {
    // Panel tab
    const panelBtn = e.target.closest('[data-simpanel]');
    if (panelBtn) {
      _collectFormState();
      _panel = panelBtn.dataset.simpanel;
      _render();
      return;
    }

    // Mode toggle
    const modeBtn = e.target.closest('[data-simmode]');
    if (modeBtn) {
      _collectFormState();
      _mode = modeBtn.dataset.simmode;
      _refreshInputArea();
      // Update toggle buttons active state
      _container.querySelectorAll('[data-simmode]').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.simmode === _mode);
      });
      return;
    }

    // Run simulation
    if (e.target.id === 'sim-run-btn' || e.target.closest('#sim-run-btn')) {
      _runSimulation();
      return;
    }

    // Add extra attribute
    if (e.target.id === 'sim-add-attr' || e.target.closest('#sim-add-attr')) {
      _collectFormState();
      _formState.extraAttrs = _formState.extraAttrs || [];
      _formState.extraAttrs.push({ cat: 'subject', attrId: '', value: '' });
      _refreshInputArea();
      return;
    }

    // Remove extra attribute
    const remBtn = e.target.closest('[data-extrarem]');
    if (remBtn) {
      _collectFormState();
      const idx = parseInt(remBtn.dataset.extrarem, 10);
      if (!isNaN(idx)) _formState.extraAttrs.splice(idx, 1);
      _refreshInputArea();
      return;
    }

    // History replay
    const replayBtn = e.target.closest('[data-histidx]');
    if (replayBtn) {
      const idx = parseInt(replayBtn.dataset.histidx, 10);
      if (!isNaN(idx) && _history[idx]) _replayHistoryItem(_history[idx]);
      return;
    }

    // Clear history
    if (e.target.id === 'sim-history-clear') {
      _history = [];
      _saveHistory();
      _render();
      return;
    }

    // Save as test case
    if (e.target.id === 'sim-save-test-btn' || e.target.closest('#sim-save-test-btn')) {
      _collectFormState();
      _promptSaveTest();
      return;
    }

    // Run all tests
    if (e.target.id === 'sim-tests-run-all' || e.target.closest('#sim-tests-run-all')) {
      _runAllTests();
      return;
    }

    // Export tests
    if (e.target.id === 'sim-tests-export' || e.target.closest('#sim-tests-export')) {
      _exportTests();
      return;
    }

    // Import tests — trigger hidden file input
    if (e.target.id === 'sim-tests-import' || e.target.closest('#sim-tests-import')) {
      document.getElementById('sim-tests-import-file')?.click();
      return;
    }

    // Delete test case
    const delBtn = e.target.closest('[data-testdel]');
    if (delBtn) {
      const idx = parseInt(delBtn.dataset.testdel, 10);
      if (!isNaN(idx)) {
        if (_editingTestIdx === idx)    _editingTestIdx = -1;
        else if (_editingTestIdx > idx) _editingTestIdx--;
        _tests.splice(idx, 1);
        _saveTests();
        _render();
      }
      return;
    }

    // Edit test case
    const editBtn = e.target.closest('[data-testedit]');
    if (editBtn) {
      const idx = parseInt(editBtn.dataset.testedit, 10);
      if (!isNaN(idx) && _tests[idx]) {
        const test = _tests[idx];
        if (test.mode === 'simple' && test.formState) {
          _mode      = 'simple';
          _formState = {
            ...test.formState,
            extraAttrs:     [...(test.formState.extraAttrs     || [])],
            conditionAttrs: [...(test.formState.conditionAttrs || [])],
          };
        } else if (test.mode === 'xml' && test.xmlInput) {
          _mode     = 'xml';
          _xmlInput = test.xmlInput;
        }
        _editingTestIdx = idx;
        _panel  = 'evaluate';
        _result = null;
        _render();
      }
      return;
    }

    // Cancel editing
    if (e.target.id === 'sim-edit-cancel' || e.target.closest('#sim-edit-cancel')) {
      _editingTestIdx = -1;
      _panel = 'tests';
      _render();
      return;
    }
  }

  function _handleInput(e) {
    if (e.target.id === 'sim-xml-input') _xmlInput = e.target.value;
  }

  function _handleChange(e) {
    // Import file selected
    if (e.target.id === 'sim-tests-import-file') {
      _importTests(e.target.files?.[0]);
      e.target.value = ''; // reset so same file can be re-imported
      return;
    }
    // Category changed → rebuild attrId dropdown with options for new category
    if (e.target.classList.contains('sim-extra-cat')) {
      const row   = e.target.closest('.sim-extra-attr');
      if (!row) return;
      const newCat = e.target.value;
      const atridSel    = row.querySelector('.sim-extra-atrid-sel');
      const atridCustom = row.querySelector('.sim-extra-atrid');
      if (atridSel) {
        atridSel.innerHTML = _simAttrIdOpts(newCat, '');
        if (atridCustom) atridCustom.style.display = 'none';
      }
      return;
    }
    // AttrId dropdown changed → show/hide custom text input
    if (e.target.classList.contains('sim-extra-atrid-sel')) {
      const row = e.target.closest('.sim-extra-attr');
      if (!row) return;
      const customInput = row.querySelector('.sim-extra-atrid');
      if (customInput) {
        const isCustom = e.target.value === '__custom__';
        customInput.style.display = isCustom ? '' : 'none';
        if (isCustom) { customInput.value = ''; customInput.focus(); }
      }
      return;
    }
  }

  function _captureFormState() {
    return _mode === 'simple' ? {
      ..._formState,
      extraAttrs:     [...(_formState.extraAttrs     || [])],
      conditionAttrs: [...(_formState.conditionAttrs || [])],
    } : null;
  }

  function _promptSaveTest() {
    const validDecisions = ['Permit', 'Deny', 'NotApplicable', 'Indeterminate'];

    if (_editingTestIdx >= 0) {
      // Update existing test case
      const existing = _tests[_editingTestIdx];
      if (!existing) return;
      const defaultExpected = _currentResult()?.decision || existing.expectedDecision || 'Permit';
      const expectedRaw = window.prompt(I18n.t('sim.saveTest.expectedPrompt'), defaultExpected);
      if (expectedRaw === null) return;
      const expected = validDecisions.includes(expectedRaw) ? expectedRaw : existing.expectedDecision;
      // Als neues Objekt, damit ein Ergebnis des alten Requests nicht mehr dazugehört
      _tests[_editingTestIdx] = {
        ...existing,
        mode:             _mode,
        formState:        _captureFormState(),
        xmlInput:         _mode === 'xml' ? _xmlInput : null,
        expectedDecision: expected,
      };
      _saveTests();
      _editingTestIdx = -1;
      _panel = 'tests';
      _render();
      return;
    }

    // Create new test case
    const name = window.prompt(I18n.t('sim.saveTest.namePrompt'), `Test ${_tests.length + 1}`);
    if (!name) return;
    const defaultExpected = _currentResult()?.decision || 'Permit';
    const expectedRaw = window.prompt(I18n.t('sim.saveTest.expectedPrompt'), defaultExpected);
    if (expectedRaw === null) return;
    const expected = validDecisions.includes(expectedRaw) ? expectedRaw : 'Permit';
    _tests.push({
      id:               Date.now().toString(36),
      name,
      mode:             _mode,
      formState:        _captureFormState(),
      xmlInput:         _mode === 'xml' ? _xmlInput : null,
      expectedDecision: expected,
    });
    _saveTests();
    _panel = 'tests';
    _render();
  }

  // ── Public API ────────────────────────────────────────────────────────

  function init(container, getPolicy, getNodeEditor) {
    _container     = container;
    _getPolicy     = getPolicy;
    _getNodeEditor = getNodeEditor || null;
    // Note: _result is intentionally NOT reset here so trace persists across tab switches
    _render();
    if (!_i18nRegistered) {
      document.addEventListener('i18n:change', refresh);
      _i18nRegistered = true;
    }
    // Re-apply trace to node canvas if result exists (user switched tabs and back)
    const ne = _getNodeEditor ? _getNodeEditor() : null;
    if (ne && ne.setTraceResult) ne.setTraceResult(_currentResult());
  }

  function refresh() {
    if (!_container) return;
    _render();
  }

  return { init, refresh };

})();

export { PolicySimulator };
