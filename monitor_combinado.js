// Monitor combinado, formato claro:
// - DESCARGA: X/Total revisados (%) + desglose + archivos, todo con delta.
// - ORDENAMIENTO: X/Total (%) en vivo, tomado del ciclo ACTUAL del loop
//   continuo (mantenimiento_continuo.log), no de corridas viejas.

const fs = require('fs');
const path = require('path');

const { PORTAL_B_DIR: DIR } = require('./config');
const CHECKPOINT_PATH = path.join(DIR, 'checkpoint.json');
const DESCARGAR_LOG = path.join(DIR, 'descargar.log');
const STATE_PATH = path.join(__dirname, 'monitor_descarga_state.json');
const { ROLES_DIR } = require('./config');
const MANTENIMIENTO_LOG = path.join(__dirname, 'mantenimiento_continuo.log');
const ROLES_CSV = path.join(DIR, '..', 'salida', 'roles_para_biblioteca.csv');

function readSafe(p) {
  try { return fs.readFileSync(p, 'utf8'); } catch (e) { return ''; }
}

// Antes hardcodeado (15951): si roles_para_biblioteca.csv cambia en una
// re-extraccion, los porcentajes quedaban mal sin avisar. Se calcula igual
// que descargar.js (columna rol_sii, filas no vacias).
function countRoles() {
  const text = readSafe(ROLES_CSV);
  if (!text) return 15951;
  const lines = text.split('\n').filter((l) => l.trim().length);
  const header = lines[0].split(',');
  const rolIdx = header.indexOf('rol_sii');
  if (rolIdx < 0) return 15951;
  return Math.max(0, lines.length - 1);
}
const TOTAL_ROLES = countRoles();

const roles = fs.readdirSync(ROLES_DIR).filter((r) => fs.statSync(path.join(ROLES_DIR, r)).isDirectory());
const carpetasEnDisco = roles.length;

// ==================== DESCARGA ====================
const cp = JSON.parse(readSafe(CHECKPOINT_PATH) || '{"done":{}}');
const entries = Object.entries(cp.done || {});
const revisados = entries.length;
const descargado = entries.filter(([, v]) => v.status === 'descargado').length;
const sinResultados = entries.filter(([, v]) => v.status === 'sin_resultados').length;
const errorCount = entries.filter(([, v]) => v.status === 'error').length;
const archivosPortalB = entries.reduce((a, [, v]) => a + (v.archivos_portalb || 0), 0);
const archivosDom = entries.reduce((a, [, v]) => a + (v.archivos_dom_copiados || 0), 0);

let prev = {};
try { prev = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')); } catch (e) { /* primera corrida */ }

const delta = (curr, key) => (prev[key] != null ? curr - prev[key] : 0);
const deltaRevisados = delta(revisados, 'revisados');
const deltaDescargado = delta(descargado, 'descargado');
const deltaSinResultados = delta(sinResultados, 'sinResultados');
const deltaError = delta(errorCount, 'errorCount');
const deltaPortalB = delta(archivosPortalB, 'archivosPortalB');
const deltaDom = delta(archivosDom, 'archivosDom');
const deltaCarpetas = delta(carpetasEnDisco, 'carpetasEnDisco');

// Etiqueta de periodo dinamica en vez de "30s" hardcodeado, para que
// coincida con el intervalo real del loop que invoca este script (60s u otro).
const nowMs = Date.now();
const periodoS = prev.ts ? Math.round((nowMs - prev.ts) / 1000) : null;
const periodoLabel = periodoS != null ? `estos ${periodoS}s` : 'este periodo';

const dLog = readSafe(DESCARGAR_LOG);
const dIdx = dLog.lastIndexOf('Roles a consultar');
const dSegmento = dIdx >= 0 ? dLog.slice(dIdx) : dLog;
const sesionExpirada = /sesion parece haber expirado/i.test(dSegmento);
const ultimoError = (dSegmento.match(/\[error\].*$/gm) || []).slice(-1)[0] || '';
const faltanConsultar = TOTAL_ROLES - revisados;
const pctFaltante = ((faltanConsultar / TOTAL_ROLES) * 100).toFixed(2);

const pctDescargados = ((descargado / TOTAL_ROLES) * 100).toFixed(2);

const faltanDescargar = TOTAL_ROLES - descargado;

const signo = (n) => (n >= 0 ? '+' : '');

console.log(`===== ${new Date().toLocaleTimeString('es-CL')} ===== [sesion: ${sesionExpirada ? 'EXPIRADA' : 'activa'}] (periodo: ${periodoLabel})`);
console.log(`ROLES FALTAN POR CONSULTAR: ${faltanConsultar} (${pctFaltante}%)  [${signo(deltaRevisados)}${deltaRevisados}]`);
console.log(`ROLES CONSULTADOS: ${revisados}  [${signo(deltaRevisados)}${deltaRevisados}]`);
console.log(`ROLES SIN NADA EN PORTALB: ${sinResultados}  [${signo(deltaSinResultados)}${deltaSinResultados}]`);
console.log(`ROLES DESCARGADOS: ${descargado} (${pctDescargados}%)  [${signo(deltaDescargado)}${deltaDescargado}]`);
console.log(`ROLES CON ERROR: ${errorCount}  [${signo(deltaError)}${deltaError}]`);
console.log(`CARPETAS REALES Desktop/Roles: ${carpetasEnDisco}  [${signo(deltaCarpetas)}${deltaCarpetas}]`);
console.log(`ARCHIVOS DESCARGADOS portalb: ${archivosPortalB}  [${signo(deltaPortalB)}${deltaPortalB}]`);
console.log(`ARCHIVOS TRANSPARENCIA COPIADOS: ${archivosDom}  [${signo(deltaDom)}${deltaDom}]`);
if (ultimoError) console.log(`ultimo timeout/error: ${ultimoError.trim()}`);

// ==================== ORDENAMIENTO ====================
// El loop continuo (limpiar_vacios.js + ordenar_desktop_roles.js en
// bucle) escribe todo a mantenimiento_continuo.log. Cada ciclo nuevo de
// ordenar_desktop_roles.js imprime de nuevo "Roles a procesar:", asi que
// tomamos solo el segmento DESPUES de la ultima aparicion para no mezclar
// el % de un ciclo ya terminado con el de uno nuevo.
const mLog = readSafe(MANTENIMIENTO_LOG);
const mIdx = mLog.lastIndexOf('Roles a procesar:');
const mSegmento = mIdx >= 0 ? mLog.slice(mIdx) : '';

let totalPendientesReal = 0;
for (const rol of roles) {
  const files = fs.readdirSync(path.join(ROLES_DIR, rol));
  totalPendientesReal += files.filter((f) => /^portalb_doc_\d+\.pdf$/i.test(f)).length;
}

if (mSegmento) {
  const totalCicloMatch = mSegmento.match(/portalb_doc_\*\.pdf a clasificar via OCR: (\d+)/);
  const totalCiclo = totalCicloMatch ? parseInt(totalCicloMatch[1], 10) : null;
  const progresoMatches = mSegmento.match(/\.\.\.(\d+)\/(\d+) \(con fecha:[^)]*\) ~(\d+)s restantes/g) || [];
  const ultimaLinea = progresoMatches.slice(-1)[0];
  const terminadoCiclo = /\nListo\. portalb_doc_ procesados/.test(mSegmento);

  if (terminadoCiclo) {
    const doneMatch = mSegmento.match(/Listo\. portalb_doc_ procesados: (\d+) \| con fecha: (\d+) \| con etiqueta: (\d+) \| sin ninguna: (\d+)/);
    console.log(`ORDENAMIENTO: ciclo completo (${doneMatch ? doneMatch[1] : totalCiclo}/${totalCiclo || '?'}, 100%). Esperando proximo ciclo (cada 60s). Pendientes nuevos ahora: ${totalPendientesReal}`);
  } else if (ultimaLinea) {
    const m = ultimaLinea.match(/\.\.\.(\d+)\/(\d+).*~(\d+)s restantes/);
    const [, cur, tot, restantes] = m;
    const pct = ((cur / tot) * 100).toFixed(1);
    console.log(`ORDENAMIENTO: ${cur}/${tot} (${pct}%) | ~${restantes}s restantes | pendientes totales detectados ahora: ${totalPendientesReal}`);
  } else if (totalCiclo != null) {
    console.log(`ORDENAMIENTO: arrancando ciclo, ${totalCiclo} archivos a procesar (0%)`);
  } else {
    console.log(`ORDENAMIENTO: ciclo en curso (paso dom_), pendientes portalb_ detectados: ${totalPendientesReal}`);
  }
} else {
  console.log(`ORDENAMIENTO: sin datos de ciclo todavia. Pendientes detectados: ${totalPendientesReal}`);
}

fs.writeFileSync(STATE_PATH, JSON.stringify({ revisados, descargado, sinResultados, errorCount, archivosPortalB, archivosDom, carpetasEnDisco, ts: nowMs }));
