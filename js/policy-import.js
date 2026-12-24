'use strict';

// ================================================================
//  POLICY IMPORT — Ergebnis des XACMLParser → Creator-Modell
//  Der Creator kennt nur einen Teil von XACML. Was er nicht abbilden
//  kann, wird gemeldet und nicht stillschweigend weggelassen.
// ================================================================

import { CONDITION_CATEGORIES, CONDITION_DATA_TYPES } from './constants.js';
import {
  MATCH_CATEGORIES, matchHasValue, normalizeEffect, sanitizeExpr, simpleConditionToExpr, splitFunction,
} from './policy-model.js';

const MAX_GROUPS  = 256;
const MAX_MATCHES = 20000; // in der ganzen Policy nach dem Ausmultiplizieren

const CAT_URI = {
  subject:  CONDITION_CATEGORIES[0].value,
  resource: CONDITION_CATEGORIES[1].value,
  action:   CONDITION_CATEGORIES[2].value,
};

// Fehlen diese Elemente, entscheidet die Policy weiterhin gleich oder nur im Zusammenspiel
// mit dem PEP anders. Alle anderen nicht darstellbaren Teile verhindern den Import.
const OPTIONAL_ELEMENTS = new Set([
  'VariableDefinition', // ohne VariableReference wirkungslos, diese verhindert den Import
  'Obligations', 'ObligationExpressions', 'AdviceExpressions', 'PolicyIssuer',
]);

class ImportError extends Error {
  constructor(reasons) {
    super(reasons.join(', '));
    this.reasons = reasons;
  }
}

// Gesammelte Gründe gegen den Import
class Blocking extends Set {
  matchCount = 0;

  // Pflichtangabe. Ohne sie würde der Creator den Standardwert einsetzen oder den Teil weglassen.
  require(name, value) {
    if (!value.trim() || value === '__custom__') this.add(`${name} "${value}"`);
  }
}

// ── Target ──────────────────────────────────────────────────────────────

function convertMatch(m, blocking) {
  const { designator: d, value: v } = m;
  if (!MATCH_CATEGORIES.includes(m.cat) || d.category !== CAT_URI[m.cat]) blocking.add(`Category ${d.category || '?'}`);
  if (d.issuer) blocking.add('Issuer');
  if (d.dataType !== v.dataTypeUri) blocking.add(`DataType ${v.dataTypeUri} / ${d.dataType}`);
  if (v.hasMarkup) blocking.add(`AttributeValue ${v.dataTypeUri}`);
  if (v.extension) blocking.add('InstanceIdentifier/@extension');

  const valueType = v.dataType === 'CV' ? 'cv' : v.dataType === 'II' ? 'ii' : 'simple';
  blocking.require('MatchId', m.matchId);
  blocking.require('AttributeId', d.attributeId);
  blocking.require('DataType', v.dataTypeUri);
  const match = {
    cat:          m.cat,
    attributeId:  d.attributeId,
    matchId:      m.matchId,
    dataType:     v.dataTypeUri,
    valueType,
    value:        v.value || '',
    cvCode:       v.code || '',
    cvCodeSystem: v.codeSystem || '',
    iiRoot:       v.root || '',
    mustBePresent: d.mustBePresent,
  };
  if (!matchHasValue(match)) blocking.add('AttributeValue ""');
  return match;
}

// Der Creator kennt nur ODER-Gruppen aus UND-Matches. Mehrere AnyOf (UND) werden dazu ausmultipliziert.
function convertTarget(target, blocking) {
  const countMatches = list => list.reduce((n, g) => n + g.length, 0);
  let groups = [[]];
  for (const anyOf of (target ? target.anyOf : [])) {
    if (anyOf.length === 0 || anyOf.some(g => g.length === 0)) { blocking.add('AnyOf/AllOf ∅'); continue; }
    if (groups.length * anyOf.length > MAX_GROUPS) { blocking.add(`Target > ${MAX_GROUPS}`); break; }
    blocking.matchCount += countMatches(groups) * anyOf.length + countMatches(anyOf) * groups.length;
    if (blocking.matchCount > MAX_MATCHES) { blocking.add(`Match > ${MAX_MATCHES}`); break; }
    const converted = anyOf.map(g => g.map(m => convertMatch(m, blocking)));
    groups = groups.flatMap(left => converted.map(right => [...left, ...right]));
  }
  return { groups: groups.map(matches => ({ matches: matches.map(m => ({ ...m })) })) };
}

// ── Condition ───────────────────────────────────────────────────────────

const DESIGNATORS = ['SubjectAttr', 'ResourceAttr', 'ActionAttr', 'EnvAttr', 'Attr'];

function convertExpr(node, blocking) {
  if (DESIGNATORS.includes(node.nodeType)) {
    if (node.issuer) blocking.add('Issuer');
    blocking.require('AttributeId', node.attributeId);
    return { ...node, nodeType: 'Attr' };
  }
  if (node.nodeType === 'Apply' || node.nodeType === 'Function') blocking.require('FunctionId', node.functionId);
  if (node.nodeType === 'Apply') return { ...node, args: node.args.map(a => convertExpr(a, blocking)) };
  if (node.nodeType === 'Value' && node.hasMarkup) blocking.add(`AttributeValue ${node.dataTypeUri}`);
  if (node.nodeType === 'Unsupported') blocking.add(node.name);
  return node;
}

// Bedingung, die das Formular bearbeiten kann, sonst null. Das Attribut ist direkt oder über
// „one-and-only" angegeben, der Vergleichswert als Einzelwert oder als Menge.
// Ob die Zuordnung stimmt, zeigt der Rückweg: Er muss denselben Ausdruck ergeben.
function toSimpleCondition(node) {
  if (node.nodeType !== 'Apply' || node.args.length !== 2) return null;
  const [left, right] = node.args;
  const attr   = left.nodeType  === 'Apply' ? left.args[0] : left;
  const values = right.nodeType === 'Apply' ? right.args   : [right];
  if (attr?.nodeType !== 'Attr' || values.length === 0 || values.some(v => v.nodeType !== 'Value' || v.value === undefined)) return null;

  const known = (list, v) => list.some(o => o.value === v);
  if (!known(CONDITION_CATEGORIES, attr.category) || !known(CONDITION_DATA_TYPES, attr.dataType)
      || !known(CONDITION_DATA_TYPES, values[0].dataTypeUri)) return null;
  const condition = {
    ...splitFunction(node.functionId),
    arg1Cat:      attr.category,
    arg1AttrId:   attr.attributeId,
    arg1DataType: attr.dataType,
    arg2Value:    values.map(v => v.value).join(', '),
    arg2DataType: values[0].dataTypeUri,
  };
  const key = expr => JSON.stringify(sanitizeExpr(expr), (k, v) => (v && v.nodeType === 'Value' ? { ...v, dataType: '' } : v));
  return key(simpleConditionToExpr(condition)) === key(node) ? condition : null;
}

function convertCondition(condition, blocking) {
  const result = { conditions: [], conditionOp: 'AND', conditionExpr: null };
  if (!condition) return result;
  const expr   = convertExpr(condition, blocking);
  const single = toSimpleCondition(expr);
  if (single) return { ...result, conditions: [single] };

  const op = { 'urn:oasis:names:tc:xacml:1.0:function:and': 'AND', 'urn:oasis:names:tc:xacml:1.0:function:or': 'OR' }[expr.functionId];
  if (op && expr.args.length > 1) {
    const list = expr.args.map(toSimpleCondition);
    if (list.every(Boolean)) return { ...result, conditions: list, conditionOp: op };
  }
  if (blocking.size === 0) result.conditionExpr = sanitizeExpr(expr);
  return result;
}

// ── Policy / PolicySet ──────────────────────────────────────────────────

function convertPolicy(p, version, blocking) {
  return {
    id:           p.policyId,
    version,
    description:  p.description,
    combiningAlg: p.algorithm,
    target:       convertTarget(p.target, blocking),
    rules: p.rules.map(r => ({
      id:          r.ruleId,
      effect:      normalizeEffect(r.effect),
      description: r.description,
      target:      convertTarget(r.target, blocking),
      ...convertCondition(r.condition, blocking),
    })),
  };
}

// Liefert { rootType, policy | policySet, omitted }. omitted nennt Elemente, die im Creator fehlen,
// die Entscheidung der Regeln aber nicht ändern. Wirft ImportError, wenn die Policy sonst
// etwas anderes bedeuten würde.
function importPolicy(parsed) {
  const blocking = new Blocking();
  const omitted  = [];
  for (const name of Object.keys(parsed.notRepresented)) {
    if (OPTIONAL_ELEMENTS.has(name)) omitted.push(name); else blocking.add(name);
  }

  const result = { rootType: parsed.rootElement, omitted };
  if (parsed.rootElement === 'PolicySet') {
    if (parsed.policies.some(p => p.rootElement === 'PolicySet')) blocking.add('PolicySet/PolicySet');
    result.policySet = {
      id:           parsed.policyId,
      version:      parsed.version,
      description:  parsed.description,
      combiningAlg: parsed.algorithm,
      target:       convertTarget(parsed.target, blocking),
      policies:     parsed.policies.map(p => convertPolicy(p, parsed.version, blocking)),
    };
  } else {
    result.policy = convertPolicy(parsed, parsed.version, blocking);
  }
  if (blocking.size) throw new ImportError([...blocking]);
  return result;
}

export { importPolicy, ImportError };
