'use strict';

// Führt reguläre Ausdrücke aus Policies außerhalb des Haupt-Threads aus.
// Ein Ausdruck mit exponentieller Laufzeit blockiert so nicht die Oberfläche,
// der Simulator beendet den Worker nach einem Zeitlimit.
self.onmessage = (e) => {
  const { id, pattern, value } = e.data;
  let result = null;
  try { result = new RegExp(pattern).test(value); } catch { /* ungültiger Ausdruck */ }
  self.postMessage({ id, result });
};
