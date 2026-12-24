'use strict';

// ================================================================
//  POLICY MODEL — Prüfung von Policy-Daten aus fremden Quellen
//  Share-Links, sessionStorage und importierte Testfälle enthalten
//  beliebiges JSON. Diese Funktionen bauen daraus eine Kopie, die nur
//  bekannte Felder mit bekannten Typen enthält. Bei einer unzulässigen
//  Struktur werfen sie einen Fehler, statt Teile wegzulassen: Eine
//  fehlende Bedingung würde die Policy unbemerkt erweitern.
// ================================================================

const MATCH_CATEGORIES = ['subject', 'resource', 'action'];
const VALUE_TYPES      = ['simple', 'cv', 'ii'];
const EFFECTS          = ['Permit', 'Deny'];
const DECISIONS        = ['Permit', 'Deny', 'NotApplicable', 'Indeterminate'];

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function requireObject(v, what) {
  if (!isPlainObject(v)) throw new Error(`Invalid ${what}`);
  return v;
}

function requireArray(v, what) {
  if (!Array.isArray(v)) throw new Error(`Invalid ${what}`);
  return v;
}

// Text oder Zahl → String, fehlend → '', alles andere ist ein Fehler.
function toText(v) {
  if (v === undefined || v === null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  throw new Error('Invalid text value');
}

function oneOf(v, allowed, fallback, what) {
  if (v === undefined || v === null || v === '') return fallback;
  if (!allowed.includes(v)) throw new Error(`Invalid ${what}`);
  return v;
}

// Effect einer Regel aus einer Quelle, die nicht abgewiesen werden kann (z. B. geparstes XML):
// Alles außer „Permit" gilt als Deny, damit ein unbekannter Wert nie Zugriff erlaubt.
function normalizeEffect(v) {
  return v === undefined || v === null || v === '' || v === 'Permit' ? 'Permit' : 'Deny';
}

function sanitizeMatch(m) {
  requireObject(m, 'match');
  if (!MATCH_CATEGORIES.includes(m.cat)) throw new Error('Invalid match category');
  return {
    cat:          m.cat,
    attributeId:  toText(m.attributeId),
    matchId:      toText(m.matchId),
    dataType:     toText(m.dataType),
    valueType:    oneOf(m.valueType, VALUE_TYPES, 'simple', 'value type'),
    value:        toText(m.value),
    cvCode:       toText(m.cvCode),
    cvCodeSystem: toText(m.cvCodeSystem),
    iiRoot:       toText(m.iiRoot),
  };
}

function sanitizeTarget(t) {
  requireObject(t, 'target');
  return {
    groups: requireArray(t.groups, 'target groups').map(g => ({
      matches: requireArray(requireObject(g, 'target group').matches, 'matches').map(sanitizeMatch),
    })),
  };
}

function sanitizeCondition(c) {
  requireObject(c, 'condition');
  return {
    functionId:     toText(c.functionId),
    functionCustom: toText(c.functionCustom),
    arg1Cat:        toText(c.arg1Cat),
    arg1AttrId:     toText(c.arg1AttrId),
    arg1DataType:   toText(c.arg1DataType),
    arg2Value:      toText(c.arg2Value),
    arg2DataType:   toText(c.arg2DataType),
  };
}

function sanitizeRule(r) {
  requireObject(r, 'rule');
  return {
    id:          toText(r.id),
    effect:      oneOf(r.effect, EFFECTS, 'Permit', 'effect'),
    description: toText(r.description),
    target:      sanitizeTarget(r.target),
    conditions:  requireArray(r.conditions || [], 'conditions').map(sanitizeCondition),
    conditionOp: oneOf(r.conditionOp, ['AND', 'OR'], 'AND', 'condition operator'),
  };
}

function _sanitizeHeader(p) {
  requireObject(p, 'policy');
  return {
    id:           toText(p.id),
    version:      oneOf(p.version, ['2.0', '3.0'], '2.0', 'version'),
    description:  toText(p.description),
    combiningAlg: toText(p.combiningAlg),
    target:       sanitizeTarget(p.target),
  };
}

function sanitizePolicy(p) {
  return { ..._sanitizeHeader(p), rules: requireArray(p.rules, 'rules').map(sanitizeRule) };
}

function sanitizePolicySet(ps) {
  return { ..._sanitizeHeader(ps), policies: requireArray(ps.policies, 'policies').map(sanitizePolicy) };
}

export {
  MATCH_CATEGORIES, VALUE_TYPES, EFFECTS, DECISIONS,
  isPlainObject, requireObject, requireArray, toText, oneOf,
  normalizeEffect, sanitizeMatch, sanitizeTarget, sanitizeCondition, sanitizeRule,
  sanitizePolicy, sanitizePolicySet,
};
