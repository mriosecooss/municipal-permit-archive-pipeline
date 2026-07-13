// Monitor completo de la descarga: sesion, roles revisados (con %), y
// archivos descargados -- todo separado, con delta desde la ultima
// llamada (persistido en un archivo de estado chico entre invocaciones,
// porque cada tick es un proceso nuevo de node).

const fs = require('fs');
const path = require('path');

const { PORTAL_B_DIR: DIR } = require('./config');
const CHECKPOINT_PATH = path.join(DIR, 'checkpoint.json');
const LOG_PATH = path.join(DIR, 'descargar.log');
const STATE_PATH = path.join(__dirname, 'monitor_descarga_state.json');
const TOTAL_ROLES = 15951;

function readSafe(p) {
  try { return fs.readFileSync(p, 'utf8'); } catch (e) { return ''; }
}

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

fs.writeFileSync(STATE_PATH, JSON.stringify({ revisados, descargado, sinResultados, errorCount, archivosPortalB, archivosDom }));

// Solo mirar el segmento del log DESPUES de la ultima "Roles a consultar"
// (si no, un "sesion expirada" viejo de una corrida anterior queda
// pegado para siempre aunque ya se haya renovado la sesion).
const log = readSafe(LOG_PATH);
const idx = log.lastIndexOf('Roles a consultar');
const segmentoActual = idx >= 0 ? log.slice(idx) : log;
const sesionExpirada = /sesion parece haber expirado/i.test(segmentoActual);
const ultimoError = (segmentoActual.match(/\[error\].*$/gm) || []).slice(-1)[0] || '';

const pct = ((revisados / TOTAL_ROLES) * 100).toFixed(2);

console.log(`===== ${new Date().toLocaleTimeString('es-CL')} =====`);
console.log(`Sesion: ${sesionExpirada ? 'EXPIRADA -- esperando reingreso' : 'activa'}`);
console.log(`Roles revisados: ${revisados}/${TOTAL_ROLES} (${pct}%) | +${deltaRevisados} en estos 30s`);
console.log(`  con documentos en portalb: ${descargado} (+${deltaDescargado}) | sin resultados: ${sinResultados} (+${deltaSinResultados}) | errores: ${errorCount} (+${deltaError})`);
console.log(`Archivos descargados de portalb: ${archivosPortalB} (+${deltaPortalB} en estos 30s)`);
console.log(`Archivos copiados de transparencia (dom): ${archivosDom} (+${deltaDom} en estos 30s)`);
if (ultimoError) console.log(`Ultimo error/timeout: ${ultimoError.trim()}`);
