// Reintento de OCR, SOLO para los documentos que ya se intentaron en
// ocr_faltantes.js y siguieron sin rol_sii. Dos mejoras sobre el intento
// anterior:
//  1) DPI mas alto (600 en vez de 300) para escaneos de baja calidad.
//  2) Patron de respaldo adicional: cuando el OCR no reconoce la palabra
//     "ROL" (a veces sale como basura, ej. "ain"), el valor casi siempre
//     esta de todos modos justo despues de la fila del checkbox
//     "URBANO / RURAL" (verificado en documentos reales donde "ROL" se
//     perdio pero "URBANO ... RURAL ... 2454-142" seguia legible).

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);

const TESSERACT_DIR = 'C:/Program Files/Tesseract-OCR';
process.env.PATH = `${process.env.PATH};${TESSERACT_DIR}`;

const { SALIDA_DIR: SALIDA_ROOT } = require('./config');
const RESOLUCIONES_CSV = path.join(SALIDA_ROOT, 'resoluciones_todas.csv');
const CACHE_PATH = path.join(SALIDA_ROOT, 'ocr_cache.json');
const TMP_DIR = path.join(os.tmpdir(), 'dom_ocr_retry_tmp');

const CONCURRENCY = 40;
const DPI = 600;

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

function ventanaDigitos(text, idx, largo) {
  const ventana = text.slice(idx, idx + largo);
  const m = ventana.match(/([0-9]{1,6}\s*-\s*[0-9]{1,4}[A-Za-z]?)/)
    || ventana.match(/([0-9]{1,6}\s*\/\s*[0-9]{1,4}[A-Za-z]?)/);
  return m ? m[1].replace(/\s+/g, '') : '';
}

function extractRolSii(text) {
  let idx = text.search(/\bROL\b/i);
  if (idx !== -1) {
    const r = ventanaDigitos(text, idx, 400);
    if (r) return r;
  }
  // Respaldo: fila-checkbox "URBANO / RURAL", donde el rol suele ir justo
  // despues, incluso si la etiqueta "ROL" se perdio en el OCR.
  idx = text.search(/URBANO/i);
  if (idx !== -1) {
    const r = ventanaDigitos(text, idx, 200);
    if (r) return r;
  }
  return '';
}

function extractExpediente(text) {
  const idx = text.search(/expediente/i);
  if (idx === -1) return '';
  const ventana = text.slice(idx, idx + 200);
  const m = ventana.match(/(\d{4}\s*\/\s*\d{3,5}[A-Za-z]?)/);
  return m ? m[1].replace(/\s+/g, '') : '';
}

async function ocrDocumento(archivoLocal) {
  const pdfPath = path.join(SALIDA_ROOT, archivoLocal);
  const base = path.join(TMP_DIR, archivoLocal.replace(/[\\/]/g, '_').replace(/\.pdf$/, ''));
  try {
    await execFileAsync('pdftoppm', ['-png', '-r', String(DPI), '-f', '1', '-l', '1', pdfPath, base]);
    const png = `${base}-1.png`;
    if (!fs.existsSync(png)) return null;
    const { stdout } = await execFileAsync('tesseract', [png, 'stdout', '-l', 'eng'], { maxBuffer: 1024 * 1024 * 40 });
    fs.unlinkSync(png);
    return stdout;
  } catch (e) {
    return null;
  }
}

async function pool(items, worker, concurrency) {
  let i = 0;
  let activos = 0;
  return new Promise((resolve) => {
    function siguiente() {
      if (i >= items.length && activos === 0) return resolve();
      while (activos < concurrency && i < items.length) {
        const item = items[i++];
        activos++;
        Promise.resolve(worker(item)).finally(() => {
          activos--;
          siguiente();
        });
      }
    }
    siguiente();
  });
}

async function main() {
  fs.mkdirSync(TMP_DIR, { recursive: true });

  const text = fs.readFileSync(RESOLUCIONES_CSV, 'utf8');
  const rows = parseCsv(text);
  const header = rows[0];
  const rolIdx = header.indexOf('rol_sii');
  const archivoIdx = header.indexOf('archivo_local');

  const candidatos = rows.slice(1)
    .filter((r) => r[archivoIdx] && !r[rolIdx])
    .map((r) => r[archivoIdx]);

  const cache = fs.existsSync(CACHE_PATH) ? JSON.parse(fs.readFileSync(CACHE_PATH, 'utf8')) : {};

  // Resumible: si una corrida anterior de ESTE script ya recupero el rol
  // para un candidato, no se vuelve a procesar.
  const pendientes = candidatos.filter((a) => !(cache[a] && cache[a].rol_sii));
  console.log(`Documentos a reintentar (DPI ${DPI}, con respaldo URBANO/RURAL): ${candidatos.length} | ya recuperados en corridas anteriores: ${candidatos.length - pendientes.length} | pendientes: ${pendientes.length}`);

  let procesados = 0, conRol = 0, conExpediente = 0;
  const inicio = Date.now();

  await pool(pendientes, async (archivoLocal) => {
    const texto = await ocrDocumento(archivoLocal);
    const rol = texto ? extractRolSii(texto) : '';
    const expediente = texto ? extractExpediente(texto) : (cache[archivoLocal] && cache[archivoLocal].expediente) || '';
    cache[archivoLocal] = { rol_sii: rol, expediente };
    if (rol) conRol++;
    if (expediente) conExpediente++;
    procesados++;
    if (procesados % 30 === 0) {
      fs.writeFileSync(CACHE_PATH, JSON.stringify(cache, null, 2));
      const seg = (Date.now() - inicio) / 1000;
      const ritmo = procesados / seg;
      const restante = (pendientes.length - procesados) / ritmo;
      console.log(`  ...${procesados}/${pendientes.length} (rol recuperado: ${conRol}, expediente: ${conExpediente}) ~${Math.round(restante)}s restantes`);
    }
  }, CONCURRENCY);

  fs.writeFileSync(CACHE_PATH, JSON.stringify(cache, null, 2));
  console.log(`\nListo. Procesados: ${procesados} | Rol recuperado: ${conRol} | Expediente recuperado: ${conExpediente}`);
}

main().catch((err) => {
  console.error('Fallo el reintento OCR:', err);
  process.exit(1);
});
