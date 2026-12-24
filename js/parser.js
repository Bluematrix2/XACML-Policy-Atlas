'use strict';

// ================================================================
//  UTILS
// ================================================================

// Maskiert HTML-Sonderzeichen für sichere Ausgabe in innerHTML.
function esc(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Gibt nur echte Farbangaben zurück (#rgb, #rrggbb oder Farbname), sonst den Fallback.
// Farben stammen aus Mapping-CSVs und landen in style-Attributen.
function safeColor(color, fallback) {
  const c = String(color == null ? '' : color).trim();
  if (/^#[0-9a-f]{6}$/i.test(c) || /^[a-z]{3,20}$/i.test(c)) return c;
  if (/^#[0-9a-f]{3}$/i.test(c)) return '#' + c.slice(1).replace(/./g, '$&$&');
  return fallback;
}

// Bestimmt anhand der WCAG-Luma-Formel, ob ein Hex-Farbwert als „hell" gilt.
// Wird verwendet, um die Textfarbe auf Chips automatisch auf Schwarz oder Weiß zu setzen.
function isLightColor(hex) {
  try {
    const r = parseInt(hex.slice(1,3), 16);
    const g = parseInt(hex.slice(3,5), 16);
    const b = parseInt(hex.slice(5,7), 16);
    return (r * 299 + g * 587 + b * 114) / 1000 > 155;
  } catch (e) {
    return false;
  }
}

// Gibt das letzte Segment einer URI oder eines Doppelpunkt-getrennten Strings zurück.
// Beispiel: „urn:oasis:names:tc:xacml:1.0:function:string-equal" → „string-equal"
function lastSegment(uri) {
  return (uri || '').split(/[:/]/).filter(Boolean).pop() || uri;
}

// Gibt alle direkten Kind-Elemente mit dem angegebenen localName zurück (namespace-ignorant).
function childrenByName(el, localName) {
  const result = [];
  if (!el) return result;
  for (const child of el.children) {
    if (child.localName === localName) result.push(child);
  }
  return result;
}

// Gibt das erste direkte Kind-Element mit dem angegebenen localName zurück.
function childByName(el, localName) {
  if (!el) return null;
  for (const child of el.children) {
    if (child.localName === localName) return child;
  }
  return null;
}

// Durchsucht den gesamten Teilbaum nach dem ersten Element mit dem angegebenen localName
// (Tiefensuche, gibt beim ersten Treffer zurück).
function descendantByName(el, localName) {
  if (!el) return null;
  for (const child of el.children) {
    if (child.localName === localName) return child;
    const found = descendantByName(child, localName);
    if (found) return found;
  }
  return null;
}

// ================================================================
//  XACML PARSER
// ================================================================

const XACMLParser = (() => {

  // Kategorien der XACML-2.0-Elemente (3.0 nennt die Kategorie im Attribut „Category")
  const CATEGORY_URI = {
    subject:     'urn:oasis:names:tc:xacml:1.0:subject-category:access-subject',
    resource:    'urn:oasis:names:tc:xacml:3.0:attribute-category:resource',
    action:      'urn:oasis:names:tc:xacml:3.0:attribute-category:action',
    environment: 'urn:oasis:names:tc:xacml:3.0:attribute-category:environment',
  };
  const DESIGNATOR_CATEGORY = {
    SubjectAttributeDesignator:     'subject',
    ResourceAttributeDesignator:    'resource',
    ActionAttributeDesignator:      'action',
    EnvironmentAttributeDesignator: 'environment',
  };
  const NODE_TYPE = { subject: 'SubjectAttr', resource: 'ResourceAttr', action: 'ActionAttr', environment: 'EnvAttr' };

  // Elemente, die die Darstellung nicht auswertet. Kommen sie vor, zeigt die Ansicht einen Hinweis.
  const NOT_REPRESENTED = new Set([
    'PolicyIdReference', 'PolicySetIdReference', 'AttributeSelector',
    'VariableDefinition', 'VariableReference',
    'Obligations', 'ObligationExpressions', 'AdviceExpressions', 'PolicyIssuer',
    'CombinerParameters', 'RuleCombinerParameters', 'PolicyCombinerParameters', 'PolicySetCombinerParameters',
  ]);

  // Liest den Wert eines <AttributeValue>-Elements aus.
  // Unterstützt die HL7-Typen CV (CodedValue) und II (InstanceIdentifier)
  // sowie Standard-XACML-Typen (string, anyURI).
  // dataType ist die Kurzform für die Anzeige, dataTypeUri der Originalwert.
  function parseAttributeValue(avEl) {
    if (!avEl) return { dataType: 'string', dataTypeUri: '', value: '' };
    const dataTypeUri = avEl.getAttribute('DataType') || '';

    // HL7 Coded Value — enthält ein <CodedValue code="..." codeSystem="...">-Element
    const cv = descendantByName(avEl, 'CodedValue');
    if (cv) {
      return {
        dataType: 'CV',
        dataTypeUri,
        code: cv.getAttribute('code') || '',
        codeSystem: cv.getAttribute('codeSystem') || ''
      };
    }

    // HL7 Instance Identifier — root='*' bedeutet Wildcard (trifft auf alle zu)
    const ii = descendantByName(avEl, 'InstanceIdentifier');
    if (ii) {
      const root      = ii.getAttribute('root') || '';
      const extension = ii.getAttribute('extension') || '';
      return { dataType: 'II', dataTypeUri, root, extension, isWildcard: root === '*' && !extension };
    }

    return {
      dataType: dataTypeUri.includes('anyURI') ? 'anyURI' : 'string',
      dataTypeUri,
      value: (avEl.textContent || '').trim(),
      hasMarkup: avEl.children.length > 0, // unbekannter strukturierter Wert
    };
  }

  // Ordnet eine Category-URI einer der vier Standardkategorien zu ('' = unbekannt).
  function categoryKey(uri) {
    return ['subject', 'resource', 'action', 'environment'].find(k => uri.includes(k)) || '';
  }

  function parseDesignator(el) {
    if (!el) return { attributeId: '', dataType: '', cat: '', category: '', issuer: '', mustBePresent: false };
    const named    = DESIGNATOR_CATEGORY[el.localName];
    const category = named
      ? (el.getAttribute('SubjectCategory') || CATEGORY_URI[named])
      : (el.getAttribute('Category') || '');
    return {
      attributeId:   el.getAttribute('AttributeId') || '',
      dataType:      el.getAttribute('DataType') || '',
      cat:           named || categoryKey(category),
      category,
      issuer:        el.getAttribute('Issuer') || el.getAttribute('SubjectIssuer') || '',
      mustBePresent: ['true', '1'].includes(el.getAttribute('MustBePresent')),
    };
  }

  const isDesignator = el => el.localName === 'AttributeDesignator' || Object.hasOwn(DESIGNATOR_CATEGORY, el.localName);

  function parseMatch(matchEl) {
    const designator = parseDesignator([...matchEl.children].find(isDesignator));
    return {
      matchId: matchEl.getAttribute('MatchId') || '',
      value:   parseAttributeValue(childByName(matchEl, 'AttributeValue')),
      designator,
      cat:     designator.cat,
    };
  }

  function parseMatchGroup(containerEl, matchLocalName) {
    return childrenByName(containerEl, matchLocalName).map(parseMatch);
  }

  // XACML 2.0: Container → [Gruppe, Match]
  const TARGET_20 = {
    Subjects:     ['Subject',     'SubjectMatch'],
    Resources:    ['Resource',    'ResourceMatch'],
    Actions:      ['Action',      'ActionMatch'],
    Environments: ['Environment', 'EnvironmentMatch'],
  };

  // Ergebnis:
  //   anyOf[]           alle Einträge müssen zutreffen (UND)
  //   anyOf[i][]        mindestens eine Gruppe muss zutreffen (ODER)
  //   anyOf[i][j][]     alle Matches der Gruppe müssen zutreffen (UND)
  // subjects/resources/actions/environments sind daraus abgeleitete Listen je Kategorie
  // für Zusammenfassungen. Die genaue Verknüpfung steht nur in anyOf.
  function parseTarget(targetEl) {
    if (!targetEl) return null;
    const anyOf = [];
    for (const child of targetEl.children) {
      if (Object.hasOwn(TARGET_20, child.localName)) {
        const [group, match] = TARGET_20[child.localName];
        anyOf.push(childrenByName(child, group).map(g => parseMatchGroup(g, match)));
      } else if (child.localName === 'AnyOf') {
        anyOf.push(childrenByName(child, 'AllOf').map(a => parseMatchGroup(a, 'Match')));
      }
    }

    const byCategory = cat => anyOf.flat()
      .map(group => group.filter(m => m.cat === cat))
      .filter(group => group.length > 0);
    return {
      anyOf,
      subjects:     byCategory('subject'),
      resources:    byCategory('resource'),
      actions:      byCategory('action'),
      environments: byCategory('environment'),
    };
  }

  // Parst einen Ausdruck einer Condition rekursiv zu einem Baum
  // (z. B. string-equal(subject-id, "admin")).
  function parseExpression(el) {
    if (el.localName === 'Apply')          return parseApply(el);
    if (el.localName === 'Function')       return { nodeType: 'Function', functionId: el.getAttribute('FunctionId') || '' };
    if (el.localName === 'AttributeValue') return { nodeType: 'Value', ...parseAttributeValue(el) };
    if (isDesignator(el)) {
      const d = parseDesignator(el);
      return { nodeType: NODE_TYPE[d.cat] || 'Attr', ...d };
    }
    return { nodeType: 'Unsupported', name: el.localName };
  }

  function parseApply(applyEl) {
    return {
      nodeType:   'Apply',
      functionId: applyEl.getAttribute('FunctionId') || '',
      args:       [...applyEl.children].filter(c => c.localName !== 'Description').map(parseExpression),
    };
  }

  function parseCondition(condEl) {
    if (!condEl) return null;
    // Ältere Schreibweise: Die Funktion steht direkt an <Condition FunctionId="...">
    if (condEl.hasAttribute('FunctionId')) return parseApply(condEl);
    // Eine Condition hat genau einen Ausdruck. Alles andere darf nicht wie „keine Bedingung" aussehen.
    return condEl.children.length === 1 ? parseExpression(condEl.children[0]) : { nodeType: 'Unsupported', name: 'Condition' };
  }

  function parseRule(ruleEl) {
    const ruleId      = ruleEl.getAttribute('RuleId') || '';
    const effect      = ruleEl.getAttribute('Effect') || 'Permit';
    const descEl      = childByName(ruleEl, 'Description');
    const description = descEl ? (descEl.textContent || '').trim() : '';
    const target      = parseTarget(childByName(ruleEl, 'Target'));
    const condition   = parseCondition(childByName(ruleEl, 'Condition'));
    return { ruleId, effect, description, target, condition };
  }

  // Parst ein <Policy>- oder <PolicySet>-Element. PolicySets können verschachtelt sein.
  function parsePolicyEl(el) {
    const isSet  = el.localName === 'PolicySet';
    const descEl = childByName(el, 'Description');
    const result = {
      rootElement: el.localName,
      policyId:    el.getAttribute(isSet ? 'PolicySetId' : 'PolicyId') || '',
      algorithm:   el.getAttribute(isSet ? 'PolicyCombiningAlgId' : 'RuleCombiningAlgId') || '',
      description: descEl ? (descEl.textContent || '').trim() : '',
      target:      parseTarget(childByName(el, 'Target')),
      rules:       isSet ? [] : childrenByName(el, 'Rule').map(parseRule),
    };
    if (isSet) {
      result.policies = [...el.children]
        .filter(c => c.localName === 'Policy' || c.localName === 'PolicySet')
        .map(parsePolicyEl);
    }
    return result;
  }

  // Zählt Elemente, die im Ergebnis fehlen oder dort mehr bedeuten als in der Policy: { Elementname: Anzahl }
  function countNotRepresented(root) {
    const counts = Object.create(null);
    const count  = name => { counts[name] = (counts[name] || 0) + 1; };
    for (const el of root.getElementsByTagName('*')) {
      // Der Parser vergleicht nur Elementnamen. Elemente eines anderen Namespace gehören nicht zu XACML.
      if (el.namespaceURI !== root.namespaceURI) {
        if (!el.closest('AttributeValue')) count(`{${el.namespaceURI || ''}}${el.localName}`);
      } else if (NOT_REPRESENTED.has(el.localName)) {
        count(el.localName);
      } else if ((el.localName === 'Target' || el.localName === 'Condition')
          && childByName(el.parentElement, el.localName) !== el) {
        count(`${el.localName}[2]`); // Ausgewertet wird nur das erste
      }
    }
    return counts;
  }

  // Haupteinstiegspunkt: parst einen XACML-XML-String und gibt ein
  // normalisiertes Policy-Objekt zurück. Unterstützt Policy und PolicySet
  // in XACML 2.0 und 3.0. Wirft bei ungültigem XML einen Fehler.
  function parse(xmlText, filename) {
    let doc;
    try {
      doc = new DOMParser().parseFromString(xmlText, 'application/xml');
      const err = doc.querySelector('parsererror');
      if (err) throw new Error(err.textContent.split('\n')[0]);
      // Eine DTD kann Attribute und Text ergänzen, die im Dokument nicht stehen
      if (doc.doctype) throw new Error('<!DOCTYPE>');
    } catch (e) {
      throw new Error('XML Parse-Fehler: ' + e.message);
    }

    const root     = doc.documentElement;
    const rootName = root.localName;
    if (rootName !== 'Policy' && rootName !== 'PolicySet') {
      throw new Error(`Kein <Policy>- oder <PolicySet>-Element gefunden (gefunden: <${rootName}>)`);
    }

    const ns     = root.namespaceURI || '';
    const policy = parsePolicyEl(root);
    return {
      ...policy,
      policyId:       policy.policyId || filename,
      filename,
      version:        ns.includes('2.0') ? '2.0' : '3.0',
      notRepresented: countNotRepresented(root),
    };
  }

  return { parse };
})();

// Alle Regeln einer Policy, bei einem PolicySet auch die der eingebetteten Policies
function collectRules(policy) {
  return policy.policies ? policy.policies.flatMap(collectRules) : policy.rules;
}

export { esc, safeColor, isLightColor, lastSegment, childrenByName, childByName, descendantByName, collectRules, XACMLParser };
