// Tercera pasada de OCR, SOLO para los ~168 documentos que siguieron sin
// rol tras las dos pasadas anteriores (pagina completa a 300 y 600 DPI).
//
// Estrategia nueva: en vez de OCR de la pagina completa, se recorta SOLO
// el recuadro superior derecho (donde va "N DE CERTIFICADO / FECHA DE
// APROBACION / ROL S.I.I") a DPI muy alto (1200 -- barato porque el
// recorte es chico). Verificado en 6 documentos reales: el valor del rol
// aparece como el UNICO patron "digitos-guion-digitos" dentro de ese
// recuadro, incluso cuando el OCR no reconoce la palabra "ROL" en
// absoluto (la etiqueta sale como basura tipo "BROL" o desaparece, pero
// el valor si es legible). Las fechas en este recuadro van con "/" no
// con "-", y el N de certificado/expediente son numeros simples sin
// guion, asi que no hay riesgo de confundirlos con el rol.

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);

const TESSERACT_DIR = 'C:/Program Files/Tesseract-OCR';
process.env.PATH = `${process.env.PATH};${TESSERACT_DIR}`;

const { SALIDA_DIR: SALIDA_ROOT } = require('./config');
const RESOLUCIONES_CSV = path.join(SALIDA_ROOT, 'resoluciones_todas.csv');
const CACHE_PATH = path.join(SALIDA_ROOT, 'ocr_cache.json');
const TMP_DIR = path.join(SALIDA_ROOT, '..', 'ocr_crop_tmp');

const CONCURRENCY = 40;
const DPI = 1200;
const X_FRAC = 0.38, W_FRAC = 0.62, Y_FRAC = 0.0, H_FRAC = 0.35;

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

// Dentro del recuadro recortado, se toma el PRIMER patron digitos-guion-
// digitos encontrado (no hace falta anclar en la palabra "ROL": el
// recuadro ya esta acotado a esa zona y no hay otros valores con guion
// ahi dentro).
function extractRolSiiDeRecuadro(text) {
  const m = text.match(/([0-9]{1,6}\s*-\s*[0-9]{1,4}[A-Za-z]?)/);
  return m ? m[1].replace(/\s+/g, '') : '';
}

async function getPageSizePts(pdfPath) {
  const { stdout } = await execFileAsync('pdfinfo', [pdfPath]);
  const m = stdout.match(/Page size:\s*([\d.]+)\s*x\s*([\d.]+)\s*pts/);
  if (!m) return null;
  return { w: parseFloat(m[1]), h: parseFloat(m[2]) };
}

async function ocrRecuadro(archivoLocal) {
  const pdfPath = path.join(SALIDA_ROOT, archivoLocal);
  const base = path.join(TMP_DIR, archivoLocal.replace(/[\\/]/g, '_').replace(/\.pdf$/, ''));
  try {
    const size = await getPageSizePts(pdfPath);
    if (!size) return null;
    const fullWpx = Math.round((size.w / 72) * DPI);
    const fullHpx = Math.round((size.h / 72) * DPI);
    const x = Math.round(fullWpx * X_FRAC);
    const wpx = Math.round(fullWpx * W_FRAC);
    const y = Math.round(fullHpx * Y_FRAC);
    const hpx = Math.round(fullHpx * H_FRAC);

    await execFileAsync('pdftoppm', ['-png', '-r', String(DPI), '-f', '1', '-l', '1', '-x', String(x), '-y', String(y), '-W', String(wpx), '-H', String(hpx), pdfPath, base]);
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
  const pendientes = candidatos.filter((a) => !(cache[a] && cache[a].rol_sii));
  console.log(`Documentos pendientes: ${candidatos.length} | recuperados en corridas anteriores de este script: ${candidatos.length - pendientes.length} | a procesar ahora: ${pendientes.length}`);

  let procesados = 0, conRol = 0;
  const inicio = Date.now();

  await pool(pendientes, async (archivoLocal) => {
    const texto = await ocrRecuadro(archivoLocal);
    const rol = texto ? extractRolSiiDeRecuadro(texto) : '';
    cache[archivoLocal] = { rol_sii: rol, expediente: (cache[archivoLocal] && cache[archivoLocal].expediente) || '' };
    if (rol) conRol++;
    procesados++;
    fs.writeFileSync(CACHE_PATH, JSON.stringify(cache, null, 2));
    const seg = (Date.now() - inicio) / 1000;
    const ritmo = procesados / seg;
    const restante = (pendientes.length - procesados) / ritmo;
    console.log(`  ...${procesados}/${pendientes.length} (rol recuperado: ${conRol}) ~${Math.round(restante)}s restantes`);
  }, CONCURRENCY);

  console.log(`\nListo. Procesados: ${procesados} | Rol recuperado: ${conRol}`);
}

main().catch((err) => {
  console.error('Fallo el reintento OCR (recuadro):', err);
  process.exit(1);
});
