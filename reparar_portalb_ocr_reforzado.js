// Reintenta la clasificacion (fecha/categoria) de archivos portalb_*.pdf que
// quedaron como "sinfecha" y/o "OTRO_REVISAR" tras el primer paso de OCR.
// Estrategia reforzada, escalando solo si el intento anterior no encontro
// year+etiqueta:
//   Tier 1: hasta MAX_PAGINAS paginas, DPI 300, lang spa+eng, PSM 6
//   Tier 2: mismas paginas, DPI 300, PSM 3 (automatico)
//   Tier 3: mismas paginas, DPI 900 (maximo), PSM 11 (texto disperso)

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
const TMP_DIR = path.join(os.tmpdir(), 'dom_ocr_reforzado_tmp');
const LANG = 'spa+eng';
const MAX_PAGINAS = 8;
const CONCURRENCY = os.cpus().length;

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

async function ocrPagina(pdfPath, pagina, base, dpi, psm) {
  try {
    await execFileAsync('pdftoppm', ['-png', '-r', String(dpi), '-f', String(pagina), '-l', String(pagina), pdfPath, base]);
    const candidatos = fs.readdirSync(path.dirname(base)).filter((f) => f.startsWith(`${path.basename(base)}-`));
    if (!candidatos.length) return '';
    const png = path.join(path.dirname(base), candidatos[0]);
    const { stdout } = await execFileAsync('tesseract', [png, 'stdout', '-l', LANG, '--psm', String(psm)], { maxBuffer: 1024 * 1024 * 40 });
    fs.unlinkSync(png);
    return stdout || '';
  } catch (e) {
    return '';
  }
}

async function clasificarConTier(pdfPath, baseName, dpi, psm) {
  const base = path.join(TMP_DIR, baseName);
  let year = '', etiqueta = '', codigo = '';
  for (let p = 1; p <= MAX_PAGINAS; p++) {
    const texto = await ocrPagina(pdfPath, p, `${base}_p${p}_d${dpi}_s${psm}`, dpi, psm);
    if (!texto) continue;
    if (!year) year = extractYear(texto);
    if (!etiqueta) etiqueta = etiquetaDe(texto);
    if (!codigo) codigo = extractCodigoTramite(texto);
    if (year && etiqueta) break;
  }
  return { year, etiqueta, codigo };
}

async function clasificarPortalBDocReforzado(pdfPath, baseName) {
  // Tier 1: paginas ampliadas, DPI normal, PSM por defecto
  let r = await clasificarConTier(pdfPath, baseName, 300, 6);
  if (r.year && r.etiqueta) return { ...r, tier: 1 };
  // Tier 2: reintento con otro modo de segmentacion de Tesseract (mismo DPI)
  const r2 = await clasificarConTier(pdfPath, baseName, 300, 3);
  r = { year: r.year || r2.year, etiqueta: r.etiqueta || r2.etiqueta, codigo: r.codigo || r2.codigo };
  if (r.year && r.etiqueta) return { ...r, tier: 2 };
  // Tier 3: DPI maximo + PSM para texto disperso, ultimo recurso
  const r3 = await clasificarConTier(pdfPath, baseName, 900, 11);
  r = { year: r.year || r3.year, etiqueta: r.etiqueta || r3.etiqueta, codigo: r.codigo || r3.codigo };
  return { ...r, tier: r.year || r.etiqueta ? 3 : 0 };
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
  const limite = parseInt(process.argv[2], 10);
  const tareasFinal = limite ? tareas.slice(0, limite) : tareas;
  console.log(`Archivos portalb a reprocesar (sinfecha y/o OTRO_REVISAR): ${tareas.length}${limite ? ` (limitado a ${limite} para prueba)` : ''}`);

  let mejorados = 0, sinMejora = 0, procesados = 0;
  const inicio = Date.now();
  let ultimoReporte = Date.now();
  const tierStats = { 1: 0, 2: 0, 3: 0, 4: 0, 0: 0 };

  await pool(tareasFinal, async (tarea) => {
    const pdfPath = path.join(tarea.dir, tarea.f);
    const baseName = `${safeSlug(tarea.rol)}_${tarea.numero}`;
    const { year, etiqueta, codigo, tier } = await clasificarPortalBDocReforzado(pdfPath, baseName);
    tierStats[tier] = (tierStats[tier] || 0) + 1;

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
      const restante = (tareasFinal.length - procesados) / ritmo;
      console.log(`  ...${procesados}/${tareasFinal.length} (mejorados: ${mejorados}, sin mejora: ${sinMejora}) ~${Math.round(restante)}s restantes`);
    }
  }, CONCURRENCY);

  console.log(`\nListo. Procesados: ${procesados} | mejorados: ${mejorados} | sin mejora: ${sinMejora}`);
  console.log('Distribucion por tier (0 = no encontro nada):', tierStats);
}

main().catch((err) => {
  console.error('Fallo:', err);
  process.exit(1);
});
