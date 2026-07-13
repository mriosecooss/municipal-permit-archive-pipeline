// Ultimo recurso para archivos portalb_*.pdf que siguieron "sinfecha"/"OTRO_REVISAR"
// tras reparar_portalb_ocr_reforzado.js (que ya agoto DPI 300->900 y PSM 6/3/11).
//
// Hallazgo previo: los escaneos nativos son de baja resolucion (~1670-1710px
// de ancho en la pagina 1), y DPI 900 ya renderiza a ~12x ese tamano nativo --
// subir el DPI mas alla no aporta informacion nueva, solo interpola. Por eso
// este script NO sube el DPI (se queda en 900, el techo util ya alcanzado) y
// en cambio invierte el esfuerzo en:
//   - Barrido amplio de PSM (3,4,6,11,12,1) x OEM (1=LSTM, 0=legacy)
//   - Paginas ampliadas a MAX_PAGINAS=15 (documentos largos, la fecha puede
//     estar mas adentro del expediente)
// Sin limite de tiempo, concurrencia = todos los nucleos.

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);

const TESSERACT_DIR = 'C:/Program Files/Tesseract-OCR';
process.env.PATH = `${process.env.PATH};${TESSERACT_DIR}`;
process.env.TESSDATA_PREFIX = require('./config').TESSDATA_DIR;

const { ROLES_DIR } = require('./config');
const TMP_DIR = path.join(os.tmpdir(), 'dom_ocr_maximo_tmp');
const LANG = 'spa+eng';
const MAX_PAGINAS = 15;
const DPI = 900;
const CONCURRENCY = os.cpus().length;

// (psm, oem) a probar en orden, deteniendose apenas se encuentre year+etiqueta
const COMBOS = [
  [6, 1], [4, 1], [3, 1], [11, 1], [12, 1], [1, 1],
  [6, 0], [11, 0],
];

function safeSlug(s) {
  return String(s).replace(/[\\/:*?"<>|]/g, '-');
}

function fz(code) {
  const fuzzyPart = (p) => p.split('').map((ch) => (ch === '1' ? '[1lI]' : ch)).join('');
  return code.split('.').map(fuzzyPart).join('\\s*[.,;:]?\\s*');
}

function extractFecha(text) {
  const m = text.match(/\b(\d{1,2})\s+de\s+([a-zA-Zéíó]+)\s+de\s+(\d{4})\b/i)
    || text.match(/\b(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})\b/)
    || text.match(/\b(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2})\b/);
  return m ? m[0].trim() : '';
}

function extractYear(text) {
  const fecha = extractFecha(text);
  if (fecha) {
    const y4 = fecha.match(/(\d{4})\b/);
    if (y4) return y4[1];
    const y2 = fecha.match(/[\/\-.](\d{2})$/);
    if (y2) {
      const n = parseInt(y2[1], 10);
      return String(n <= 30 ? 2000 + n : 1900 + n);
    }
  }
  const suelto = text.match(/\b(19[5-9]\d|20[0-4]\d)\b/);
  return suelto ? suelto[1] : '';
}

const CATEGORY_RULES = [
  ['REGULARIZACION_LEY_20898', /LEY\s*N?[°ºo\.]*\s*20\.?898/i],
  ['REGULARIZACION_LEY_20234', /LEY\s*N?[°ºo\.]*\s*20\.?234/i],
  ['REGULARIZACION_LEY_21031', /LEY\s*N?[°ºo\.]*\s*21\.?031/i],
  ['REGULARIZACION_LEY_21051', /LEY\s*N?[°ºo\.]*\s*21\.?051/i],
  ['ZONA_CATASTROFE', new RegExp(`cat[aá]strofe|ley\\s*n?[°ºo\\.]*\\s*21\\.?052|art[íi]culo\\s*${fz('116')}\\s*bis`, 'i')],
  ['REGULARIZACION_2B', new RegExp(`${fz('5.1.4')}\\.?\\s*2\\s*(?:letra\\s*)?b|antes\\s+del\\s+31\\.?07\\.?1959|C\\.?R\\.?E\\.?A`, 'i')],
  ['REGULARIZACION_2A', new RegExp(`${fz('5.1.4')}\\.?\\s*(?:n[°ºo\\.]*\\s*)?2\\s*(?:letra\\s*)?a|${fz('5.1.4')}\\.?\\s*numeral\\s*2\\b`, 'i')],
  ['RADICACION', new RegExp(`${fz('6.2.9')}|RADICACI[OÓ]N`, 'i')],
  ['ANTEPROYECTO', new RegExp(`${fz('5.1.5')}|ANTEPROYECTO`, 'i')],
  ['SUBDIVISION', /SUBDIVISI[OÓ]N/i],
  ['FUSION', /\bFUSI[OÓ]N\b/i],
  ['LOTEO', /\bLOTEO\b/i],
  ['URBANIZACION', /URBANIZACI[OÓ]N/i],
  ['DEMOLICION', /DEMOLICI[OÓ]N/i],
  ['CAMBIO_DESTINO', new RegExp(`CAMBIO\\s+DE\\s+DESTINO|${fz('4.2.2')}`, 'i')],
  ['OBRA_MENOR_NO_ESTRUCTURAL', new RegExp(`${fz('5.1.2')}\\b`, 'i')],
  ['OBRA_MENOR', new RegExp(`OBRA\\s+MENOR|${fz('5.1.4')}\\.?\\s*(?:n[°ºo\\.]*\\s*)?1\\b`, 'i')],
  ['MODIF_PROYECTO', new RegExp(`MODIFICACI[OÓ]N\\s+DE\\s+PROYECTO|${fz('5.1.17')}`, 'i')],
  ['AMPLIACION', new RegExp(`AMPLIACI[OÓ]N|${fz('5.1.4')}\\.?\\s*n[°ºo\\.]*\\s*1\\s*letra\\s*a`, 'i')],
  ['ALTERACION', /ALTERACI[OÓ]N/i],
  ['REPARACION', /REPARACI[OÓ]N/i],
  ['RECONSTRUCCION', /RECONSTRUCCI[OÓ]N/i],
  ['OBRA_NUEVA', new RegExp(`OBRA\\s+NUEVA|${fz('5.1.6')}`, 'i')],
];

const HEADER_ZONE_LENGTH = 3000;

function classifyCategoria(text) {
  const header = text.slice(0, HEADER_ZONE_LENGTH);
  for (const [label, regex] of CATEGORY_RULES) {
    if (regex.test(header)) return label;
  }
  for (const [label, regex] of CATEGORY_RULES) {
    if (regex.test(text)) return label;
  }
  return '';
}

function extractTipoDocumento(text) {
  if (/RECEPCI[OÓ]N\s+(DEFINITIVA|PARCIAL)/i.test(text)) return 'RECEPCION';
  if (/PERMISO\s+DE\s+EDIFICACI[OÓ]N/i.test(text)) return 'PERMISO';
  if (/CERTIFICADO/i.test(text)) return 'CERTIFICADO';
  if (/RESOLUCI[OÓ]N/i.test(text)) return 'RESOLUCION';
  return '';
}

function etiquetaDe(text) {
  return classifyCategoria(text) || extractTipoDocumento(text) || '';
}

function extractCodigoTramite(text) {
  const m = text.match(/\(\s*((?:[A-ZÁÉÍÓÚ]\.\s*){2,6})-?\s*(\d\s*[.,]\s*\d\s*[.,]\s*\d{1,3})[^)]{0,20}\)/);
  if (m) {
    const letras = m[1].replace(/[.\s]/g, '');
    const numero = m[2].replace(/\s/g, '').replace(/,/g, '.');
    return `${letras}-${numero}`;
  }
  const lt = text.match(/Ley\s*N?[°ºo.]*\s*(\d{2}\.?\d{3})\s*T[ií]tulo\s*([IVX]+|\d+)/i);
  if (lt) return `LEY${lt[1].replace('.', '')}-T${lt[2].toUpperCase()}`;
  return '';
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

async function renderPagina(pdfPath, pagina, base) {
  await execFileAsync('pdftoppm', ['-png', '-r', String(DPI), '-f', String(pagina), '-l', String(pagina), pdfPath, base]);
  const dir = path.dirname(base);
  const prefix = path.basename(base);
  const candidatos = fs.readdirSync(dir).filter((f) => f.startsWith(`${prefix}-`));
  return candidatos.length ? path.join(dir, candidatos[0]) : '';
}

async function ocrImagen(png, psm, oem) {
  try {
    const { stdout } = await execFileAsync('tesseract', [png, 'stdout', '-l', LANG, '--psm', String(psm), '--oem', String(oem)], { maxBuffer: 1024 * 1024 * 40 });
    return stdout || '';
  } catch (e) {
    return '';
  }
}

async function clasificarMaximo(pdfPath, baseName) {
  const base = path.join(TMP_DIR, baseName);
  let year = '', etiqueta = '', codigo = '', comboUsado = -1;

  for (let p = 1; p <= MAX_PAGINAS; p++) {
    let png = '';
    try {
      png = await renderPagina(pdfPath, p, `${base}_p${p}`);
    } catch (e) {
      continue;
    }
    if (!png) continue;

    for (let ci = 0; ci < COMBOS.length; ci++) {
      const [psm, oem] = COMBOS[ci];
      const texto = await ocrImagen(png, psm, oem);
      if (!texto) continue;
      if (!year) year = extractYear(texto);
      if (!etiqueta) etiqueta = etiquetaDe(texto);
      if (!codigo) codigo = extractCodigoTramite(texto);
      if (year && etiqueta) { comboUsado = ci; break; }
    }
    try { fs.unlinkSync(png); } catch (e) {}
    if (year && etiqueta) break;
  }
  return { year, etiqueta, codigo, comboUsado };
}

async function pool(items, worker, concurrency) {
  let i = 0, activos = 0;
  return new Promise((resolve) => {
    function siguiente() {
      if (i >= items.length && activos === 0) return resolve();
      while (activos < concurrency && i < items.length) {
        const item = items[i++];
        activos++;
        Promise.resolve(worker(item)).finally(() => { activos--; siguiente(); });
      }
    }
    siguiente();
  });
}

async function main() {
  fs.mkdirSync(TMP_DIR, { recursive: true });
  const roles = fs.readdirSync(ROLES_DIR).filter((r) => fs.statSync(path.join(ROLES_DIR, r)).isDirectory());

  const tareas = [];
  for (const rol of roles) {
    const dir = path.join(ROLES_DIR, rol);
    for (const f of fs.readdirSync(dir)) {
      const m = f.match(/^(sinfecha|\d{4})_(?:(.+)_)?portalb(\d+)(?:_\d+)?\.pdf$/i);
      if (!m) continue;
      const [, yearOrSinfecha, middle, numero] = m;
      const yearFalta = yearOrSinfecha === 'sinfecha';
      const etiquetaFalta = /OTRO_REVISAR/.test(middle || '');
      if (!yearFalta && !etiquetaFalta) continue;
      tareas.push({ dir, f, rol, numero, yearFalta, etiquetaFalta });
    }
  }
  console.log(`Archivos portalb a reprocesar con OCR maximo (sinfecha y/o OTRO_REVISAR): ${tareas.length}`);
  console.log(`DPI=${DPI} (techo util, no se sube mas), paginas hasta ${MAX_PAGINAS}, combos PSM/OEM: ${COMBOS.length}, nucleos: ${CONCURRENCY}`);

  let mejorados = 0, sinMejora = 0, procesados = 0;
  const inicio = Date.now();
  let ultimoReporte = Date.now();

  await pool(tareas, async (tarea) => {
    const pdfPath = path.join(tarea.dir, tarea.f);
    const baseName = `${safeSlug(tarea.rol)}_${tarea.numero}`;
    const { year, etiqueta, codigo } = await clasificarMaximo(pdfPath, baseName);

    const mejoroYear = tarea.yearFalta && !!year;
    const mejoroEtiqueta = tarea.etiquetaFalta && !!etiqueta;
    if (mejoroYear || mejoroEtiqueta) {
      const yearSlug = year || 'sinfecha';
      const etiquetaSlug = safeSlug(etiqueta || 'OTRO_REVISAR');
      const prefijoCodigo = codigo ? `${safeSlug(codigo)}_` : '';
      const nuevoNombre = renombrarUnico(tarea.dir, `${yearSlug}_${prefijoCodigo}${etiquetaSlug}_portalb${tarea.numero}.pdf`);
      try {
        fs.renameSync(pdfPath, path.join(tarea.dir, nuevoNombre));
        mejorados++;
      } catch (e) {
        console.log(`  no se pudo renombrar: ${tarea.f} -- ${e.code || e.message}`);
      }
    } else {
      sinMejora++;
    }
    procesados++;

    if (Date.now() - ultimoReporte > 30000) {
      ultimoReporte = Date.now();
      const seg = (Date.now() - inicio) / 1000;
      const ritmo = procesados / seg;
      const restante = (tareas.length - procesados) / ritmo;
      console.log(`  ...${procesados}/${tareas.length} (mejorados: ${mejorados}, sin mejora: ${sinMejora}) ~${Math.round(restante)}s restantes`);
    }
  }, CONCURRENCY);

  console.log(`\nListo. Procesados: ${procesados} | mejorados: ${mejorados} | sin mejora: ${sinMejora}`);
}

main().catch((err) => {
  console.error('Fallo:', err);
  process.exit(1);
});
