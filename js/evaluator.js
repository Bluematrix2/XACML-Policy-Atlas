'use strict';

// ================================================================
//  EVALUATOR — wertet eine Policy des Creators gegen einen Request aus
//  Dreiwertige Logik: true | false | null (nicht bestimmbar).
//  Was hier nicht ausgewertet werden kann, führt zu „Indeterminate" und
//  einem Hinweis, nie zu einer erfundenen Entscheidung.
// ================================================================

import { condCatToKey, RULE_COMBINING_ALGS } from './constants.js';
import {
  activeGroups, matchHasValue, matchValueText, conditionFunction,
  effectiveAttributeId, effectiveMatchId, exprText, splitList, shortName,
} from './policy-model.js';

const REQUEST_CATEGORIES = ['subject', 'resource', 'action', 'environment'];

// ── Request ─────────────────────────────────────────────────────────────
// { Kategorie: { AttributeId: [Werte] } }. Attribut-IDs sind freie Texte, deshalb ohne Prototyp.

function emptyRequest() {
  return Object.fromEntries(REQUEST_CATEGORIES.map(cat => [cat, Object.create(null)]));
}

function addAttribute(request, cat, attrId, value) {
  if (!REQUEST_CATEGORIES.includes(cat) || !attrId) return;
  const values = request[cat][attrId] || (request[cat][attrId] = []);
  const text = value.trim(); // wie bei den Werten der Policy
  if (!values.includes(text)) values.push(text);
}

const valuesOf = (request, cat, attrId) => (REQUEST_CATEGORIES.includes(cat) && request[cat][attrId]) || [];

// ── Vergleichsfunktionen ────────────────────────────────────────────────

// Wert als vergleichbare Zahl bzw. Zeichenkette oder null, wenn er für den Typ ungültig ist
const PARSE = {
  integer: s => (/^[+-]?\d+$/.test(s) ? BigInt(s.replace(/^\+/, '')) : null),
  double:  s => (/^[+-]?(\d+(\.\d*)?|\.\d+)(e[+-]?\d+)?$/i.test(s) ? Number(s) : null),
  boolean: s => ({ true: true, 1: true, false: false, 0: false }[s] ?? null),
  date:    s => {
    const m = /^(\d{4}-\d\d-\d\d)(Z|[+-]\d\d:\d\d)?$/.exec(s);
    return m ? timeOrNull(`${m[1]}T00:00:00${m[2] || 'Z'}`) : null;
  },
  dateTime: s => {
    const m = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?)(Z|[+-]\d\d:\d\d)?$/.exec(s);
    return m ? timeOrNull(m[1] + (m[2] || 'Z')) : null;
  },
};

function timeOrNull(iso) {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
}

function equalAs(type, a, b) {
  const x = PARSE[type](a), y = PARSE[type](b);
  return x === null || y === null ? null : x === y;
}

// Vergleicht zwei Einzelwerte in der Argumentreihenfolge der XACML-Funktion.
async function compare(fnUri, first, second, ctx) {
  const a = first.trim(), b = second.trim();
  const fn = shortName(fnUri);
  switch (fn) {
    case 'string-equal':
      if (a === '*' || b === '*') ctx.note('sim.notice.star');
      return a === b;
    case 'anyURI-equal':             return a === b;
    case 'string-equal-ignore-case': return a.toLowerCase() === b.toLowerCase();
    case 'integer-equal':            return equalAs('integer', a, b);
    case 'double-equal':             return equalAs('double', a, b);
    case 'boolean-equal':            return equalAs('boolean', a, b);
    case 'date-equal':               return equalAs('date', a, b);
    case 'dateTime-equal':           return equalAs('dateTime', a, b);
    case 'string-regexp-match': {
      const result = await ctx.regexTest(a, b);
      if (result === null) ctx.unsupported('sim.notice.regex', { pattern: a });
      return result;
    }
    default:
      ctx.unsupported('sim.notice.function', { name: fnUri });
      return null;
  }
}

// ── Target ──────────────────────────────────────────────────────────────

// Coded Value im Request: „code@codeSystem" oder nur „code"
function compareCv(m, actual, ctx) {
  const at     = actual.indexOf('@');
  const code   = (at < 0 ? actual : actual.slice(0, at)).trim();
  if (code !== m.cvCode.trim()) return false;
  if (at >= 0) return actual.slice(at + 1).trim() === m.cvCodeSystem.trim();
  if (m.cvCodeSystem.trim()) ctx.note('sim.notice.codeSystem');
  return true;
}

function compareMatchValue(m, actual, ctx) {
  const fnUri = effectiveMatchId(m);
  const fn    = shortName(fnUri);
  if (m.valueType === 'cv' && fn === 'CV-equal') return compareCv(m, actual, ctx);
  if (m.valueType === 'ii' && fn === 'II-equal') {
    const root = m.iiRoot.trim();
    return root === '*' || root.toLowerCase() === actual.trim().toLowerCase();
  }
  if (m.valueType !== 'simple') {
    ctx.unsupported('sim.notice.function', { name: fnUri });
    return null;
  }
  return compare(fnUri, m.value, actual, ctx);
}

// UND: false, wenn ein Wert false ist, sonst null, wenn einer unbestimmt ist
const allOf = results => (results.includes(false) ? false : results.includes(null) ? null : true);
// ODER: true, wenn ein Wert true ist, sonst null, wenn einer unbestimmt ist
const anyOf = results => (results.includes(true) ? true : results.includes(null) ? null : false);

async function evaluateMatch(m, request, ctx) {
  const attrId = effectiveAttributeId(m);
  const values = valuesOf(request, m.cat, attrId);
  const results = [];
  for (const v of values) results.push(await compareMatchValue(m, v, ctx));
  const match = values.length ? anyOf(results) : m.mustBePresent ? null : false;
  return { cat: m.cat, attrId, expected: matchValueText(m), actual: values.join(', '), match };
}

// checks[].group und checks[].index verweisen auf target.groups[group].matches[index]
async function evaluateTarget(target, request, ctx) {
  const active = activeGroups(target);
  if (active.length === 0) return { match: true, checks: [] };
  const checks = [], groupResults = [];
  for (const group of active) {
    const results = [];
    for (const [index, m] of group.matches.entries()) {
      if (!matchHasValue(m)) continue;
      const check = await evaluateMatch(m, request, ctx);
      checks.push({ ...check, group: target.groups.indexOf(group), index });
      results.push(check.match);
    }
    groupResults.push(allOf(results));
  }
  return { match: anyOf(groupResults), checks };
}

// ── Condition ───────────────────────────────────────────────────────────

async function evaluateCondition(c, request, ctx) {
  const fnUri    = conditionFunction(c);
  const fn       = shortName(fnUri);
  const values   = valuesOf(request, condCatToKey(c.arg1Cat), c.arg1AttrId);
  const expected = c.arg2Value;
  let match;
  if (!fnUri) {
    ctx.unsupported('sim.notice.noFunction');
    match = null;
  } else if (fn === 'string-at-least-one-member-of') {
    match = splitList(expected).some(v => values.includes(v));
  } else if (values.length !== 1) {
    match = null; // „one-and-only" verlangt genau einen Wert
  } else if (fn === 'string-is-in') {
    match = splitList(expected).includes(values[0]);
  } else {
    match = await compare(fnUri, values[0], expected, ctx);
  }
  return { attrId: c.arg1AttrId, functionId: fnUri, expected, actual: values.join(', '), match };
}

// checks[].index verweist auf rule.conditions[index]
async function evaluateConditions(rule, request, ctx) {
  const checks = [];
  if (rule.conditionExpr) {
    ctx.unsupported('sim.notice.expression');
    checks.push({ expression: exprText(rule.conditionExpr), match: null, index: -1 });
  }
  const own = [];
  for (const [index, c] of rule.conditions.entries()) {
    const check = await evaluateCondition(c, request, ctx);
    checks.push({ ...check, index });
    own.push(check.match);
  }
  if (checks.length === 0) return { match: true, checks };
  // „and" und „or" werten von links nach rechts aus. Ein Fehler vor dem entscheidenden Argument bleibt ein Fehler.
  const decisive = rule.conditionOp === 'OR';
  const first    = own.find(r => r === null || r === decisive);
  const result   = first === undefined ? !decisive : first;
  return { match: rule.conditionExpr ? null : result, checks };
}

// ── Combining Algorithms ────────────────────────────────────────────────
// Regelergebnisse: Permit | Deny | NotApplicable | IndeterminateP | IndeterminateD
// (unbestimmt, hätte Permit bzw. Deny ergeben können)

function overrides(results, strong, strongInd, weak, weakInd) {
  if (results.includes(strong))    return strong;
  if (results.includes(strongInd)) return 'Indeterminate';
  if (results.includes(weak))      return weak;
  if (results.includes(weakInd))   return 'Indeterminate';
  return 'NotApplicable';
}

// unknownEffects: Effects von Regeln, die nur der Simulator nicht auswerten kann. Für den PDP können sie
// zutreffen, deshalb dürfen sie hier nicht wie ein XACML-Fehler als „trifft nicht zu" enden.
function combine(algorithm, results, unknownEffects, ctx) {
  switch (shortName(algorithm)) {
    case 'deny-overrides':
    case 'ordered-deny-overrides':
      return overrides(results, 'Deny', 'IndeterminateD', 'Permit', 'IndeterminateP');
    case 'permit-overrides':
    case 'ordered-permit-overrides':
      return overrides(results, 'Permit', 'IndeterminateP', 'Deny', 'IndeterminateD');
    case 'first-applicable': {
      const first = results.find(r => r !== 'NotApplicable') || 'NotApplicable';
      return first.startsWith('Indeterminate') ? 'Indeterminate' : first;
    }
    case 'deny-unless-permit':
      return results.includes('Permit') ? 'Permit' : unknownEffects.has('Permit') ? 'Indeterminate' : 'Deny';
    case 'permit-unless-deny':
      return results.includes('Deny') ? 'Deny' : unknownEffects.has('Deny') ? 'Indeterminate' : 'Permit';
    default:
      ctx.unsupported('sim.notice.algorithm', { name: algorithm });
      return 'Indeterminate';
  }
}

// ── Policy ──────────────────────────────────────────────────────────────

async function evaluateRule(rule, request, ctx) {
  const target = await evaluateTarget(rule.target, request, ctx);
  const cond   = target.match === true
    ? await evaluateConditions(rule, request, ctx)
    : { match: null, checks: [] };
  const applies = target.match === true ? cond.match : target.match;
  return {
    decision:        applies === true ? rule.effect : applies === false ? 'NotApplicable' : 'Indeterminate',
    targetMatch:     target.match,
    targetChecks:    target.checks,
    conditionMatch:  cond.checks.length ? cond.match : null,
    conditionChecks: cond.checks,
  };
}

// regexTest(pattern, value): Promise<true | false | null>
// Ergebnis: { decision, policyId, combiningAlg, policyTarget, ruleTraces, notices }
// ruleTraces hat für jede Regel genau einen Eintrag in derselben Reihenfolge.
async function evaluatePolicy(policy, request, regexTest) {
  const notices = new Map();
  const ctx = {
    regexTest,
    isUnsupported: false,
    note: (key, params = {}) => notices.set(JSON.stringify([key, params]), { key, params }),
    // Hinweis auf etwas, das ein PDP auswerten würde
    unsupported(key, params) { this.isUnsupported = true; this.note(key, params); },
  };

  const policyTarget  = await evaluateTarget(policy.target, request, ctx);
  const combiningAlg  = policy.combiningAlg || RULE_COMBINING_ALGS[0].value; // Standard wie beim XML-Export
  const firstApplies  = shortName(combiningAlg) === 'first-applicable';
  let   skip          = policyTarget.match === false;
  const results = [], ruleTraces = [], unknownEffects = new Set();
  for (const rule of policy.rules) {
    const trace = {
      ruleId: rule.id, ruleName: rule.description || rule.id, ruleEffect: rule.effect, skipped: skip,
      decision: 'NotApplicable', targetMatch: false, targetChecks: [], conditionMatch: null, conditionChecks: [],
    };
    ruleTraces.push(trace);
    if (skip) continue;
    ctx.isUnsupported = false;
    Object.assign(trace, await evaluateRule(rule, request, ctx));
    if (trace.decision === 'Indeterminate' && ctx.isUnsupported) unknownEffects.add(rule.effect);
    results.push(trace.decision === 'Indeterminate' ? `Indeterminate${rule.effect[0]}` : trace.decision);
    if (firstApplies && trace.decision !== 'NotApplicable') skip = true;
  }

  let decision = 'NotApplicable';
  if (policyTarget.match !== false) decision = combine(combiningAlg, results, unknownEffects, ctx);
  if (policyTarget.match === null && !(policy.version === '3.0' && decision === 'NotApplicable')) decision = 'Indeterminate';
  return {
    decision, policyId: policy.id, combiningAlg,
    policyTarget, ruleTraces, notices: [...notices.values()],
  };
}

export { REQUEST_CATEGORIES, emptyRequest, addAttribute, evaluatePolicy };
