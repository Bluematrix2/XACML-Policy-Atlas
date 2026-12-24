'use strict';

// ================================================================
//  POLICY MODEL — Prüfung von Policy-Daten aus fremden Quellen
//  Share-Links, sessionStorage und importierte Testfälle enthalten
//  beliebiges JSON. Diese Funktionen bauen daraus eine Kopie, die nur
//  bekannte Felder mit bekannten Typen enthält. Bei einer unzulässigen
//  Struktur werfen sie einen Fehler, statt Teile wegzulassen: Eine
//  fehlende Bedingung würde die Policy unbemerkt erweitern.
// ================================================================

import { CONDITION_CATEGORIES, CONDITION_FUNCTIONS, ONE_AND_ONLY_FN } from './constants.js';

const MATCH_CATEGORIES = ['subject', 'resource', 'action'];
const VALUE_TYPES      = ['simple', 'cv', 'ii'];
const EFFECTS          = ['Permit', 'Deny'];
const DECISIONS        = ['Permit', 'Deny', 'NotApplicable', 'Indeterminate'];
const MAX_EXPR_DEPTH   = 100;

const DATA_TYPE_STRING = 'http://www.w3.org/2001/XMLSchema#string';
const FN_1_0            = 'urn:oasis:names:tc:xacml:1.0:function:';
const STRING_IS_IN      = `${FN_1_0}string-is-in`;
const STRING_ANY_MEMBER = `${FN_1_0}string-at-least-one-member-of`;
const STRING_BAG        = `${FN_1_0}string-bag`;
const DEFAULT_ATTR_IDS = {
  subject:  'urn:oasis:names:tc:xacml:1.0:subject:subject-id',
  resource: 'urn:oasis:names:tc:xacml:1.0:resource:resource-id',
  action:   'urn:oasis:names:tc:xacml:1.0:action:action-id',
};
const DEFAULT_MATCH_ID = {
  simple: 'urn:oasis:names:tc:xacml:1.0:function:string-equal',
  cv:     'urn:hl7-org:v3:function:CV-equal',
  ii:     'urn:hl7-org:v3:function:II-equal',
};
const DEFAULT_DATA_TYPE = {
  simple: DATA_TYPE_STRING,
  cv:     'urn:hl7-org:v3#CV',
  ii:     'urn:hl7-org:v3#II',
};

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
    mustBePresent: m.mustBePresent === true,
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

// Eine Funktion außerhalb der Auswahlliste gilt als Freitext:
// functionId '__custom__' und die URI in functionCustom.
function splitFunction(functionId = '', functionCustom = '') {
  if (functionId === '__custom__' || functionId === '' || CONDITION_FUNCTIONS.some(f => f.value === functionId)) {
    return { functionId, functionCustom };
  }
  return { functionId: '__custom__', functionCustom: functionId };
}

function sanitizeCondition(c) {
  requireObject(c, 'condition');
  return {
    ...splitFunction(toText(c.functionId), toText(c.functionCustom)),
    // Leere Angaben bedeuten dasselbe wie der erste Eintrag, den die Auswahlfelder dann anzeigen
    arg1Cat:        toText(c.arg1Cat)      || CONDITION_CATEGORIES[0].value,
    arg1AttrId:     toText(c.arg1AttrId),
    arg1DataType:   toText(c.arg1DataType) || DATA_TYPE_STRING,
    arg2Value:      toText(c.arg2Value),
    arg2DataType:   toText(c.arg2DataType) || DATA_TYPE_STRING,
  };
}

// Ausdrucksbaum einer übernommenen Condition, die das Formular nicht bearbeiten kann.
// Aufbau wie im Ergebnis des XACMLParser, alle Designatoren haben den nodeType „Attr".
function sanitizeExpr(node, depth = 0) {
  requireObject(node, 'expression');
  if (depth > MAX_EXPR_DEPTH) throw new Error('Expression too deep');
  switch (node.nodeType) {
    case 'Apply':
      return {
        nodeType: 'Apply', functionId: toText(node.functionId),
        args: requireArray(node.args, 'arguments').map(a => sanitizeExpr(a, depth + 1)),
      };
    case 'Function':
      return { nodeType: 'Function', functionId: toText(node.functionId) };
    case 'Attr':
      return {
        nodeType: 'Attr', attributeId: toText(node.attributeId), dataType: toText(node.dataType),
        category: toText(node.category), mustBePresent: node.mustBePresent === true,
      };
    case 'Value': {
      const base = { nodeType: 'Value', dataType: toText(node.dataType), dataTypeUri: toText(node.dataTypeUri) };
      if (base.dataType === 'CV') return { ...base, code: toText(node.code), codeSystem: toText(node.codeSystem) };
      if (base.dataType === 'II') return { ...base, root: toText(node.root), extension: toText(node.extension) };
      return { ...base, value: toText(node.value) };
    }
    default:
      throw new Error('Invalid expression');
  }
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
    conditionExpr: r.conditionExpr ? sanitizeExpr(r.conditionExpr) : null,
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

// ── Bedeutung des Modells ───────────────────────────────────────────────
// Export und Simulator benutzen dieselben Funktionen, damit beide dasselbe meinen.

function matchHasValue(m) {
  if (m.valueType === 'cv') return (m.cvCode || '').trim() !== '' || (m.cvCodeSystem || '').trim() !== '';
  if (m.valueType === 'ii') return (m.iiRoot || '').trim() !== '';
  return (m.value || '').trim() !== '';
}

// Gruppen ohne ausgefüllten Match sind unfertige Eingaben und zählen nicht.
function activeGroups(target) {
  return ((target && target.groups) || []).filter(g => g.matches.some(matchHasValue));
}

const _chosen = v => (v && v !== '__custom__' ? v : '');
const effectiveAttributeId = m => _chosen(m.attributeId) || DEFAULT_ATTR_IDS[m.cat];
const effectiveMatchId     = m => _chosen(m.matchId)     || DEFAULT_MATCH_ID[m.valueType || 'simple'];
const effectiveDataType    = m => _chosen(m.dataType)    || DEFAULT_DATA_TYPE[m.valueType || 'simple'];

function conditionFunction(c) {
  return (c.functionId === '__custom__' ? c.functionCustom || '' : c.functionId || '').trim();
}

// Eine Bedingung ohne Funktion ist eine unfertige Eingabe. Sie wegzulassen würde die Regel
// erweitern: Der Export lehnt sie ab, der Simulator wertet sie als unbestimmt.
function hasUnfinishedCondition(rule) {
  return rule.conditions.some(c => conditionFunction(c) === '');
}

// Werteliste „a, b, c" der Mengenfunktionen
function splitList(text) {
  return text.split(',').map(s => s.trim()).filter(Boolean);
}

const apply = (functionId, args) => ({ nodeType: 'Apply', functionId, args });

// Ausdruck einer Formular-Bedingung. Die Mengenfunktionen erwarten als zweites Argument
// eine Menge, at-least-one-member-of auch als erstes.
function simpleConditionToExpr(c) {
  const fn    = conditionFunction(c);
  const attr  = { nodeType: 'Attr', attributeId: c.arg1AttrId, dataType: c.arg1DataType, category: c.arg1Cat, mustBePresent: false };
  const one   = apply(ONE_AND_ONLY_FN[c.arg1DataType] || ONE_AND_ONLY_FN[DATA_TYPE_STRING], [attr]);
  const value = v => ({ nodeType: 'Value', dataType: 'string', dataTypeUri: c.arg2DataType, value: v });
  if (fn === STRING_IS_IN || fn === STRING_ANY_MEMBER) {
    return apply(fn, [fn === STRING_IS_IN ? one : attr, apply(STRING_BAG, splitList(c.arg2Value).map(value))]);
  }
  return apply(fn, [one, value(c.arg2Value.trim())]);
}

// Gesamter Ausdruck der Condition einer Regel oder null
function conditionToExpr(rule) {
  const items   = rule.conditions.map(simpleConditionToExpr);
  const combine = (op, list) => (list.length === 1 ? list[0] : apply(`${FN_1_0}${op}`, list));
  const own     = items.length ? combine(rule.conditionOp === 'OR' ? 'or' : 'and', items) : null;
  const parts   = [rule.conditionExpr, own].filter(Boolean);
  return parts.length ? combine('and', parts) : null;
}

// Letzter Teil einer URI, z. B. „string-equal"
function shortName(uri) {
  return (uri || '').split(/[:/#]/).filter(Boolean).pop() || '';
}

// Lesbare Kurzform eines Ausdrucks
function exprText(node) {
  switch (node.nodeType) {
    case 'Apply':    return `${shortName(node.functionId)}(${node.args.map(exprText).join(', ')})`;
    case 'Function': return shortName(node.functionId);
    case 'Attr':     return `${shortName(node.category)}.${shortName(node.attributeId)}`;
    default:
      if (node.dataType === 'CV') return `"${node.code}@${node.codeSystem}"`;
      if (node.dataType === 'II') return `"${node.root}${node.extension ? '^' + node.extension : ''}"`;
      return `"${node.value}"`;
  }
}

// Wert eines Matches als Text
function matchValueText(m) {
  if (m.valueType === 'cv') return m.cvCodeSystem ? `${m.cvCode}@${m.cvCodeSystem}` : m.cvCode;
  if (m.valueType === 'ii') return m.iiRoot;
  return (m.value || '').trim();
}

export {
  MATCH_CATEGORIES, VALUE_TYPES, EFFECTS, DECISIONS,
  isPlainObject, requireObject, requireArray, toText, oneOf,
  normalizeEffect, sanitizeMatch, sanitizeTarget, sanitizeCondition, sanitizeRule,
  sanitizeExpr, sanitizePolicy, sanitizePolicySet,
  matchHasValue, activeGroups, hasUnfinishedCondition, conditionFunction, conditionToExpr, exprText, matchValueText,
  simpleConditionToExpr, splitFunction, splitList, shortName,
  effectiveAttributeId, effectiveMatchId, effectiveDataType,
};
