// Pasada RETROACTIVA de una sola vez: agrega el segmento de codigo de
// tramite (ej. "RMPE-5.1.17") a los archivos que ordenar_desktop_roles.js
// YA renombro antes de que existiera esta deteccion. No toca archivos que
// ya tengan un codigo insertado (idempotente: se puede volver a correr sin
// duplicar el segmento).
//
// dom_*.pdf ya ordenados: "{year}_{categoria}_domN(_n)?.pdf" -> se extrae
// el codigo via pdftotext (rapido, ya tienen capa de texto nativa).
// portalb_*.pdf ya ordenados: "{year}_{etiqueta}_portalbN(_n)?.pdf" -> se extrae
// el codigo via OCR (no hay texto nativo, mismo proceso que la clasificacion
// original: hasta 3 paginas a 300dpi).

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);

const { ROLES_DIR } = require('./config');

const TESSERACT_DIR = 'C:/Program Files/Tesseract-OCR';
process.env.PATH = `${process.env.PATH};${TESSERACT_DIR}`;

const TMP_DIR = path.join(os.tmpdir(), 'permit_codigo_retro_tmp');
const CONCURRENCY = os.cpus().length; // todos los nucleos disponibles
const DPI = 600;
const MAX_PAGINAS_OCR = 3;

function safeSlug(s) {
  return String(s).replace(/[\\/:*?"<>|]/g, '-');
}

function extractCodigoTramite(text) {
  const m = text.match(/\(\s*((?:[A-ZÁÉÍÓÚ]\.\s*){2,6})-?\s*(\d\s*[.,]\s*\d\s*[.,]\s*\d{1,3})[^)]{0,20}\)/);
  if (m) {
    const letras = m[1].replace(/[.\s]/g, '');
    const numero = m[2].replace(/\s/g, '').replace(/,/g, '.');
    return `${letras}-${numero}`;
  }
  // Variante "Ley N Titulo N" (CERTIFICADO DE REGULARIZACION: Ley 20.898,
  // 20.234, 21.031, 21.051, etc. no traen el codigo OGUC entre parentesis).
  // NO se agrega un fallback generico de "cualquier ley mencionada" -- se
  // probo y enganchaba referencias legales boilerplate irrelevantes (ej.
  // "Ley 18.168" citada de pasada en un permiso de obra menor), generando
  // ruido en vez de clasificacion util. Solo estos dos patrones especificos
  // y verificados.
  const lt = text.match(/Ley\s*N?[°ºo.]*\s*(\d{2}\.?\d{3})\s*T[ií]tulo\s*([IVX]+|\d+)/i);
  if (lt) return `LEY${lt[1].replace('.', '')}-T${lt[2].toUpperCase()}`;
  return '';
}

// Si el segmento ya parece un codigo (ej. "RMPE-5.1.17"), ya fue procesado.
function pareceCodigo(segmento) {
  return /^[A-Z]{2,8}-\d/.test(segmento);
}

// El codigo de tramite siempre aparece cerca del titulo, en la mitad
// superior derecha de la pagina 1 (verificado en todos los ejemplos
// reales encontrados). Recortar esa zona directamente con pdftoppm
// (-x -y -W -H, en vez de renderizar la pagina completa) reduce el area a
// OCRear en ~80% -- mismo truco ya usado en ocr_reintentar2.js para el
// recuadro de ROL SII.
const X_FRAC = 0.38, W_FRAC = 0.62, Y_FRAC = 0.0, H_FRAC = 0.35;

async function getPageSizePts(pdfPath) {
  try {
    const { stdout } = await execFileAsync('pdfinfo', [pdfPath]);
    const m = stdout.match(/Page size:\s*([\d.]+)\s*x\s*([\d.]+)\s*pts/);
    if (!m) return null;
    return { w: parseFloat(m[1]), h: parseFloat(m[2]) };
  } catch (e) {
    return null;
  }
}

async function ocrRecuadroSuperiorDerecho(pdfPath, base) {
  try {
    const size = await getPageSizePts(pdfPath);
    if (!size) return '';
    const fullWpx = Math.round((size.w / 72) * DPI);
    const fullHpx = Math.round((size.h / 72) * DPI);
    const x = Math.round(fullWpx * X_FRAC);
    const wpx = Math.round(fullWpx * W_FRAC);
    const y = Math.round(fullHpx * Y_FRAC);
    const hpx = Math.round(fullHpx * H_FRAC);
    await execFileAsync('pdftoppm', ['-png', '-r', String(DPI), '-f', '1', '-l', '1', '-x', String(x), '-y', String(y), '-W', String(wpx), '-H', String(hpx), pdfPath, base]);
    const candidatos = fs.readdirSync(path.dirname(base)).filter((f) => f.startsWith(`${path.basename(base)}-`));
    if (!candidatos.length) return '';
    const png = path.join(path.dirname(base), candidatos[0]);
    const { stdout } = await execFileAsync('tesseract', [png, 'stdout', '-l', 'eng'], { maxBuffer: 1024 * 1024 * 40 });
    fs.unlinkSync(png);
    return stdout || '';
  } catch (e) {
    return '';
  }
}

async function extraerCodigoOcr(pdfPath, baseName) {
  const base = path.join(TMP_DIR, baseName);
  const texto = await ocrRecuadroSuperiorDerecho(pdfPath, `${base}_p1`);
  return texto ? extractCodigoTramite(texto) : '';
}

async function extraerCodigoTexto(pdfPath) {
  try {
    const { stdout } = await execFileAsync('pdftotext', ['-enc', 'UTF-8', '-f', '1', '-l', '1', pdfPath, '-'], { maxBuffer: 1024 * 1024 * 10 });
    return extractCodigoTramite(stdout);
  } catch (e) {
    return '';
  }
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
  const roles = fs.readdirSync(ROLES_DIR).filter((r) => fs.statSync(path.join(ROLES_DIR, r)).isDirectory());
  console.log(`Roles a revisar: ${roles.length} | nucleos: ${CONCURRENCY}`);

  const tareasDom = [];
  const tareasPortalB = [];
  for (const rol of roles) {
    const dir = path.join(ROLES_DIR, rol);
    const files = fs.readdirSync(dir);
    for (const f of files) {
      let m = f.match(/^(\d{4}|sinfecha)_(.+)_dom(\d+)(_\d+)?\.pdf$/i);
      if (m && !pareceCodigo(m[2])) {
        tareasDom.push({ dir, f, year: m[1], categoria: m[2], numero: m[3], suf: m[4] || '' });
        continue;
      }
      m = f.match(/^(\d{4}|sinfecha)_(.+)_portalb(\d+)(_\d+)?\.pdf$/i);
      if (m && !pareceCodigo(m[2])) {
        tareasPortalB.push({ dir, f, year: m[1], etiqueta: m[2], numero: m[3], suf: m[4] || '' });
      }
    }
  }
  console.log(`dom_ ya ordenados a revisar: ${tareasDom.length}`);
  console.log(`portalb_ ya ordenados a revisar: ${tareasPortalB.length}`);

  // dom_ usa pdftotext (no OCR, no depende de DPI) -- si ya se corrio una
  // vez sobre todo el corpus, los que quedan sin codigo son negativos
  // confirmados y no hace falta re-chequearlos. Saltar con SKIP_DOM=1.
  const SKIP_DOM = process.env.SKIP_DOM === '1';
  let domConCodigo = 0, domProcesados = 0;
  const inicioDom = Date.now();
  let ultimoReporteDom = Date.now();
  await pool(SKIP_DOM ? [] : tareasDom, async (t) => {
    const codigo = await extraerCodigoTexto(path.join(t.dir, t.f));
    domProcesados++;
    if (codigo) {
      const nuevoNombre = renombrarUnico(t.dir, `${t.year}_${safeSlug(codigo)}_${t.categoria}_dom${t.numero}${t.suf}.pdf`);
      try {
        fs.renameSync(path.join(t.dir, t.f), path.join(t.dir, nuevoNombre));
        domConCodigo++;
      } catch (e) {
        console.log(`  [dom] no se pudo renombrar (probablemente abierto en otro programa): ${t.f} -- ${e.code || e.message}`);
      }
    }
    if (Date.now() - ultimoReporteDom > 30000) {
      ultimoReporteDom = Date.now();
      const seg = (Date.now() - inicioDom) / 1000;
      const ritmo = domProcesados / seg;
      const restante = (tareasDom.length - domProcesados) / ritmo;
      console.log(`  [dom] ...${domProcesados}/${tareasDom.length} (con codigo: ${domConCodigo}) ~${Math.round(restante)}s restantes`);
    }
  }, CONCURRENCY);
  if (SKIP_DOM) {
    console.log(`dom_ omitido (SKIP_DOM=1) -- ya se reviso exhaustivamente antes\n`);
  } else {
    console.log(`dom_ terminado: ${domProcesados} revisados, ${domConCodigo} con codigo agregado\n`);
  }

  let portalbConCodigo = 0, portalbProcesados = 0;
  const inicioPortalB = Date.now();
  let ultimoReportePortalB = Date.now();
  await pool(tareasPortalB, async (t) => {
    const baseName = `${safeSlug(path.basename(t.dir))}_${t.numero}`;
    const codigo = await extraerCodigoOcr(path.join(t.dir, t.f), baseName);
    portalbProcesados++;
    if (codigo) {
      const nuevoNombre = renombrarUnico(t.dir, `${t.year}_${safeSlug(codigo)}_${t.etiqueta}_portalb${t.numero}${t.suf}.pdf`);
      try {
        fs.renameSync(path.join(t.dir, t.f), path.join(t.dir, nuevoNombre));
        portalbConCodigo++;
      } catch (e) {
        console.log(`  [portalb] no se pudo renombrar (probablemente abierto en otro programa): ${t.f} -- ${e.code || e.message}`);
      }
    }
    if (Date.now() - ultimoReportePortalB > 30000) {
      ultimoReportePortalB = Date.now();
      const seg = (Date.now() - inicioPortalB) / 1000;
      const ritmo = portalbProcesados / seg;
      const restante = (tareasPortalB.length - portalbProcesados) / ritmo;
      console.log(`  [portalb] ...${portalbProcesados}/${tareasPortalB.length} (con codigo: ${portalbConCodigo}) ~${Math.round(restante)}s restantes`);
    }
  }, CONCURRENCY);
  console.log(`portalb_ terminado: ${portalbProcesados} revisados, ${portalbConCodigo} con codigo agregado`);
}

main().catch((err) => {
  console.error('Fallo:', err);
  process.exit(1);
});
