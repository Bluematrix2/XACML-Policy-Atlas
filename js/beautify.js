'use strict';

// ================================================================
//  BEAUTIFY — rückt XML ein, ohne den Inhalt zu ändern
//  Umgebrochen werden nur Elemente, die ausschließlich andere Elemente
//  enthalten. Text, CDATA, Kommentare und leere Werte bleiben erhalten.
// ================================================================

const escText = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r/g, '&#13;');
const escAttr = s => escText(s).replace(/"/g, '&quot;').replace(/\t/g, '&#9;').replace(/\n/g, '&#10;');

const isBlankText = n => n.nodeType === Node.TEXT_NODE && !/[^ \t\r\n]/.test(n.data);

// Leerraum zwischen Elementen darf geändert werden, Leerraum als einziger Inhalt nicht.
function isElementOnly(el) {
  const nodes = [...el.childNodes];
  return nodes.some(n => n.nodeType === Node.ELEMENT_NODE)
      && nodes.every(n => isBlankText(n) || [Node.ELEMENT_NODE, Node.COMMENT_NODE, Node.PROCESSING_INSTRUCTION_NODE].includes(n.nodeType))
      && el.getAttribute('xml:space') !== 'preserve';
}

function serialize(node, depth, pretty) {
  switch (node.nodeType) {
    case Node.TEXT_NODE:                   return escText(node.data);
    case Node.CDATA_SECTION_NODE:          return `<![CDATA[${node.data}]]>`;
    case Node.COMMENT_NODE:                return `<!--${node.data}-->`;
    case Node.PROCESSING_INSTRUCTION_NODE: return `<?${node.target}${node.data ? ' ' + node.data : ''}?>`;
    case Node.ELEMENT_NODE:                break;
    default:                               throw new Error('Unsupported node');
  }
  const open = `<${node.tagName}${[...node.attributes].map(a => ` ${a.name}="${escAttr(a.value)}"`).join('')}`;
  if (node.childNodes.length === 0) return `${open}/>`;
  if (!pretty || !isElementOnly(node)) {
    return `${open}>${[...node.childNodes].map(c => serialize(c, 0, false)).join('')}</${node.tagName}>`;
  }
  const pad   = '  '.repeat(depth);
  const lines = [...node.childNodes].filter(c => !isBlankText(c)).map(c => `${pad}  ${serialize(c, depth + 1, true)}`);
  return `${open}>\n${lines.join('\n')}\n${pad}</${node.tagName}>`;
}

function parse(xml) {
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  return doc.querySelector('parsererror') ? null : doc;
}

function stripIgnorable(el) {
  if (isElementOnly(el)) [...el.childNodes].filter(isBlankText).forEach(n => n.remove());
  [...el.children].forEach(stripIgnorable);
}

// Eingerücktes XML oder null, wenn das XML fehlerhaft ist oder sich nicht verlustfrei umformen lässt
function beautifyXml(xml) {
  const doc = parse(xml);
  if (!doc || doc.doctype) return null;
  const declaration = /^\uFEFF?(<\?xml\s[^>]*\?>)/.exec(xml);
  let result;
  try {
    result = [
      ...(declaration ? [declaration[1]] : []),
      ...[...doc.childNodes].map(n => serialize(n, 0, true)),
    ].join('\n');
  } catch {
    return null;
  }
  // Gegenprobe: Das Ergebnis muss dasselbe Dokument sein
  const check = parse(result);
  if (!check) return null;
  stripIgnorable(doc.documentElement);
  stripIgnorable(check.documentElement);
  return check.isEqualNode(doc) ? result : null;
}

export { beautifyXml };
