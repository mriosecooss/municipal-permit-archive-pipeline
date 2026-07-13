// OCR dirigido, SOLO para los documentos donde la extraccion normal
// (pdftotext) no encontro rol_sii -- ya sea porque son escaneos puros
// (ESCANEADO_SIN_TEXTO) o porque el PDF tiene una fuente mal incrustada
// que corrompe el texto embebido (verificado con capturas de pantalla del
// usuario: el PDF se ve perfecto, pero pdftotext extrae basura). OCR lee
// la pagina renderizada como imagen, evitando ese problema de raiz.
//
// Guarda resultados en salida/ocr_cache.json ({archivo_local: {rol_sii,
// expediente}}), que extract.js consulta como respaldo SOLO cuando la
// extraccion normal viene vacia -- el resto del pipeline sigue usando
// pdftotext (mucho mas rapido) sin cambios.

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
const TMP_DIR = path.join(os.tmpdir(), 'dom_ocr_tmp');

const CONCURRENCY = 24;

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

function extractRolSii(text) {
  const idx = text.search(/\bROL\b/i);
  if (idx === -1) return '';
  const ventana = text.slice(idx, idx + 400);
  const m = ventana.match(/([0-9]{1,6}\s*-\s*[0-9]{1,4}[A-Za-z]?)/)
    || ventana.match(/([0-9]{1,6}\s*\/\s*[0-9]{1,4}[A-Za-z]?)/);
  return m ? m[1].replace(/\s+/g, '') : '';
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
    await execFileAsync('pdftoppm', ['-png', '-r', '300', '-f', '1', '-l', '1', pdfPath, base]);
    const png = `${base}-1.png`;
    if (!fs.existsSync(png)) return null;
    const { stdout } = await execFileAsync('tesseract', [png, 'stdout', '-l', 'eng'], { maxBuffer: 1024 * 1024 * 20 });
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

  console.log(`Documentos a procesar con OCR: ${candidatos.length}`);

  const cache = fs.existsSync(CACHE_PATH) ? JSON.parse(fs.readFileSync(CACHE_PATH, 'utf8')) : {};
  const pendientes = candidatos.filter((a) => !cache[a]);
  console.log(`Ya procesados en corridas anteriores: ${candidatos.length - pendientes.length} | pendientes ahora: ${pendientes.length}`);

  let procesados = 0, conRol = 0, conExpediente = 0;
  const inicio = Date.now();

  await pool(pendientes, async (archivoLocal) => {
    const texto = await ocrDocumento(archivoLocal);
    const rol = texto ? extractRolSii(texto) : '';
    const expediente = texto ? extractExpediente(texto) : '';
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
  console.error('Fallo el OCR:', err);
  process.exit(1);
});
