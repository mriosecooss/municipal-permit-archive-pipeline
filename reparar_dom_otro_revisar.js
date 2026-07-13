// Repara archivos dom_*.pdf ya renombrados que quedaron como OTRO_REVISAR
// porque el CSV no tenia el dato en el momento en que corrio ordenar_desktop_roles.js.
// Reconstruye la clave original (año_permisos_numero.pdf) a partir del nombre actual
// y vuelve a intentar el lookup en resoluciones_todas.csv.

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);

const { SALIDA_DIR: SALIDA_ROOT } = require('./config');
const RESOLUCIONES_CSV = path.join(SALIDA_ROOT, 'resoluciones_todas.csv');
const { ROLES_DIR } = require('./config');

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

function safeSlug(s) {
  return String(s).replace(/[\\/:*?"<>|]/g, '-');
}

function loadDomMap() {
  const text = fs.readFileSync(RESOLUCIONES_CSV, 'utf8');
  const rows = parseCsv(text);
  const header = rows[0];
  const idx = (name) => header.indexOf(name);
  const iArchivo = idx('archivo_local');
  const iCategoria = idx('categoria_tramite');
  const iFecha = idx('fecha');
  const map = new Map();
  for (const r of rows.slice(1)) {
    const archivo = r[iArchivo];
    if (!archivo) continue;
    map.set(path.basename(archivo), { categoria: r[iCategoria] || '', fecha: r[iFecha] || '' });
  }
  return map;
}

function renombrarUnico(dir, nombreDeseado) {
  let candidato = nombreDeseado;
  let n = 2;
  while (fs.existsSync(path.join(dir, candidato))) {
    const ext = path.extname(nombreDeseado);
    const base = nombreDeseado.slice(0, -ext.length);
    candidato = `${base}_${n}${ext}`;
    n++;
  }
  return candidato;
}

function extractCodigoTramite(text) {
  const m = text.match(/N[°ºo\.]*\s*(\d{1,6})\s*[\/-]\s*(\d{4})/);
  return m ? `${m[1]}-${m[2]}` : '';
}

async function main() {
  const domMap = loadDomMap();
  const roles = fs.readdirSync(ROLES_DIR).filter((r) => fs.statSync(path.join(ROLES_DIR, r)).isDirectory());

  let candidatos = [];
  for (const rol of roles) {
    const dir = path.join(ROLES_DIR, rol);
    const files = fs.readdirSync(dir);
    for (const f of files) {
      if (!/OTRO_REVISAR/.test(f)) continue;
      if (!/_dom(\d+)(?:_\d+)?\.pdf$/i.test(f)) continue;
      candidatos.push({ dir, f });
    }
  }
  console.log(`Candidatos dom_ con OTRO_REVISAR: ${candidatos.length}`);

  let reparados = 0, sinDatosEnCSV = 0, yaExistiaMejor = 0;
  for (const { dir, f } of candidatos) {
    const m = f.match(/^(\d{4})_(?:(.+)_)?OTRO_REVISAR_dom(\d+)(?:_\d+)?\.pdf$/i);
    if (!m) continue;
    const [, year, , numero] = m;
    const key = `${year}_permisos_${numero}.pdf`;
    const info = domMap.get(key);
    if (!info || !info.categoria || info.categoria === 'OTRO_REVISAR') {
      sinDatosEnCSV++;
      continue;
    }
    let finalYear = year;
    if (info.fecha) {
      const y = info.fecha.match(/(\d{4})/);
      if (y) finalYear = y[1];
    }
    let codigo = '';
    try {
      const { stdout } = await execFileAsync('pdftotext', ['-enc', 'UTF-8', '-f', '1', '-l', '1', path.join(dir, f), '-'], { maxBuffer: 1024 * 1024 * 10 });
      codigo = extractCodigoTramite(stdout);
    } catch (e) { /* sin texto extraible */ }
    const prefijoCodigo = codigo ? `${safeSlug(codigo)}_` : '';
    const nuevoNombre = renombrarUnico(dir, `${finalYear}_${prefijoCodigo}${safeSlug(info.categoria)}_dom${numero}.pdf`);
    try {
      fs.renameSync(path.join(dir, f), path.join(dir, nuevoNombre));
      reparados++;
    } catch (e) {
      console.log(`  no se pudo renombrar: ${f} -- ${e.code || e.message}`);
    }
  }
  console.log(`Reparados: ${reparados} | sin datos en CSV (no reparable): ${sinDatosEnCSV} | ya mejor: ${yaExistiaMejor}`);
}

main();
