// Reordena los archivos YA DESCARGADOS dentro de Desktop/Roles/{rol}/,
// agregando un prefijo "{año}_{categoria}_" a cada archivo para que al
// abrir la carpeta en Windows queden ordenados cronologicamente y
// agrupados por tipo de tramite, sin cambiar la estructura de carpetas
// (la carpeta de nivel superior sigue siendo el Rol SII).
//
// - dom_*.pdf (copias de el portal A (transparencia activa)): el año y la categoria
//   ya se conocen con certeza via salida/resoluciones_todas.csv (mismo
//   archivo que uso extract.js), no requieren OCR.
// - portalb_doc_*.pdf (descargas del portal portal B (consulta ciudadana de expedientes)): son escaneos SIN capa
//   de texto (verificado con pdftotext, ~5 caracteres de basura) y la
//   fecha del PDF (metadata) es la fecha de descarga, no la del
//   documento -- se necesita OCR real de las primeras paginas para
//   encontrar la fecha/categoria impresas en el propio documento.
//
// No se toca ningun archivo que no matchee esos dos patrones (ej. los
// PDFs con nombre manual tipo "{rol}-APELLIDO_NOMBRE.pdf" que el usuario
// ya tenia antes de automatizar esto).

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
const { ROLES_DIR } = require('./config');
const TMP_DIR = path.join(os.tmpdir(), 'dom_ordenar_tmp');

const CONCURRENCY = os.cpus().length; // todos los nucleos disponibles, a pedido del usuario
const DPI = 300;
const MAX_PAGINAS_OCR = 3; // paginas a intentar antes de rendirse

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

// ---- Clasificacion (copiado/adaptado de extract.js, misma logica) ----

function extractFecha(text) {
  const m = text.match(/\b(\d{1,2})\s+de\s+([a-zA-Zéíó]+)\s+de\s+(\d{4})\b/i)
    || text.match(/\b(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})\b/);
  return m ? m[0].trim() : '';
}

function extractYear(text) {
  const fecha = extractFecha(text);
  if (fecha) {
    const y = fecha.match(/(\d{4})\b/);
    if (y) return y[1];
  }
  // Respaldo: cualquier año 19xx/20xx suelto en el texto (ej. "AÑO 2006").
  const suelto = text.match(/\b(19[5-9]\d|20[0-4]\d)\b/);
  return suelto ? suelto[1] : '';
}

function fz(code) {
  const fuzzyPart = (p) => p.split('').map((ch) => (ch === '1' ? '[1lI]' : ch)).join('');
  return code.split('.').map(fuzzyPart).join('\\s*[.,;:]?\\s*');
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

// Codigo de tramite impreso entre parentesis cerca del titulo, ej.
// "(R.M.P.E. - 5.1.17.)" o "(P.A.V.S. 5.1.4. - 6.1.11.)" -- abreviatura del
// tipo de tramite + numero de articulo/circular OGUC. Exige que las letras
// vengan separadas por puntos para evitar falsos positivos como
// "(1,5% Art. 130 LGUC)". Cobertura parcial (~10% global, mas alta en
// PERMISOS/RECEPCIONES; los CERTIFICADO DE REGULARIZACION no suelen traerlo).
function extractCodigoTramite(text) {
  const m = text.match(/\(\s*((?:[A-ZÁÉÍÓÚ]\.\s*){2,6})-?\s*(\d\s*[.,]\s*\d\s*[.,]\s*\d{1,3})[^)]{0,20}\)/);
  if (m) {
    const letras = m[1].replace(/[.\s]/g, '');
    const numero = m[2].replace(/\s/g, '').replace(/,/g, '.');
    return `${letras}-${numero}`;
  }
  // Variante para CERTIFICADO DE REGULARIZACION (Ley 20.898/20.234/21.031/21.051,
  // etc.): no traen el codigo OGUC entre parentesis, pero si la referencia a
  // la ley en la esquina superior derecha, ej. "Ley 20.898 Titulo I".
  // NO se agrega un fallback generico de "cualquier ley mencionada" -- se
  // probo y enganchaba referencias legales boilerplate irrelevantes (ej.
  // "Ley 18.168" citada de pasada en un permiso de obra menor), generando
  // ruido en vez de clasificacion util. Solo estos dos patrones especificos
  // y verificados.
  const lt = text.match(/Ley\s*N?[°ºo.]*\s*(\d{2}\.?\d{3})\s*T[ií]tulo\s*([IVX]+|\d+)/i);
  if (lt) return `LEY${lt[1].replace('.', '')}-T${lt[2].toUpperCase()}`;
  return '';
}

// ---- OCR para portalb_doc_*.pdf ----

async function ocrPagina(pdfPath, pagina, base) {
  try {
    await execFileAsync('pdftoppm', ['-png', '-r', String(DPI), '-f', String(pagina), '-l', String(pagina), pdfPath, base]);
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

async function clasificarPortalBDoc(pdfPath, baseName) {
  const base = path.join(TMP_DIR, baseName);
  let year = '';
  let etiqueta = '';
  let codigo = '';
  for (let p = 1; p <= MAX_PAGINAS_OCR; p++) {
    const texto = await ocrPagina(pdfPath, p, `${base}_p${p}`);
    if (!texto) continue;
    if (!year) year = extractYear(texto);
    if (!etiqueta) etiqueta = etiquetaDe(texto);
    if (!codigo) codigo = extractCodigoTramite(texto);
    if (year && etiqueta) break;
  }
  return { year, etiqueta, codigo };
}

// ---- pool generico ----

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

async function main() {
  fs.mkdirSync(TMP_DIR, { recursive: true });
  const domMap = loadDomMap();

  const roles = fs.readdirSync(ROLES_DIR).filter((r) => fs.statSync(path.join(ROLES_DIR, r)).isDirectory());
  console.log(`Roles a procesar: ${roles.length} | nucleos usados: ${CONCURRENCY}`);

  // Un solo readdirSync por carpeta de rol, reutilizado para clasificar
  // tanto dom_*.pdf (paso 1) como portalb_doc_*.pdf (paso 2) -- antes se leia
  // el directorio dos veces por rol en cada ciclo.
  const filesPorRol = new Map();
  for (const rol of roles) {
    const dir = path.join(ROLES_DIR, rol);
    filesPorRol.set(rol, fs.readdirSync(dir));
  }

  // --- Paso 1: dom_*.pdf (rapido, sin OCR, via CSV; + codigo de tramite via pdftotext) ---
  const tareasDom = [];
  for (const rol of roles) {
    const dir = path.join(ROLES_DIR, rol);
    const files = filesPorRol.get(rol);
    for (const f of files) {
      const m = f.match(/^dom_(\d{4})_([a-z_]+)_(\d+)\.pdf$/i);
      if (!m) continue;
      tareasDom.push({ dir, f, fileYear: m[1], numero: m[3] });
    }
  }
  let domRenombrados = 0, domSinDatos = 0;
  await pool(tareasDom, async (tarea) => {
    const { dir, f, fileYear, numero } = tarea;
    const info = domMap.get(f.replace(/^dom_/, ''));
    let year = fileYear;
    let categoria = 'OTRO_REVISAR';
    if (info) {
      categoria = info.categoria || categoria;
      if (info.fecha) {
        const y = info.fecha.match(/(\d{4})/);
        if (y) year = y[1];
      }
    } else {
      domSinDatos++;
    }
    let codigo = '';
    try {
      const { stdout } = await execFileAsync('pdftotext', ['-enc', 'UTF-8', '-f', '1', '-l', '1', path.join(dir, f), '-'], { maxBuffer: 1024 * 1024 * 10 });
      codigo = extractCodigoTramite(stdout);
    } catch (e) { /* sin texto extraible, se sigue sin codigo */ }
    const prefijoCodigo = codigo ? `${safeSlug(codigo)}_` : '';
    const nuevoNombre = renombrarUnico(dir, `${year}_${prefijoCodigo}${safeSlug(categoria)}_dom${numero}.pdf`);
    try {
      fs.renameSync(path.join(dir, f), path.join(dir, nuevoNombre));
      domRenombrados++;
    } catch (e) {
      console.log(`  [dom] no se pudo renombrar (probablemente abierto en otro programa): ${f} -- ${e.code || e.message}`);
    }
  }, CONCURRENCY);
  console.log(`dom_*.pdf renombrados: ${domRenombrados} (sin match en CSV: ${domSinDatos})\n`);

  // --- Paso 2: portalb_doc_*.pdf (requiere OCR, paralelizado a maximo) ---
  const tareas = [];
  for (const rol of roles) {
    const dir = path.join(ROLES_DIR, rol);
    const files = filesPorRol.get(rol);
    for (const f of files) {
      const m = f.match(/^portalb_doc_(\d+)\.pdf$/i);
      if (!m) continue;
      tareas.push({ dir, f, numero: m[1], rol });
    }
  }
  console.log(`portalb_doc_*.pdf a clasificar via OCR: ${tareas.length}`);

  let procesados = 0, conFecha = 0, conEtiqueta = 0;
  const inicio = Date.now();
  let ultimoReporte = Date.now();

  await pool(tareas, async (tarea) => {
    const pdfPath = path.join(tarea.dir, tarea.f);
    const baseName = `${safeSlug(tarea.rol)}_${tarea.numero}`;
    const { year, etiqueta, codigo } = await clasificarPortalBDoc(pdfPath, baseName);
    if (year) conFecha++;
    if (etiqueta) conEtiqueta++;
    const yearSlug = year || 'sinfecha';
    const etiquetaSlug = safeSlug(etiqueta || 'OTRO_REVISAR');
    const prefijoCodigo = codigo ? `${safeSlug(codigo)}_` : '';
    const nuevoNombre = renombrarUnico(tarea.dir, `${yearSlug}_${prefijoCodigo}${etiquetaSlug}_portalb${tarea.numero}.pdf`);
    try {
      fs.renameSync(pdfPath, path.join(tarea.dir, nuevoNombre));
    } catch (e) {
      console.log(`  [portalb] no se pudo renombrar (probablemente abierto en otro programa): ${tarea.f} -- ${e.code || e.message}`);
    }
    procesados++;

    if (Date.now() - ultimoReporte > 30000) {
      ultimoReporte = Date.now();
      const seg = (Date.now() - inicio) / 1000;
      const ritmo = procesados / seg;
      const restante = (tareas.length - procesados) / ritmo;
      console.log(`  ...${procesados}/${tareas.length} (con fecha: ${conFecha}, con etiqueta: ${conEtiqueta}) ~${Math.round(restante)}s restantes`);
    }
  }, CONCURRENCY);

  console.log(`\nListo. portalb_doc_ procesados: ${procesados} | con fecha: ${conFecha} | con etiqueta: ${conEtiqueta} | sin ninguna: ${procesados - Math.max(conFecha, conEtiqueta)}`);
}

main().catch((err) => {
  console.error('Fallo el reordenamiento:', err);
  process.exit(1);
});
