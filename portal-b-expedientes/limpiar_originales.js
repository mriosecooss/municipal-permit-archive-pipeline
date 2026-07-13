// Borra, PARA ROLES YA COPIADOS a Desktop/Roles, el PDF original en
// salida/pdfs/... y su nota de Obsidian en "05 Resoluciones DOM". Nunca
// borra nada sin antes verificar que existe una copia valida (mismo tamano
// de archivo) en Desktop/Roles/{rol}/dom_{nombre}.pdf.
//
// Es incremental e idempotente: se puede correr muchas veces mientras
// descargar.js sigue avanzando -- cada corrida solo procesa roles marcados
// "done" en checkpoint.json que todavia no esten en borrado.json, y dentro
// de esos, solo borra los archivos ya verificados.

const fs = require('fs');
const path = require('path');

const { SALIDA_DIR: SALIDA_ROOT } = require('../config');
const RESOLUCIONES_CSV = path.join(SALIDA_ROOT, 'resoluciones_todas.csv');
const { VAULT_DIR: VAULT_ROOT } = require('../config'); const VAULT_DIR = require('path').join(VAULT_ROOT, '05 Resoluciones');
const { ROLES_DIR } = require('../config');
const CHECKPOINT_PATH = path.join(__dirname, 'checkpoint.json');
const BORRADO_LOG_PATH = path.join(__dirname, 'borrado.json');

function parseCsv(text) {
  const rows = []; let row = []; let field = ''; let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) { if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else inQuotes = false; } else field += c; }
    else if (c === '"') inQuotes = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (c === '\r') { /* ignore */ }
    else field += c;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows;
}

function safeName(s) { return String(s).replace(/[\\/:*?"<>|]/g, '-'); }

function loadResoluciones() {
  const text = fs.readFileSync(RESOLUCIONES_CSV, 'utf8');
  const rows = parseCsv(text);
  const header = rows[0];
  const idx = (name) => header.indexOf(name);
  const rolIdx = idx('rol_sii');
  const archivoIdx = idx('archivo_local');
  const categoriaIdx = idx('categoria_tramite');
  const destinoIdx = idx('destino');

  return rows.slice(1)
    .filter((r) => r[rolIdx] && r[archivoIdx])
    .map((r) => {
      const archivoLocal = r[archivoIdx];
      const m = archivoLocal.match(/([0-9]{4})_(permisos|recepciones)_([0-9]+)\.pdf$/);
      if (!m) return null;
      const [, year, branch, number] = m;
      const noteBasename = `PERMIT-${year}-${branch}-${number}`;
      return {
        rol: r[rolIdx],
        archivoLocal,
        categoria: r[categoriaIdx],
        destino: r[destinoIdx],
        noteBasename,
      };
    })
    .filter(Boolean);
}

function loadJson(p, fallback) {
  if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8'));
  return fallback;
}

function main() {
  const cp = loadJson(CHECKPOINT_PATH, { done: {} });
  const borrado = loadJson(BORRADO_LOG_PATH, { rolesLimpios: {}, archivosBorrados: 0, notasBorradas: 0 });

  const resoluciones = loadResoluciones();
  const porRol = new Map();
  for (const r of resoluciones) {
    if (!porRol.has(r.rol)) porRol.set(r.rol, []);
    porRol.get(r.rol).push(r);
  }

  const rolesListos = Object.keys(cp.done).filter((rol) => !borrado.rolesLimpios[rol]);
  let rolesLimpiadosAhora = 0;
  let archivosBorradosAhora = 0;
  let notasBorradasAhora = 0;
  let saltados = 0;

  for (const rol of rolesListos) {
    const items = porRol.get(rol) || [];
    const rolDir = path.join(ROLES_DIR, safeName(rol));

    let todosVerificados = true;
    const verificados = [];

    for (const item of items) {
      const originalPath = path.join(SALIDA_ROOT, item.archivoLocal);
      const copiaPath = path.join(rolDir, `dom_${path.basename(item.archivoLocal)}`);

      if (!fs.existsSync(originalPath)) {
        // ya no existe (puede que ya se haya borrado en una corrida anterior)
        continue;
      }
      if (!fs.existsSync(copiaPath)) {
        todosVerificados = false;
        continue;
      }
      const origSize = fs.statSync(originalPath).size;
      const copiaSize = fs.statSync(copiaPath).size;
      if (origSize === 0 || origSize !== copiaSize) {
        todosVerificados = false;
        continue;
      }
      verificados.push(item);
    }

    // Solo se borra si TODOS los documentos de este rol que aun existen
    // como original ya tienen copia verificada -- si falta uno solo, no se
    // toca nada de ese rol en esta corrida (se reintenta en la siguiente).
    if (!todosVerificados) {
      saltados++;
      continue;
    }

    for (const item of verificados) {
      const originalPath = path.join(SALIDA_ROOT, item.archivoLocal);
      const notaPath = path.join(VAULT_DIR, item.categoria, item.destino, `${item.noteBasename}.md`);
      fs.unlinkSync(originalPath);
      archivosBorradosAhora++;
      if (fs.existsSync(notaPath)) {
        fs.unlinkSync(notaPath);
        notasBorradasAhora++;
      }
    }

    borrado.rolesLimpios[rol] = { archivos: verificados.length };
    rolesLimpiadosAhora++;
  }

  borrado.archivosBorrados = (borrado.archivosBorrados || 0) + archivosBorradosAhora;
  borrado.notasBorradas = (borrado.notasBorradas || 0) + notasBorradasAhora;
  fs.writeFileSync(BORRADO_LOG_PATH, JSON.stringify(borrado, null, 2));

  console.log(`Roles limpiados ahora: ${rolesLimpiadosAhora} | archivos borrados: ${archivosBorradosAhora} | notas borradas: ${notasBorradasAhora} | roles pendientes (copia incompleta): ${saltados}`);
  console.log(`Total historico -> archivos borrados: ${borrado.archivosBorrados} | notas borradas: ${borrado.notasBorradas} | roles limpios: ${Object.keys(borrado.rolesLimpios).length}`);
}

main();
