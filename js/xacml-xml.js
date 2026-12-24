'use strict';

// ================================================================
//  XACML XML — erzeugt Target und Condition aus dem Creator-Modell
//  Oberste Regel: Das XML bedeutet genau das, was der Creator anzeigt.
//  Lässt sich etwas nicht ausdrücken, wird ein NotExpressibleError geworfen.
// ================================================================

import {
  MATCH_CATEGORIES, activeGroups, matchHasValue,
  effectiveAttributeId, effectiveMatchId, effectiveDataType, conditionToExpr, hasUnfinishedCondition,
} from './policy-model.js';
import { I18n } from './i18n.js';
import { CONDITION_CATEGORIES, RULE_COMBINING_ALGS, POLICY_COMBINING_ALGS } from './constants.js';

// messageKey: i18n-Schlüssel der Meldung für die Oberfläche
class NotExpressibleError extends Error {
  constructor(messageKey) {
    super(messageKey);
    this.messageKey = messageKey;
  }
}

function escXml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// XACML-Namespace-URIs — Auswahl erfolgt über policy.version
const XACML_NS = {
  '2.0': 'urn:oasis:names:tc:xacml:2.0:policy:schema:os',
  '3.0': 'urn:oasis:names:tc:xacml:3.0:core:schema:wd-17',
};

// ── Werte ───────────────────────────────────────────────────────────────

function valueXml(kind, dataType, v, ind) {
  const open = `${ind}<AttributeValue DataType="${escXml(dataType)}"`;
  if (kind === 'cv') {
    return `${open}><CodedValue xmlns="urn:hl7-org:v3" code="${escXml(v.code)}" codeSystem="${escXml(v.codeSystem)}" /></AttributeValue>`;
  }
  if (kind === 'ii') {
    const ext = v.extension ? ` extension="${escXml(v.extension)}"` : '';
    return `${open} xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><InstanceIdentifier xmlns="urn:hl7-org:v3" xsi:type="II" root="${escXml(v.root)}"${ext} /></AttributeValue>`;
  }
  return `${open}>${escXml(v.value)}</AttributeValue>`;
}

// ── Target ──────────────────────────────────────────────────────────────

const CAT_META_20 = {
  subject:  { wrap: 'Subjects',  inner: 'Subject',  match: 'SubjectMatch',  des: 'SubjectAttributeDesignator' },
  resource: { wrap: 'Resources', inner: 'Resource', match: 'ResourceMatch', des: 'ResourceAttributeDesignator' },
  action:   { wrap: 'Actions',   inner: 'Action',   match: 'ActionMatch',   des: 'ActionAttributeDesignator' },
};

const CAT_URI = {
  subject:  CONDITION_CATEGORIES[0].value,
  resource: CONDITION_CATEGORIES[1].value,
  action:   CONDITION_CATEGORIES[2].value,
};

function matchXml(m, ver, ind) {
  const i1   = ind + '  ';
  const dt   = effectiveDataType(m);
  const tag  = ver === '2.0' ? CAT_META_20[m.cat].match : 'Match';
  const des  = ver === '2.0'
    ? `<${CAT_META_20[m.cat].des}`
    : `<AttributeDesignator Category="${CAT_URI[m.cat]}"`;
  const must = m.mustBePresent ? ' MustBePresent="true"' : ver === '2.0' ? '' : ' MustBePresent="false"';
  const v    = { value: (m.value || '').trim(), code: m.cvCode, codeSystem: m.cvCodeSystem, root: m.iiRoot };
  return `${ind}<${tag} MatchId="${escXml(effectiveMatchId(m))}">\n` +
         valueXml(m.valueType, dt, v, i1) + '\n' +
         `${i1}${des} AttributeId="${escXml(effectiveAttributeId(m))}" DataType="${escXml(dt)}"${must}/>\n` +
         `${ind}</${tag}>`;
}

// Zerlegt die Gruppen (ODER) eines Targets in Produkte „Subjects UND Resources UND Actions".
// Nur diese Form gibt es in XACML 2.0. Ein Produkt ist { subject, resource, action },
// je Kategorie eine Liste alternativer Match-Listen; leer = keine Einschränkung.
// Kein aktives Target → [] ; ein Eintrag → direkt darstellbar ; mehrere → nur als ODER mehrerer Targets.
function targetProducts(target) {
  const parts = new Map();
  for (const g of activeGroups(target)) {
    const part = {};
    for (const cat of MATCH_CATEGORIES) part[cat] = g.matches.filter(m => m.cat === cat && matchHasValue(m));
    parts.set(JSON.stringify(part), part);
  }
  const groups = [...parts.values()];
  if (groups.length === 0) return [];

  const toProduct = list => {
    const product = {};
    for (const cat of MATCH_CATEGORIES) {
      const alternatives = [...new Map(list.map(p => [JSON.stringify(p[cat]), p[cat]])).values()];
      product[cat] = alternatives;
    }
    return product;
  };
  const size     = p => MATCH_CATEGORIES.reduce((n, cat) => n * p[cat].length, 1);
  // Eine leere Alternative trifft immer zu, damit entfällt die Einschränkung der Kategorie.
  const simplify = p => Object.fromEntries(
    MATCH_CATEGORIES.map(cat => [cat, p[cat].some(ms => ms.length === 0) ? [] : p[cat]])
  );

  const all = toProduct(groups);
  if (size(all) === groups.length) return [simplify(all)];

  // Kein vollständiges Produkt: Gruppen mit gleichem Subject und gleicher Action zusammenfassen
  const bySubjectAction = new Map();
  for (const p of groups) {
    const key = JSON.stringify([p.subject, p.action]);
    if (!bySubjectAction.has(key)) bySubjectAction.set(key, []);
    bySubjectAction.get(key).push(p);
  }
  return [...bySubjectAction.values()].map(list => simplify(toProduct(list)));
}

function productXml(product, ver, ind) {
  const i1 = ind + '  ', i2 = ind + '    ', i3 = ind + '      ';
  const parts = MATCH_CATEGORIES.filter(cat => product[cat].length > 0).map(cat => {
    const wrap  = ver === '2.0' ? CAT_META_20[cat].wrap  : 'AnyOf';
    const inner = ver === '2.0' ? CAT_META_20[cat].inner : 'AllOf';
    const items = product[cat].map(ms =>
      `${i2}<${inner}>\n${ms.map(m => matchXml(m, ver, i3)).join('\n')}\n${i2}</${inner}>`
    ).join('\n');
    return `${i1}<${wrap}>\n${items}\n${i1}</${wrap}>`;
  });
  return parts.length ? `${ind}<Target>\n${parts.join('\n')}\n${ind}</Target>` : '';
}

function targetXml(target, ver, ind) {
  const products = targetProducts(target);
  if (products.length === 0) return '';
  if (products.length === 1) return productXml(products[0], ver, ind);
  if (ver === '2.0') throw new NotExpressibleError('creator.err.target20');

  const i1 = ind + '  ', i2 = ind + '    ', i3 = ind + '      ';
  const allOfs = activeGroups(target).map(g => {
    const lines = g.matches.filter(matchHasValue).map(m => matchXml(m, ver, i3)).join('\n');
    return `${i2}<AllOf>\n${lines}\n${i2}</AllOf>`;
  }).join('\n');
  return `${ind}<Target>\n${i1}<AnyOf>\n${allOfs}\n${i1}</AnyOf>\n${ind}</Target>`;
}

// Targets einer Regel. In XACML 2.0 wird ein nicht darstellbares ODER auf mehrere Regeln
// mit gleichem Effect verteilt, das ergibt bei allen Combining-Algorithmen für Regeln dasselbe.
function ruleTargetsXml(target, ver, ind) {
  if (ver !== '2.0') return [targetXml(target, ver, ind)];
  const products = targetProducts(target);
  return products.length === 0 ? [''] : products.map(p => productXml(p, ver, ind));
}

// ── Condition ───────────────────────────────────────────────────────────

const DESIGNATOR_20 = {
  [CONDITION_CATEGORIES[0].value]: 'SubjectAttributeDesignator',
  [CONDITION_CATEGORIES[1].value]: 'ResourceAttributeDesignator',
  [CONDITION_CATEGORIES[2].value]: 'ActionAttributeDesignator',
  [CONDITION_CATEGORIES[3].value]: 'EnvironmentAttributeDesignator',
};

function exprXml(node, ver, ind) {
  switch (node.nodeType) {
    case 'Apply': {
      const open = `${ind}<Apply FunctionId="${escXml(node.functionId)}"`;
      return node.args.length === 0 ? `${open}/>`
        : `${open}>\n${node.args.map(a => exprXml(a, ver, ind + '  ')).join('\n')}\n${ind}</Apply>`;
    }
    case 'Function':
      return `${ind}<Function FunctionId="${escXml(node.functionId)}"/>`;
    case 'Value': {
      const kind = node.dataType === 'CV' ? 'cv' : node.dataType === 'II' ? 'ii' : 'simple';
      return valueXml(kind, node.dataTypeUri, node, ind);
    }
    case 'Attr': {
      let tag = `AttributeDesignator Category="${escXml(node.category)}"`;
      if (ver === '2.0') {
        tag = DESIGNATOR_20[node.category];
        if (!tag) throw new NotExpressibleError('creator.err.category20');
      }
      return `${ind}<${tag} AttributeId="${escXml(node.attributeId)}" DataType="${escXml(node.dataType)}" MustBePresent="${node.mustBePresent}"/>`;
    }
    default:
      throw new Error(`Unknown expression: ${node.nodeType}`);
  }
}

function conditionXml(rule, ver, ind) {
  if (hasUnfinishedCondition(rule)) throw new NotExpressibleError('creator.err.conditionFunction');
  const expr = conditionToExpr(rule);
  return expr ? `${ind}<Condition>\n${exprXml(expr, ver, ind + '  ')}\n${ind}</Condition>` : '';
}

// ── Policy / PolicySet ──────────────────────────────────────────────────

const comment     = key => `<!-- ${I18n.t(key).replace(/[<>]/g, '')} -->`;
const description = (text, ind) => (text.trim() ? `${ind}<Description>${escXml(text)}</Description>` : '');

// Hängt eine Nummer an, falls die RuleId schon vergeben ist
function uniqueId(id, used) {
  let result = id;
  for (let n = 1; used.has(result); n++) result = `${id}-${n}`;
  used.add(result);
  return result;
}

function ruleXml(rule, ver, ind, usedIds) {
  const i1      = ind + '  ';
  const targets = ruleTargetsXml(rule.target, ver, i1);
  const cond    = conditionXml(rule, ver, i1);
  const rules   = targets.map((target, n) => {
    const id    = n === 0 ? rule.id : uniqueId(`${rule.id}-${n + 1}`, usedIds);
    const parts = [description(rule.description, i1), target, cond].filter(Boolean);
    return [`${ind}<Rule Effect="${escXml(rule.effect)}" RuleId="${escXml(id)}">`, ...parts, `${ind}</Rule>`].join('\n');
  });
  if (rules.length > 1) rules.unshift(ind + comment('creator.xml.split'));
  return rules.join('\n');
}

// root: Attribut xmlns ausgeben
function policyXml(p, ver, ind = '', root = true) {
  const i1      = ind + '  ';
  const usedIds = new Set(p.rules.map(r => r.id));
  const parts   = [
    description(p.description, i1),
    targetXml(p.target, ver, i1),
    ...(p.rules.length ? p.rules.map(r => ruleXml(r, ver, i1, usedIds)) : [i1 + comment('creator.rules.empty')]),
  ].filter(Boolean);
  return `${ind}<Policy${root ? ` xmlns="${XACML_NS[ver]}"` : ''}\n` +
         `${ind}        PolicyId="${escXml(p.id || 'neue-policy')}"\n` +
         `${ind}        RuleCombiningAlgId="${escXml(p.combiningAlg || RULE_COMBINING_ALGS[0].value)}"\n` +
         `${ind}        Version="1.0">\n\n${parts.join('\n\n')}\n\n${ind}</Policy>`;
}

// Eingebettete Policies haben immer die Version des PolicySets: Ein Dokument hat nur einen Namespace.
function policySetXml(ps, ver) {
  const parts = [
    description(ps.description, '  '),
    targetXml(ps.target, ver, '  '),
    ...(ps.policies.length ? ps.policies.map(p => policyXml(p, ver, '  ', false)) : ['  ' + comment('creator.ps.policy.empty')]),
  ].filter(Boolean);
  return `<PolicySet xmlns="${XACML_NS[ver]}"\n` +
         `           PolicySetId="${escXml(ps.id || 'neue-policyset')}"\n` +
         `           PolicyCombiningAlgId="${escXml(ps.combiningAlg || POLICY_COMBINING_ALGS[0].value)}"\n` +
         `           Version="1.0">\n\n${parts.join('\n\n')}\n\n</PolicySet>`;
}

export { NotExpressibleError, policyXml, policySetXml };
