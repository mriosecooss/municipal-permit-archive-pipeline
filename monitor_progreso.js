// Monitor de una sola pasada: lee los logs actuales y muestra el avance de
// las 3 fases (ordenamiento portalb_doc -> codigo tramite dom_ -> codigo
// tramite portalb_) mas un % total ponderado por tiempo estimado historico
// (la fase OCR de portalb_ es la que domina el tiempo total, ~90%).

const fs = require('fs');

function readSafe(p) {
  try { return fs.readFileSync(p, 'utf8'); } catch (e) { return ''; }
}

function lastMatch(text, re) {
  const r = new RegExp(re, 'g');
  let m, last = null;
  while ((m = r.exec(text))) last = m;
  return last;
}

function pct(cur, tot) {
  return tot ? ((cur / tot) * 100).toFixed(1) : '0.0';
}

const ordLog = readSafe('ordenar_desktop_roles.log');

// FASE 1: ordenamiento portalb_doc_*.pdf (año/categoria)
let totA = 582, curA = 0;
const doneA = /terminado, iniciando codigo tramite/.test(ordLog);
const mA = lastMatch(ordLog, /\.\.\.(\d+)\/(\d+) \(con fecha/);
if (mA) { curA = parseInt(mA[1], 10); totA = parseInt(mA[2], 10); }
if (doneA) curA = totA;

// agregar_codigo_tramite.log se trunca (redireccion ">") justo cuando ese
// proceso arranca, es decir, recien cuando la fase 1 termina. Mientras
// doneA sea false, el contenido de ese archivo es de la corrida ANTERIOR
// (obsoleto) y no debe mostrarse como si fuera de esta corrida.
const codLog = doneA ? readSafe('agregar_codigo_tramite.log') : '';

// FASE 2: codigo tramite en dom_ (pdftotext, rapido)
let totB = null, curB = 0, codB = 0;
const mTotB = lastMatch(codLog, /dom_ ya ordenados a revisar: (\d+)/);
if (mTotB) totB = parseInt(mTotB[1], 10);
const mB = lastMatch(codLog, /\[dom\] \.\.\.(\d+)\/(\d+) \(con codigo: (\d+)\)/);
if (mB) { curB = parseInt(mB[1], 10); totB = parseInt(mB[2], 10); codB = parseInt(mB[3], 10); }
const doneB = /dom_ terminado/.test(codLog);
if (doneB && totB) curB = totB;

// FASE 3: codigo tramite en portalb_ (OCR, lento -- domina el tiempo total)
let totC = null, curC = 0, codC = 0;
const mTotC = lastMatch(codLog, /portalb_ ya ordenados a revisar: (\d+)/);
if (mTotC) totC = parseInt(mTotC[1], 10);
const mC = lastMatch(codLog, /\[portalb\] \.\.\.(\d+)\/(\d+) \(con codigo: (\d+)\)/);
if (mC) { curC = parseInt(mC[1], 10); totC = parseInt(mC[2], 10); codC = parseInt(mC[3], 10); }
const doneC = /portalb_ terminado/.test(codLog);
if (doneC && totC) curC = totC;

const pctA = pct(curA, totA);
const pctB = totB !== null ? pct(curB, totB) : null;
const pctC = totC !== null ? pct(curC, totC) : null;

// Pesos por tiempo estimado (de la corrida anterior a 4 nucleos):
// ordenamiento ~1500s, dom_ ~400s, portalb_ ~16500s de un total ~18400s.
const W_A = 8, W_B = 2, W_C = 90;
const fracA = totA ? curA / totA : 0;
const fracB = totB ? curB / totB : 0;
const fracC = totC ? curC / totC : 0;
const overall = (fracA * W_A + fracB * W_B + fracC * W_C).toFixed(1);

console.log(`===== ${new Date().toLocaleTimeString('es-CL')} =====`);
console.log(`FASE 1/3 - Ordenar portalb_doc (año/categoría): ${curA}/${totA} (${pctA}%)${doneA ? ' [COMPLETO]' : ''}`);
console.log(totB !== null
  ? `FASE 2/3 - Código trámite en dom_: ${curB}/${totB} (${pctB}%) | con código: ${codB}${doneB ? ' [COMPLETO]' : ''}`
  : `FASE 2/3 - Código trámite en dom_: en espera (arranca al terminar fase 1)`);
console.log(totC !== null
  ? `FASE 3/3 - Código trámite en portalb_ (OCR): ${curC}/${totC} (${pctC}%) | con código: ${codC}${doneC ? ' [COMPLETO]' : ''}`
  : `FASE 3/3 - Código trámite en portalb_ (OCR): en espera`);
console.log(`AVANCE TOTAL ESTIMADO (ponderado por tiempo, fase 3 = ~90% del tiempo): ${overall}%`);
