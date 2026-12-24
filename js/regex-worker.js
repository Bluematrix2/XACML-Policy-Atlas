'use strict';

// Führt reguläre Ausdrücke aus Policies außerhalb des Haupt-Threads aus.
// Ein Ausdruck mit exponentieller Laufzeit blockiert so nicht die Oberfläche,
// der Simulator beendet den Worker nach einem Zeitlimit.

// XACML verwendet die Syntax von XML Schema / XPath, die JavaScript teilweise anders versteht:
// \d und \w umfassen dort alle Unicode-Zeichen, \p{…} steht ohne das Flag „u" für den Buchstaben p.
const CLASS_ESCAPES = {
  d: '\\p{Nd}', w: '\\p{L}\\p{M}\\p{N}\\p{S}', W: '\\p{P}\\p{Z}\\p{C}', s: '\\t\\n\\r ',
  D: '\\P{Nd}',
};
const CATEGORY = /^\{(L[ultmo]?|M[nce]?|N[dlo]?|P[cdseifo]?|Z[slp]?|S[mcko]?|C[cfon]?)\}/;

// Übersetzt den Ausdruck nach JavaScript (Flag „u") oder liefert null, wenn die Bedeutung nicht sicher gleich ist.
function toJsPattern(pattern) {
  let out = '', inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i], next = pattern[i + 1];
    if (c === '\\') {
      i++;
      if (next === 'p' || next === 'P') {
        const category = CATEGORY.exec(pattern.slice(i + 1, i + 6));
        if (!category) return null;
        out += `\\${next}${category[0]}`;
        i   += category[0].length;
      } else if (Object.hasOwn(CLASS_ESCAPES, next)) {
        out += inClass ? CLASS_ESCAPES[next] : `[${CLASS_ESCAPES[next]}]`;
      } else if (next === 'S' && !inClass) {
        out += '[^\\t\\n\\r ]';
      } else if (/[nrt\\|.?*+(){}[\]^$]/.test(next || '')) {
        out += `\\${next}`;
      } else if (next === '-') {
        out += inClass ? '\\-' : '-';
      } else if (/[1-9]/.test(next || '') && !inClass) {
        out += `\\${next}`;
      } else {
        return null; // z. B. \i, \c oder \b
      }
    } else if (inClass) {
      if (c === '[') return null; // Differenz von Zeichenklassen: [a-z-[aeiou]]
      if (c === ']') inClass = false;
      out += c;
    } else if (c === '[') {
      const start = next === '^' ? '[^' : '[';
      i += start.length - 1;
      if (pattern[i + 1] === ']') return null;
      inClass = true;
      out    += start;
    } else if (c === '(' && next === '?') {
      return null; // Gruppen mit Sonderfunktion gibt es nur in JavaScript
    } else {
      out += c === '.' ? '[^\\n\\r]' : c;
    }
  }
  return inClass ? null : out;
}

self.onmessage = (e) => {
  const { id, pattern, value } = e.data;
  let result = null;
  try {
    const jsPattern = toJsPattern(pattern);
    if (jsPattern !== null) result = new RegExp(jsPattern, 'u').test(value);
  } catch { /* ungültiger Ausdruck */ }
  self.postMessage({ id, result });
};
