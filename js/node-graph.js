'use strict';

// ================================================================
//  NODE GRAPH — Umwandlung zwischen Policy-Modell und Knotengraph
//  Beide Richtungen übernehmen alle Felder unverändert. Teile, für die es
//  keine Knoten gibt (weitere Target-Gruppen, Policy-Target, übernommene
//  Ausdrücke), reisen in den Daten des Regel- bzw. Policy-Knotens mit.
// ================================================================

import { CONDITION_CATEGORIES, CONDITION_DATA_TYPES, CONDITION_FUNCTIONS } from './constants.js';
import {
  requireObject, requireArray, toText, oneOf, EFFECTS, VALUE_TYPES,
  sanitizeTarget, sanitizeExpr, sanitizePolicy, splitFunction, activeGroups,
} from './policy-model.js';

// ── Erlaubte Verbindungsregeln: Quelltyp → erlaubte Zieltypen ───────────
// Definiert die gültige Graphstruktur: Policy → Rule → Subject/Action/Resource/Condition
const ALLOWED_TARGETS = {
  policy:    ['rule'],
  rule:      ['subject', 'action', 'resource', 'condition'],
  subject:   [],
  action:    [],
  resource:  [],
  condition: [],
  note:      [],
};

// ── Node color cycle ────────────────────────────────────────────────────
const NODE_COLORS = ['', 'blue', 'green', 'orange', 'red', 'purple'];

// ── Zulässige Daten je Knotentyp ────────────────────────────────────────
// Der Graph kann aus einem Share-Link stammen. Übernommen werden nur diese Felder.
const MATCH_TEXT_FIELDS = ['attributeId', 'matchId', 'dataType', 'valueType', 'cvCode', 'cvCodeSystem', 'iiRoot'];
const NODE_TEXT_FIELDS = {
  policy:    ['name', 'description', 'version', 'combiningAlg'],
  rule:      ['name', 'description', 'effect'],
  subject:   ['attrType', 'value', ...MATCH_TEXT_FIELDS],
  action:    ['action', 'customAction', ...MATCH_TEXT_FIELDS],
  resource:  ['identifier', ...MATCH_TEXT_FIELDS],
  condition: ['category', 'attribute', 'functionId', 'functionCustom', 'value', 'logic', 'arg1DataType', 'arg2DataType'],
  note:      ['text'],
};
const NODE_FLAG_FIELDS = {
  subject:  ['mustBePresent'],
  action:   ['mustBePresent'],
  resource: ['mustBePresent', 'wildcard'],
};
// Felder mit fester Auswahl. Fehlt der Wert, gilt der erste Eintrag, den auch die Oberfläche anzeigt.
const values = options => options.map(o => o.value);
const NODE_ENUM_FIELDS = {
  version:      ['2.0', '3.0'],
  effect:       EFFECTS,
  valueType:    VALUE_TYPES,
  logic:        ['AND', 'OR'],
  attrType:     ['role', 'id', 'ip', 'dns', 'custom'],
  category:     values(CONDITION_CATEGORIES),
  arg1DataType: values(CONDITION_DATA_TYPES),
  arg2DataType: values(CONDITION_DATA_TYPES),
};
// Strukturierte Daten: Feld → Prüffunktion
const NODE_OBJECT_FIELDS = {
  policy: { target: sanitizeTarget },
  rule:   { extraGroups: groups => sanitizeTarget({ groups }).groups, conditionExpr: expr => sanitizeExpr(expr) },
};
const MAX_NODES = 5000;
const MAX_EDGES = 10000;
// Ein Knoten kann an mehreren Regeln hängen und steht dann mehrfach in der Policy.
const MAX_EXPANDED_LENGTH = 5 * 1024 * 1024;
const KNOWN_ACTIONS       = ['read', 'write', 'delete', 'execute', '*'];

// Baut aus beliebigen Daten einen gültigen Graphen oder wirft einen Fehler.
// Ein unvollständig übernommener Graph könnte mehr erlauben als das Original,
// deshalb wird bei einem Verstoß der ganze Graph abgelehnt.
function sanitizeGraph(raw) {
  requireObject(raw, 'graph');
  const rawNodes = requireArray(raw.nodes, 'nodes');
  const rawEdges = requireArray(raw.edges || [], 'edges');
  if (rawNodes.length === 0 || rawNodes.length > MAX_NODES || rawEdges.length > MAX_EDGES) {
    throw new Error('Invalid graph size');
  }
  const checkId = id => {
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new Error('Invalid id');
    return id;
  };
  const typeById = new Map();
  const nodes = rawNodes.map(n => {
    requireObject(n, 'node');
    const id = checkId(n.id);
    if (typeById.has(id)) throw new Error('Duplicate node id');
    if (!Object.hasOwn(ALLOWED_TARGETS, n.type)) throw new Error('Invalid node type');
    if (!Number.isFinite(n.x) || !Number.isFinite(n.y)) throw new Error('Invalid position');
    typeById.set(id, n.type);

    const src  = requireObject(n.data || {}, 'node data');
    const data = { color: NODE_COLORS.includes(src.color) ? src.color : '' };
    for (const key of NODE_TEXT_FIELDS[n.type]) {
      if (Object.hasOwn(NODE_ENUM_FIELDS, key)) data[key] = oneOf(src[key], NODE_ENUM_FIELDS[key], NODE_ENUM_FIELDS[key][0], key);
      else if (src[key] !== undefined)          data[key] = toText(src[key]);
    }
    for (const key of NODE_FLAG_FIELDS[n.type] || []) data[key] = src[key] === true;
    for (const [key, sanitize] of Object.entries(NODE_OBJECT_FIELDS[n.type] || {})) {
      if (src[key]) data[key] = sanitize(src[key]);
    }
    if (n.type === 'condition') Object.assign(data, splitFunction(data.functionId, data.functionCustom));
    // Eine Aktion außerhalb der Auswahlliste wird als eigener Wert angezeigt
    if (n.type === 'action' && data.action !== 'custom' && !KNOWN_ACTIONS.includes(data.action)) {
      data.customAction = data.action || '';
      data.action       = 'custom';
    }
    if (src._advOpen === true) data._advOpen = true;
    return { id, type: n.type, x: n.x, y: n.y, data };
  });
  // Nur eine Policy wird exportiert. Regeln einer zweiten würden angezeigt, aber fehlen.
  if (nodes.filter(n => n.type === 'policy').length !== 1) throw new Error('Exactly one policy required');

  const connections = new Set();
  const edges = rawEdges.map(e => {
    requireObject(e, 'edge');
    const from = typeById.get(e.fromId), to = typeById.get(e.toId);
    if (!from || !ALLOWED_TARGETS[from].includes(to)) throw new Error('Invalid edge');
    const connection = `${e.fromId} ${e.toId}`;
    if (connections.has(connection)) throw new Error('Duplicate edge');
    connections.add(connection);
    return { id: checkId(e.id), fromId: e.fromId, toId: e.toId };
  });
  _checkConnections(nodes, edges);
  return { nodes, edges };
}

// Prüft die Größe der entstehenden Policy und dass alle Bedingungen einer Regel gleich verknüpft sind
function _checkConnections(nodes, edges) {
  const nodeById    = new Map(nodes.map(n => [n.id, n]));
  const lengthById  = new Map(nodes.map(n => [n.id, JSON.stringify(n.data).length]));
  const logicByRule = new Map();
  let   expanded    = 0;
  for (const { fromId, toId } of edges) {
    expanded += lengthById.get(toId);
    if (expanded > MAX_EXPANDED_LENGTH) throw new Error('Graph too large');
    const { type, data } = nodeById.get(toId);
    if (type !== 'condition') continue;
    if (!logicByRule.has(fromId)) logicByRule.set(fromId, data.logic);
    if (logicByRule.get(fromId) !== data.logic) throw new Error('Mixed condition logic');
  }
}

// ── XACML mappings — aligned with form editor ───────────────────────────
const SUBJECT_ATTR_IDS = {
  role: 'urn:oasis:names:tc:xacml:2.0:subject:role',
  id:   'urn:oasis:names:tc:xacml:1.0:subject:subject-id',
  ip:   'urn:oasis:names:tc:xacml:1.0:subject:authn-locality:ip-address',
  dns:  'urn:oasis:names:tc:xacml:1.0:subject:authn-locality:dns-name',
};
const DATA_TYPE_STR  = 'http://www.w3.org/2001/XMLSchema#string';

// ── Match ↔ Knoten ──────────────────────────────────────────────────────

const chosen = v => (v && v !== '__custom__' ? v : '');

function nodeToMatch({ type, data: d }) {
  const simple = {
    subject:  () => d.value,
    action:   () => (d.action === 'custom' ? d.customAction : d.action),
    resource: () => (d.wildcard ? '*' : d.identifier),
  }[type]() || '';
  const attributeId = type === 'subject' && d.attrType !== 'custom'
    ? (Object.hasOwn(SUBJECT_ATTR_IDS, d.attrType) ? SUBJECT_ATTR_IDS[d.attrType] : SUBJECT_ATTR_IDS.role)
    : d.attributeId || '';
  const valueType = d.valueType || 'simple';
  return {
    cat: type, attributeId, valueType,
    matchId:      chosen(d.matchId),
    dataType:     chosen(d.dataType),
    value:        valueType === 'simple' ? simple : '',
    cvCode:       d.cvCode || '',
    cvCodeSystem: d.cvCodeSystem || '',
    iiRoot:       d.iiRoot || '',
    mustBePresent: d.mustBePresent === true,
  };
}

function matchToNodeData(m) {
  const common = {
    attributeId: m.attributeId, matchId: m.matchId, dataType: m.dataType, valueType: m.valueType,
    cvCode: m.cvCode, cvCodeSystem: m.cvCodeSystem, iiRoot: m.iiRoot, mustBePresent: m.mustBePresent,
  };
  if (m.cat === 'subject') {
    const known = Object.keys(SUBJECT_ATTR_IDS).find(k => SUBJECT_ATTR_IDS[k] === m.attributeId);
    return { ...common, attrType: known || 'custom', value: m.value };
  }
  if (m.cat === 'action') {
    const known = KNOWN_ACTIONS.includes(m.value);
    return { ...common, action: known ? m.value : 'custom', customAction: known ? '' : m.value };
  }
  const wildcard = m.valueType === 'simple' && m.value === '*';
  return { ...common, wildcard, identifier: wildcard ? '' : m.value };
}

// ── Condition ↔ Knoten ──────────────────────────────────────────────────

function nodeToCondition({ data: d }) {
  return {
    functionId:     d.functionId || CONDITION_FUNCTIONS[0].value,
    functionCustom: d.functionCustom || '',
    arg1Cat:        d.category || CONDITION_CATEGORIES[0].value,
    arg1AttrId:     d.attribute || '',
    arg1DataType:   d.arg1DataType || DATA_TYPE_STR,
    arg2Value:      d.value || '',
    arg2DataType:   d.arg2DataType || DATA_TYPE_STR,
  };
}

function conditionToNodeData(c, logic) {
  return {
    category: c.arg1Cat, attribute: c.arg1AttrId, functionId: c.functionId, functionCustom: c.functionCustom,
    value: c.arg2Value, logic, arg1DataType: c.arg1DataType, arg2DataType: c.arg2DataType,
  };
}

// ── Graph → Policy ──────────────────────────────────────────────────────

// Regelknoten der Policy in Reihenfolge der Regeln. Eine nicht verbundene Regel gehört nicht zur Policy.
function policyRuleNodes({ nodes, edges }) {
  const pNode = nodes.find(n => n.type === 'policy');
  if (!pNode) return [];
  const connected = new Set(edges.filter(e => e.fromId === pNode.id).map(e => e.toId));
  return nodes.filter(n => n.type === 'rule' && connected.has(n.id));
}

// Match- bzw. Condition-Knoten einer Regel in Reihenfolge der Modell-Einträge
function ruleChildren({ nodes, edges }, ruleId) {
  const children = edges.filter(e => e.fromId === ruleId).map(e => nodes.find(n => n.id === e.toId)).filter(Boolean);
  return {
    matches:    children.filter(n => n.type !== 'condition'),
    conditions: children.filter(n => n.type === 'condition'),
  };
}

function graphToPolicy(graph) {
  const pNode = graph.nodes.find(n => n.type === 'policy');
  if (!pNode) return null;
  return sanitizePolicy({
    id:           pNode.data.name,
    version:      pNode.data.version,
    description:  pNode.data.description,
    combiningAlg: pNode.data.combiningAlg,
    target:       pNode.data.target || { groups: [{ matches: [] }] },
    rules: policyRuleNodes(graph).map(rn => {
      const { matches, conditions } = ruleChildren(graph, rn.id);
      return {
        id:          rn.data.name,
        effect:      rn.data.effect,
        description: rn.data.description,
        target:      { groups: [{ matches: matches.map(nodeToMatch) }, ...(rn.data.extraGroups || [])] },
        conditions:  conditions.map(nodeToCondition),
        conditionOp: conditions.length ? conditions[0].data.logic : 'AND',
        conditionExpr: rn.data.conditionExpr,
      };
    }),
  });
}

// ── Policy → Graph ──────────────────────────────────────────────────────

// Geschätzte Höhe je Knotentyp samt Abstand
const NODE_HEIGHT = { subject: 195, resource: 230, action: 230, condition: 430 };
const RULE_HEIGHT = 250, RULE_NOTICE_HEIGHT = 110;

function policyToGraph(policy, uid) {
  const nodes = [], edges = [];
  const add = (type, x, y, data, fromId) => {
    const id = uid();
    nodes.push({ id, type, x, y, data });
    if (fromId) edges.push({ id: uid(), fromId, toId: id });
    return id;
  };
  const p   = sanitizePolicy(policy);
  const pId = add('policy', 30, 60, {
    name: p.id, version: p.version, description: p.description, combiningAlg: p.combiningAlg, target: p.target,
  });
  let ruleY = 40;
  for (const rule of p.rules) {
    const [firstGroup, ...extraGroups] = rule.target.groups;
    const rId = add('rule', 340, ruleY, {
      name: rule.id, description: rule.description, effect: rule.effect,
      extraGroups, conditionExpr: rule.conditionExpr,
    }, pId);
    let childY = ruleY;
    const addChild = (type, data) => { add(type, 660, childY, data, rId); childY += NODE_HEIGHT[type]; };
    (firstGroup ? firstGroup.matches : []).forEach(m => addChild(m.cat, matchToNodeData(m)));
    rule.conditions.forEach(c => addChild('condition', conditionToNodeData(c, rule.conditionOp)));
    const noticeCount = (activeGroups({ groups: extraGroups }).length ? 1 : 0) + (rule.conditionExpr ? 1 : 0);
    ruleY = Math.max(ruleY + RULE_HEIGHT + noticeCount * RULE_NOTICE_HEIGHT, childY + 30);
  }
  return { nodes, edges };
}

export {
  ALLOWED_TARGETS, NODE_COLORS,
  sanitizeGraph, graphToPolicy, policyToGraph, policyRuleNodes, ruleChildren,
};
