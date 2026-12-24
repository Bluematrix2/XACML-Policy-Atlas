'use strict';

// ================================================================
//  TREE RENDERER
// ================================================================

import { esc, safeColor, isLightColor, lastSegment, collectRules } from './parser.js';
import { LabelMapper, EnforcementMapper } from './mappers.js';
import { I18n } from './i18n.js';

const TreeRenderer = (() => {
  const FALLBACK_COLOR = '#607D8B'; // Grau als Standardfarbe für unbekannte Werte
  const FHIR_VERSION   = 'R4';
  // AttributeId, die FHIR-Ressourcentypen identifiziert (erhält Sonderbehandlung: Link + Enforcement-Info)
  const FHIR_ATTR_ID   = 'http://hl7.org/fhir/resource-types';

  // Link zur FHIR-Spezifikation. Der Ressourcentyp stammt aus der Policy.
  function fhirSpecUrl(type) {
    return `https://hl7.org/fhir/${esc(encodeURIComponent(type.toLowerCase()))}.html`;
  }

  // Instance Identifier in der HL7-Schreibweise root^extension
  function iiLabel({ root, extension }) {
    return extension ? `${root}^${extension}` : root;
  }

  // ── Logic chips ──

  function oderChip() {
    return `<span class="logic-chip oder" tabindex="0" role="img" aria-label="${esc(I18n.t('renderer.oder.label'))}: ${esc(I18n.t('renderer.oder.tooltip'))}">`
         + esc(I18n.t('renderer.oder.label'))
         + `<span class="tooltip" style="min-width:210px">${esc(I18n.t('renderer.oder.tooltip'))}</span>`
         + `</span>`;
  }

  function undChip() {
    return `<span class="logic-chip und" tabindex="0" role="img" aria-label="${esc(I18n.t('renderer.und.label'))}: ${esc(I18n.t('renderer.und.tooltip'))}">`
         + esc(I18n.t('renderer.und.label'))
         + `<span class="tooltip" style="min-width:210px">${esc(I18n.t('renderer.und.tooltip'))}</span>`
         + `</span>`;
  }

  // ── Chip rendering ──

  function chipHtml(label, description, uri, color, prefix, attrHint) {
    const bg = safeColor(color, FALLBACK_COLOR);
    const fg = isLightColor(bg) ? '#212121' : '#ffffff';
    const tooltipParts = [];
    if (attrHint)    tooltipParts.push(`<span class="tooltip-attr">${attrHint}</span>`);
    if (description) tooltipParts.push(esc(description));
    if (uri)         tooltipParts.push(`<span class="tooltip-uri">${esc(uri)}</span>`);
    const tooltip = tooltipParts.length
      ? `<span class="tooltip">${tooltipParts.join('<br>')}</span>` : '';
    return `<span class="chip" tabindex="0" style="background:${bg};color:${fg};border-color:${bg}">`
         + (prefix || '')
         + esc(label)
         + tooltip
         + `</span>`;
  }

  function fallbackChip(uri, attrHint) {
    const parts = [];
    if (attrHint) parts.push(`<span class="tooltip-attr">${attrHint}</span>`);
    if (LabelMapper.isLoaded()) parts.push(I18n.t('renderer.fallback.tooltip'));
    parts.push(`<span class="tooltip-uri">${esc(uri)}</span>`);
    return `<span class="chip fallback" tabindex="0">${esc(uri)}<span class="tooltip">${parts.join('<br>')}</span></span>`;
  }

  // Gibt das fertige HTML-Chip für einen Match-Wert zurück.
  // Priorisierung: CV → II → FHIR-Ressourcentyp (mit Link) → Label-Mapping → Fallback.
  // attrHint wird als Tooltip-Zeile über den eigentlichen Wert gesetzt.
  function valueChip(matchValue, attributeId, attrHint) {
    const { dataType, value, code, codeSystem, isWildcard } = matchValue;
    const isFhir = attributeId === FHIR_ATTR_ID;

    if (dataType === 'CV') {
      const e = LabelMapper.lookupCV(code, codeSystem);
      if (e) return chipHtml(e.label, e.description, `${code}@${codeSystem}`, e.color, null, attrHint);
      return chipHtml(code, `CodeSystem: ${codeSystem}`, `${code}@${codeSystem}`, FALLBACK_COLOR, null, attrHint);
    }

    if (dataType === 'II') {
      if (isWildcard) {
        const wParts = [];
        if (attrHint) wParts.push(`<span class="tooltip-attr">${attrHint}</span>`);
        wParts.push(esc(I18n.t('renderer.wildcard.tooltip')));
        wParts.push(`<span class="tooltip-uri">root=&apos;*&apos;</span>`);
        return `<span class="chip" tabindex="0" style="background:#fff8e1;color:#f57f17;border-color:#ffe082">`
             + `<span class="star">&#x2B50;</span>${esc(I18n.t('renderer.wildcard.label'))}`
             + `<span class="tooltip">${wParts.join('<br>')}</span></span>`;
      }
      return chipHtml(iiLabel(matchValue) || 'II', '', iiLabel(matchValue), '#795548', null, attrHint);
    }

    // string / anyURI
    const v = (value || '').trim();
    const e = LabelMapper.lookup(v);

    if (isFhir) {
      const enfData = EnforcementMapper.isLoaded() ? EnforcementMapper.lookup(v) : null;
      let chipColor = safeColor(e && e.color, '#1565c0');
      if (enfData) {
        const ac = enfData.primaryControl;
        if (ac === 'public') chipColor = '#9E9E9E';
        else if (ac.endsWith('*')) chipColor = '#E65100';
        else chipColor = '#7B1FA2';
      }
      const label = e ? e.label : v;
      const desc  = e ? (e.description || '') : '';
      const bg = chipColor;
      const fg = isLightColor(bg) ? '#212121' : '#ffffff';
      const tooltipParts = [];
      if (attrHint) tooltipParts.push(`<span class="tooltip-attr">${attrHint}</span>`);
      if (desc)     tooltipParts.push(esc(desc));
      tooltipParts.push(`<span class="tooltip-uri">${esc(v)}</span>`);
      tooltipParts.push(`<span class="tooltip-uri" style="color:#80cbc4">${esc(I18n.t('renderer.fhir.spec', { version: FHIR_VERSION }))}</span>`);
      const tooltip = `<span class="tooltip">${tooltipParts.join('<br>')}</span>`;
      const href = fhirSpecUrl(v);
      const chip = `<a class="chip fhir-chip" href="${href}" target="_blank" rel="noopener"`
                 + ` style="background:${bg};color:${fg};border-color:${bg}">`
                 + esc(label) + tooltip + `</a>`;
      const info = enfData
        ? `<span class="enf-info-btn" title="Enforcement-Details: ${esc(v)}" data-app="openEnfPanel" data-arg="${esc(v)}">&#x2139;&#xFE0F;</span>`
        : '';
      return chip + info;
    }

    if (e) return chipHtml(e.label, e.description, v, e.color, null, attrHint);
    return fallbackChip(v, attrHint);
  }

  // ── Vergleichsfunktion und Issuer ──
  // Ein Chip zeigt nur den Wert. Alles, was nicht „ist gleich" bedeutet, muss zusätzlich sichtbar sein.

  const EQUAL_FN = /^urn:(oasis:names:tc:xacml:[\d.]+|hl7-org:v3):function:[A-Za-z0-9]+-equal$/;
  const isFn     = (uri, name) => new RegExp(`^urn:oasis:names:tc:xacml:[\\d.]+:function:${name}$`).test(uri || '');

  // Name der Funktion als Text, '' bei Gleichheit
  function matchFnText(uri) {
    if (EQUAL_FN.test(uri || '')) return '';
    const e = LabelMapper.lookup(uri);
    return e ? e.label : lastSegment(uri) || '?';
  }

  function matchFnHtml(uri) {
    const text = matchFnText(uri);
    return text ? `<span class="cond-fn" title="${esc(uri || '')}">${esc(text)}</span> ` : '';
  }

  function issuerHtml(designator) {
    return designator && designator.issuer
      ? ` <span class="chip-cat">(Issuer: ${esc(designator.issuer)})</span>` : '';
  }

  // Returns plain text label for a matchValue (for summary box)
  function getValueLabel(matchValue) {
    const { dataType, value, code, codeSystem } = matchValue;
    if (dataType === 'CV') {
      const e = LabelMapper.lookupCV(code, codeSystem);
      return e ? e.label : code;
    }
    if (dataType === 'II') return iiLabel(matchValue) || 'II';
    const v = (value || '').trim();
    const e = LabelMapper.lookup(v);
    return e ? e.label : lastSegment(v);
  }

  // ── Match group rendering (outer=ODER, inner=UND) ──
  // Jede Gruppe = eine Zeile von Matches (UND-verknüpft).
  // Mehrere Gruppen werden mit ODER verknüpft (AnyOf/AllOf in XACML).

  function renderMatchGroups(groups, groupLabel, showRawValue = false, showCategory = false) {
    if (!groups || groups.length === 0) return '';

    const groupsHtml = groups.map(group => {
      if (!group || group.length === 0) return '';

      const parts = group.map(match => {
        const attrId    = match.designator ? match.designator.attributeId : '';
        const attrEntry = attrId ? LabelMapper.lookup(attrId) : null;
        const attrLabel = attrEntry ? attrEntry.label : (attrId ? lastSegment(attrId) : '');
        const attrDesc  = attrEntry ? (attrEntry.description || '') : '';
        const attrHint  = attrId
          ? `${attrDesc ? esc(attrDesc) + '<br>' : ''}${esc(attrLabel)} &mdash; <span class="tooltip-uri">${esc(attrId)}</span>`
          : '';
        let hint = attrHint;
        if (showRawValue) {
          const raw = (match.value.value || '').trim();
          if (raw) {
            const rawLine = `<span class="tooltip-raw-value">AttributeValue &mdash; <span class="tooltip-uri">${esc(raw)}</span></span>`;
            hint = rawLine + (hint ? '<br>' + hint : '');
          }
        }
        const cat = showCategory
          ? `<span class="chip-cat">${esc(categoryLabel(match.cat))}</span> ` : '';
        return cat + matchFnHtml(match.matchId) + valueChip(match.value, attrId, hint) + issuerHtml(match.designator);
      });

      return parts.join(undChip());
    });

    const combined = groupsHtml
      .filter(Boolean)
      .map(g => `<span class="or-group">${g}</span>`)
      .join(oderChip());

    return `<div class="match-group">`
         + `<div class="mg-label">${groupLabel}</div>`
         + `<div class="mg-items">${combined}</div>`
         + `</div>`;
  }

  // ── Condition rendering ──

  const ATTR_CLASS = { SubjectAttr: 'cond-subj', ResourceAttr: 'cond-res', ActionAttr: 'cond-act' };

  function condNode(node) {
    if (!node) return '';
    switch (node.nodeType) {
      case 'Apply':   return condApply(node);
      case 'Function': {
        const e = LabelMapper.lookup(node.functionId);
        const label = e ? e.label : lastSegment(node.functionId);
        return `<em>${esc(label)}</em>`;
      }
      case 'SubjectAttr':
      case 'ResourceAttr':
      case 'ActionAttr':
      case 'EnvAttr':
      case 'Attr': {
        const e = LabelMapper.lookup(node.attributeId);
        return `<span class="${ATTR_CLASS[node.nodeType] || 'cond-val'}">${esc(e ? e.label : lastSegment(node.attributeId))}</span>${issuerHtml(node)}`;
      }
      case 'Value': {
        if (node.dataType === 'CV')  return `<span class="cond-val">${esc(node.code)}@${esc(node.codeSystem)}</span>`;
        if (node.dataType === 'II')  return `<span class="cond-val">${esc(iiLabel(node))}</span>`;
        return `<span class="cond-val">${esc((node.value || '').trim())}</span>`;
      }
      case 'Unsupported':
        return `<span class="cond-not">${esc(I18n.t('renderer.cond.unsupported', { name: node.name }))}</span>`;
      default: return '';
    }
  }

  // Wandelt einen XACML Apply-Knoten in lesbares HTML um.
  // Sonderfälle: not → „NICHT(…)", any-of-any → „attr entspricht attr" (oder der Name der Funktion),
  // alle anderen → functionName(arg1, arg2, …).
  function condApply(apply) {
    const fn = apply.functionId || '';

    if (isFn(fn, 'not') && apply.args.length === 1) {
      return `<span class="cond-not">${esc(I18n.t('renderer.not'))}</span>(${condNode(apply.args[0])})`;
    }

    // Lesbare Darstellung: [linkes Attribut] entspricht [rechtes Attribut]
    if (isFn(fn, 'any-of-any') && apply.args.length === 3 && apply.args[0].nodeType === 'Function') {
      const [compareFn, left, right] = apply.args;
      const relation = matchFnHtml(compareFn.functionId)
        || `<em style="color:#9e9e9e">${esc(I18n.t('renderer.entspricht'))}</em> `;
      return `${condNode(left)} ${relation}${condNode(right)}`;
    }

    const e = LabelMapper.lookup(fn);
    const fnLabel = e ? e.label : lastSegment(fn);
    const argStrs = apply.args.map(condNode).filter(Boolean);
    return `<span class="cond-fn">${esc(fnLabel)}</span>(${argStrs.join(', ')})`;
  }

  function renderCondition(cond, effect) {
    if (!cond) return '';

    const isDeny    = effect === 'Deny';
    const impactCls = isDeny ? 'deny' : 'permit';
    const impactIco = isDeny ? '&#x274C;' : '&#x2705;';
    const impactLbl = isDeny ? 'Deny' : 'Permit';

    // Detect top-level NOT (negated condition)
    const isNegated = isFn(cond.functionId, 'not');
    const negHint   = isNegated
      ? ` <span style="font-size:11px;color:#757575;font-weight:400">${esc(I18n.t('renderer.negated'))}</span>`
      : '';

    const impactHtml = `<div class="cond-impact ${impactCls}">`
                     + `${impactIco} ${esc(I18n.t('renderer.impact', { effect: impactLbl }))}`
                     + negHint
                     + `</div>`;

    const condHtml = condNode(cond);

    return `<div class="match-group">`
         + `<div class="mg-label">${esc(I18n.t('renderer.condition'))}</div>`
         + `<div class="condition-block">${impactHtml}${condHtml}</div>`
         + `</div>`;
  }

  // ── Target ──

  const CATEGORY_LABEL_KEY = {
    subject:     'renderer.who',
    resource:    'renderer.resources',
    action:      'renderer.action',
    environment: 'renderer.environment',
  };

  function categoryLabel(cat) {
    return I18n.t(CATEGORY_LABEL_KEY[cat] || 'renderer.otherCategory');
  }

  const hasTargetContent = target => !!target && target.anyOf.some(groups => groups.some(g => g.length > 0));

  // Jeder Block muss zutreffen (UND). Enthält ein Block mehrere Gruppen aus verschiedenen
  // Kategorien, lässt er sich nicht nach Kategorien trennen und wird als Kombination gezeigt.
  function renderTarget(target) {
    if (!target) return '';
    return target.anyOf.map(groups => {
      const cats = [...new Set(groups.flat().map(m => m.cat))];
      if (cats.length <= 1) {
        return renderMatchGroups(groups, esc(categoryLabel(cats[0])), cats[0] === 'action');
      }
      if (groups.length === 1) {
        return cats.map(cat =>
          renderMatchGroups([groups[0].filter(m => m.cat === cat)], esc(categoryLabel(cat)), cat === 'action')
        ).join('');
      }
      return renderMatchGroups(groups, esc(I18n.t('renderer.combined')), true, true);
    }).join('');
  }

  // Hinweis auf Teile der Policy, die diese Ansicht nicht auswertet
  function renderNotRepresented(policy) {
    const entries = Object.entries(policy.notRepresented || {});
    if (entries.length === 0) return '';
    const list = entries.map(([name, n]) => `${name} (${n})`).join(', ');
    return `<div class="policy-notice" role="note">${esc(I18n.t('renderer.notRepresented', { list }))}</div>`;
  }

  // ── Algorithm chip ──

  function renderAlgo(algoUri) {
    const e = LabelMapper.lookup(algoUri);
    const label = e ? e.label : lastSegment(algoUri);
    const desc  = e ? e.description : '';
    const tip   = `${desc ? esc(desc) + '<br>' : ''}<span class="tooltip-uri">${esc(algoUri)}</span>`;
    return `<span class="algo-chip" tabindex="0">&#x2699;&#xFE0F; ${esc(label)}`
         + `<span class="tooltip">${tip}</span></span>`;
  }

  // ── Summary box ──

  // Erstellt die kompakte Zusammenfassungsbox oben in jedem Policy-Panel.
  // Zeigt Typ (Policy/PolicySet), Regel-Anzahl, beteiligte Rollen,
  // FHIR-Ressourcentypen mit Zugriffsmodus sowie Enforcement-Zähler.
  function renderSummaryBox(policy) {
    // Bei PolicySet: Regeln aus allen Kind-Policies zusammenführen
    const allRules    = collectRules(policy);
    const permitCount = allRules.filter(r => r.effect !== 'Deny').length;
    const denyCount   = allRules.filter(r => r.effect === 'Deny').length;

    // Collect subjects/roles from policy target
    const subjectLabels = [];
    if (policy.target && policy.target.subjects) {
      for (const group of policy.target.subjects) {
        for (const match of group) {
          const label = [matchFnText(match.matchId), getValueLabel(match.value)].filter(Boolean).join(' ');
          if (label && !subjectLabels.includes(label)) subjectLabels.push(label);
        }
      }
    }

    // Detect wildcard-policy
    const isStarPolicy = (policy.target && policy.target.resources || []).some(
      group => group.some(m => m.value && m.value.isWildcard)
    );

    // Collect FHIR resources and their access modes from rules
    const fhirResMap = new Map(); // Anzeigename → { type, modes: Set<'read'|'write'> }
    for (const rule of allRules) {
      if (!rule.target) continue;
      const actions = (rule.target.actions || []).flatMap(ag => ag.map(m => (m.value.value || '').toLowerCase()));
      const hasRead  = actions.some(a => a.includes('view') || a.includes('retrieve') || a.includes('query') || a.includes('response'));
      const hasWrite = actions.some(a =>
        a.includes('add-clinical') || a.includes('register') || a.includes('provide') ||
        a.includes('delete') || a.includes('update') || a.includes('remove')
      );
      for (const group of (rule.target.resources || [])) {
        for (const match of group) {
          if (match.designator && match.designator.attributeId === FHIR_ATTR_ID) {
            const type = (match.value.value || '').trim();
            if (!type) continue;
            const label = [matchFnText(match.matchId), type].filter(Boolean).join(' ');
            if (!fhirResMap.has(label)) fhirResMap.set(label, { type, modes: new Set() });
            if (hasRead)  fhirResMap.get(label).modes.add('read');
            if (hasWrite) fhirResMap.get(label).modes.add('write');
          }
        }
      }
    }

    let html = `<div class="summary-box">`;
    html += `<div class="summary-box-title">${esc(I18n.t('renderer.summary.title'))}</div>`;

    // Policy type (Policy vs PolicySet)
    html += `<div class="summary-row">`;
    html += `<span class="summary-label">${esc(I18n.t('renderer.summary.type'))}</span>`;
    if (policy.rootElement === 'PolicySet') {
      const n = policy.policies ? policy.policies.length : 0;
      html += `<span class="summary-chip" style="background:#7b1fa2;color:#fff;border-color:#7b1fa2">&#x1F4C2; ${esc(I18n.t('renderer.summary.type.policyset', { n }))}</span>`;
    } else {
      html += `<span class="summary-chip" style="background:#1565c0;color:#fff;border-color:#1565c0">&#x1F4C4; ${esc(I18n.t('renderer.summary.type.policy'))}</span>`;
    }
    html += `</div>`;

    // Rule counts
    html += `<div class="summary-row">`;
    html += `<span class="summary-label">${esc(I18n.t('renderer.summary.rules'))}</span>`;
    html += `<span class="summary-chip" style="background:#2e7d32;color:#fff;border-color:#2e7d32">&#x2705; ${permitCount}&nbsp;Permit</span>`;
    html += `<span class="summary-chip" style="background:#c62828;color:#fff;border-color:#c62828">&#x274C; ${denyCount}&nbsp;Deny</span>`;
    html += `</div>`;

    // Subjects / roles
    if (subjectLabels.length > 0) {
      html += `<div class="summary-row">`;
      html += `<span class="summary-label">${esc(I18n.t('renderer.summary.access'))}</span>`;
      html += subjectLabels.map(l => `<span class="summary-chip">&#x1F464; ${esc(l)}</span>`).join('');
      html += `</div>`;
    }

    // FHIR resources
    if (fhirResMap.size > 0) {
      const entries = Array.from(fhirResMap.entries());
      const MAX_SHOW = 5;
      const visible = entries.slice(0, MAX_SHOW);
      const hidden  = entries.slice(MAX_SHOW);
      const togId   = 'smr_' + Math.random().toString(36).slice(2, 7);

      html += `<div class="summary-row">`;
      html += `<span class="summary-label">${esc(I18n.t('renderer.summary.fhir'))}</span>`;

      const renderResChip = ([label, { type, modes }]) => {
        const readOnly = !modes.has('write');
        const badge    = readOnly ? 'READ' : 'READ+WRITE';
        const bColor   = readOnly ? '#1565c0' : '#2e7d32';
        return `<span class="summary-chip">`
             + `<a class="fhir-link" href="${fhirSpecUrl(type)}" target="_blank" rel="noopener" title="FHIR ${FHIR_VERSION}: ${esc(type)}">&#x1F517;</a>`
             + ` ${esc(label)}&nbsp;<span style="color:${bColor};font-size:10px;font-weight:700">${badge}</span>`
             + `</span>`;
      };

      html += visible.map(renderResChip).join('');

      if (hidden.length > 0) {
        html += `<span class="summary-chip summary-chip--more" id="${togId}"`
              + ` data-app="showMoreChips" data-arg="${togId}"`
              + `>${esc(I18n.t('renderer.more', { n: hidden.length }))}</span>`;
        html += hidden.map(e => {
          const chip = renderResChip(e);
          return chip.replace('class="summary-chip"', `class="summary-chip ${togId}" style="display:none"`);
        }).join('');
      }

      html += `</div>`;
    }

    // Enforcement count
    if (EnforcementMapper.isLoaded()) {
      html += `<div class="summary-row">`;
      html += `<span class="summary-label">${esc(I18n.t('renderer.summary.enf'))}</span>`;
      html += `<span class="summary-chip" style="color:#7B1FA2;border-color:#ce93d8">${esc(I18n.t('renderer.summary.enfCount', { n: EnforcementMapper.getCount() }))}</span>`;
      html += `</div>`;
    }

    if (isStarPolicy) {
      html += `<div class="star-hint">${esc(I18n.t('renderer.wildcard.hint'))}</div>`;
    }

    html += `</div>`;
    return html;
  }

  // ── Rule ──

  function renderRule(rule, index) {
    const isDeny    = rule.effect === 'Deny';
    const cls       = isDeny ? 'deny' : 'permit';
    const badge     = isDeny ? 'DENY' : 'PERMIT';
    const titleText = rule.description
      ? esc(rule.description)
      : `<span class="rule-no-desc">${esc(I18n.t('renderer.rule.noDesc', { n: index + 1 }))}</span>`;

    // Plain-text for search
    const searchText = (rule.description || I18n.t('renderer.rule.noDesc', { n: index + 1 })).toLowerCase();

    let body = '';
    if (rule.target)    body += renderTarget(rule.target);
    if (rule.condition) {
      body += renderCondition(rule.condition, rule.effect);
    } else {
      body += `<div class="no-cond-hint">${esc(I18n.t('renderer.noCondHint'))}</div>`;
    }

    const bodyId = `rb_${index}_${Math.random().toString(36).slice(2, 7)}`;

    return `<div class="rule-card ${cls}" data-effect="${cls}" data-search="${esc(searchText)}">`
         + `<div class="rule-hdr" role="button" tabindex="0" aria-expanded="false" aria-controls="${bodyId}" data-app="toggleRule" data-arg="${bodyId}">`
         + `<span class="effect-badge">${badge}</span>`
         + `<span class="rule-title">${titleText}</span>`
         + (body ? `<span class="rule-toggle">&#x25B6;</span>` : '')
         + `</div>`
         + (body ? `<div class="rule-body" id="${bodyId}">${body}</div>` : '')
         + `</div>`;
  }

  function policySetBadge() {
    return `<span style="font-size:10px;color:#7b1fa2;border:1px solid #ce93d8;border-radius:3px;padding:1px 5px;font-weight:700">PolicySet</span>`;
  }

  // ── Sub-policy section (child <Policy> inside a <PolicySet>) ──

  function renderSubPolicy(subPolicy, index) {
    const shortId = subPolicy.policyId ? subPolicy.policyId.split(':').pop() : `Policy ${index + 1}`;
    const isSet   = subPolicy.rootElement === 'PolicySet';
    const rules   = collectRules(subPolicy);
    const pCount  = rules.filter(r => r.effect !== 'Deny').length;
    const dCount  = rules.filter(r => r.effect === 'Deny').length;

    let html = `<div class="sub-policy">`;
    html += `<div class="sub-policy-hdr">`;
    html += `<span class="sub-policy-num">${String(index + 1).padStart(2, '0')}</span>`;
    html += `<div class="sub-policy-info">`;
    html += `<span class="sub-policy-id">${esc(shortId)}</span>`;
    if (subPolicy.description) html += `<span class="sub-policy-desc">${esc(subPolicy.description)}</span>`;
    html += `</div>`;
    html += `<div class="sub-policy-badges">`;
    if (isSet) html += policySetBadge();
    html += renderAlgo(subPolicy.algorithm);
    html += `<span style="color:#2e7d32;font-size:12px;font-weight:700">&#x2705;&nbsp;${pCount}P</span>`;
    html += `<span style="color:#c62828;font-size:12px;font-weight:700">&#x274C;&nbsp;${dCount}D</span>`;
    html += `</div>`;
    html += `</div>`;

    if (hasTargetContent(subPolicy.target)) html += renderTarget(subPolicy.target);

    if (isSet) subPolicy.policies.forEach((sp, i) => { html += renderSubPolicy(sp, i); });
    else       subPolicy.rules.forEach((rule, i) => { html += renderRule(rule, i); });
    html += `</div>`;
    return html;
  }

  // ── Full policy (accordion wrapper) ──

  function render(policy) {
    const allRules    = collectRules(policy);
    const permitCount = allRules.filter(r => r.effect !== 'Deny').length;
    const denyCount   = allRules.filter(r => r.effect === 'Deny').length;
    const shortId     = policy.policyId.split(':').pop();
    const bodyId      = 'accb_' + Math.random().toString(36).slice(2, 7);

    // Accordion header
    let html = `<div class="acc-panel">`;
    html += `<div class="acc-hdr is-open" role="button" tabindex="0" aria-expanded="true" aria-controls="${bodyId}" data-app="toggleAccordion" data-arg="${bodyId}">`;
    html += `<span class="acc-hdr-icon">&#x1F4CB;</span>`;
    html += `<div class="acc-hdr-info">`;
    html += `<div class="acc-hdr-title">${esc(shortId)}</div>`;
    if (policy.description) {
      html += `<div class="acc-hdr-desc">${esc(policy.description)}</div>`;
    }
    html += `</div>`;
    html += `<div class="acc-hdr-badges">`;
    html += `<span style="color:#2e7d32;font-size:12px;font-weight:700">&#x2705;&nbsp;${permitCount}P</span>`;
    html += `<span style="color:#c62828;font-size:12px;font-weight:700">&#x274C;&nbsp;${denyCount}D</span>`;
    html += renderAlgo(policy.algorithm);
    html += `<span style="font-size:11px;color:#9e9e9e">XACML&nbsp;${policy.version}</span>`;
    if (policy.rootElement === 'PolicySet') {
      html += policySetBadge();
    }
    html += `</div>`;
    html += `<span class="acc-chevron open">&#x25B6;</span>`;
    html += `</div>`; // acc-hdr

    // Accordion body
    html += `<div class="acc-body open" id="${bodyId}">`;
    html += `<div class="acc-inner"><div class="acc-inner-content">`;

    // Summary box
    html += renderSummaryBox(policy);
    html += renderNotRepresented(policy);

    // Policy-level target
    if (hasTargetContent(policy.target)) {
      html += `<div class="policy-target">`;
      html += `<div class="section-label">${esc(I18n.t('renderer.policyTarget'))}</div>`;
      html += renderTarget(policy.target);
      html += `</div>`;
    }

    // Expand/collapse buttons
    html += `<div class="policy-hdr-ctrl">`;
    html += `<button class="ctrl-btn" data-app="expandAll">${esc(I18n.t('renderer.expandAll'))}</button>`;
    html += `<button class="ctrl-btn" data-app="collapseAll">${esc(I18n.t('renderer.collapseAll'))}</button>`;
    html += `</div>`;

    // Rules — for PolicySet render child policies as sections, otherwise flat rules
    if (policy.policies && policy.policies.length > 0) {
      policy.policies.forEach((sp, i) => { html += renderSubPolicy(sp, i); });
    } else {
      policy.rules.forEach((rule, i) => { html += renderRule(rule, i); });
    }

    html += `</div></div></div>`; // acc-inner-content, acc-inner, acc-body
    html += `</div>`; // acc-panel

    return html;
  }

  // ── Public interaction ──

  function toggleAccordion(bodyId, hdrEl) {
    const body = document.getElementById(bodyId);
    if (!body) return;
    const open = body.classList.toggle('open');
    const chevron = hdrEl.querySelector('.acc-chevron');
    if (chevron) chevron.classList.toggle('open', open);
    hdrEl.classList.toggle('is-open', open);
    hdrEl.setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  function toggleRule(bodyId, headerEl) {
    const body = document.getElementById(bodyId);
    if (!body) return;
    const open = body.classList.toggle('open');
    headerEl.setAttribute('aria-expanded', open ? 'true' : 'false');
    const toggle = headerEl.querySelector('.rule-toggle');
    if (toggle) toggle.classList.toggle('open', open);
  }

  // Ein einziger querySelectorAll-Durchlauf statt 5 separater Abfragen.
  // Die CSS-Klasse 'is-open' gilt nur für .acc-hdr, daher gesondert behandelt.
  function expandAll() {
    document.querySelectorAll('.rule-body, .rule-toggle, .acc-body, .acc-chevron').forEach(el => {
      el.classList.add('open');
    });
    document.querySelectorAll('.acc-hdr').forEach(h => h.classList.add('is-open'));
  }

  function collapseAll() {
    document.querySelectorAll('.rule-body, .rule-toggle').forEach(el => {
      el.classList.remove('open');
    });
    // Accordion-Panels selbst bleiben offen, damit Steuerelemente erreichbar bleiben
  }

  // Zeigt die zunächst ausgeblendeten Chips der Zusammenfassung
  function showMoreChips(togId, moreEl) {
    document.querySelectorAll(`.${togId}`).forEach(el => { el.style.display = 'inline-flex'; });
    moreEl.style.display = 'none';
  }

  return { render, toggleAccordion, toggleRule, expandAll, collapseAll, showMoreChips };
})();

export { TreeRenderer };
