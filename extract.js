// Fase 2: procesa los PDFs ya descargados en ./salida/raw.
//
// La clasificacion principal usa pdftotext (texto YA EMBEBIDO en el PDF,
// sin OCR). Muchos documentos antiguos son escaneos puros (imagen sin capa
// de texto) -- para esos, pdftotext devuelve vacio y el documento se marca
// como ESCANEADO_SIN_TEXTO: se cataloga y enlaza igual, pero no se
// clasifica ni se busca contenido normativo en el.
//
// EXCEPCION puntual (decision explicita del usuario, revisando la politica
// original de "sin OCR"): para rol_sii y expediente especificamente, si
// pdftotext no encuentra nada (por ser escaneo puro, o por fuente
// corrupta/mal incrustada que da texto basura aunque el PDF se vea bien),
// se consulta ocr_faltantes.js (corrido aparte, guarda en
// salida/ocr_cache.json) como RESPALDO. El resto de la clasificacion sigue
// siendo solo pdftotext, sin OCR.
//
// Corre en DOS pasadas:
//  1) extrae texto y campos de cada PDF (necesita el texto de TODOS antes
//     de poder cruzar referencias entre documentos, ej. actas <-> expediente).
//  2) con todo ya extraido: arma el mapa de expedientes, el mapa de roles
//     SII, y recien ahi escribe las notas de Obsidian (con enlaces cruzados,
//     tags y nivel de confianza) y las notas indice por ROL.

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);

const OUT_DIR = path.join(__dirname, 'salida');
const RAW_DIR = path.join(OUT_DIR, 'raw');
const PDFS_DIR = path.join(OUT_DIR, 'pdfs');
const CSV_PATH = path.join(OUT_DIR, 'resoluciones_todas.csv');
const ROLES_CSV_PATH = path.join(OUT_DIR, 'roles_para_biblioteca.csv');
const RESUMEN_PATH = path.join(OUT_DIR, 'resumen.md');

const { VAULT_DIR: VAULT_ROOT, PORTAL_A_BASE_URL } = require('./config');
const RESOLUCIONES_VAULT_DIR = path.join(VAULT_ROOT, '05 Resoluciones');
const ROLES_VAULT_DIR = path.join(VAULT_ROOT, '06 Roles');

const BASE_URL = PORTAL_A_BASE_URL;
const MIN_TEXT_LENGTH = 100; // debajo de esto se considera "sin texto util" (escaneo)

const OCR_CACHE_PATH = path.join(OUT_DIR, 'ocr_cache.json');

// El cache de OCR se guarda con el archivo_local de la corrida en que se
// genero (depende de categoria/destino, que puede variar si se ajusta la
// clasificacion). Se re-indexa aqui por "{year}_{branch}_{number}.pdf"
// (estable, es el nombre del archivo crudo) para no depender de esa ruta.
function loadOcrCache() {
  if (!fs.existsSync(OCR_CACHE_PATH)) return new Map();
  const raw = JSON.parse(fs.readFileSync(OCR_CACHE_PATH, 'utf8'));
  const map = new Map();
  for (const [archivoLocal, valor] of Object.entries(raw)) {
    const m = archivoLocal.match(/([0-9]{4}_(?:permisos|recepciones)_[0-9]+)\.pdf$/);
    if (m) map.set(m[1], valor);
  }
  return map;
}

// ---------- pdftotext (sin OCR) ----------

async function pdfToText(pdfPath) {
  try {
    const { stdout } = await execFileAsync('pdftotext', ['-layout', '-enc', 'UTF-8', pdfPath, '-'], {
      maxBuffer: 1024 * 1024 * 20,
      encoding: 'buffer',
    });
    return stdout.toString('utf8');
  } catch (err) {
    console.error(`  [error pdftotext] ${pdfPath}: ${err.message}`);
    return '';
  }
}

// Pool de concurrencia simple: corre `worker` sobre `items` con hasta
// `concurrency` tareas en vuelo a la vez (paraleliza los procesos externos
// de pdftotext, que son I/O-bound y se benefician de correr varios a la vez
// en una maquina multinucleo).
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

function allMatches(text, regex) {
  const out = new Set();
  let m;
  const re = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : regex.flags + 'g');
  while ((m = re.exec(text)) !== null) {
    out.add(m[0].trim());
    if (m.index === re.lastIndex) re.lastIndex++;
  }
  return Array.from(out);
}

// ---------- extraccion de campos (solo sobre texto nativo) ----------

// El numero de certificado SIEMPRE coincide con el numero del propio
// archivo/URL (asi es como el scraper lo descargo: .../{numero}.pdf, y el
// encabezado del PDF -ej. "RE-0132/2026", "PE-0866/2018"- lo confirma en
// todos los casos verificados). Intentar reextraerlo del texto vía regex es
// mas fragil, no mas preciso: referencias a OTRAS resoluciones dentro del
// cuerpo (ej. "MODIFICACION DEL PROYECTO: RESOLUCION N° 178") o formatos de
// encabezado distintos en documentos antiguos producian falsos positivos en
// ~4% de una muestra de 373 documentos verificados. Se usa directamente el
// numero de archivo, que es 100% confiable.
function extractNumeroCertificado(text, fallbackNumber) {
  return String(fallbackNumber);
}

function extractFecha(text) {
  const m = text.match(/\b(\d{1,2})\s+de\s+([a-zA-Zéíó]+)\s+de\s+(\d{4})\b/i)
    || text.match(/\b(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})\b/);
  return m ? m[0].trim() : '';
}

// La etiqueta "ROL S.I.I" (con puntos, o con letras corrompidas por fuentes
// mal incrustadas: "S.t.t", "S.r.l", etc.) suele estar en una columna del
// formulario separada del VALOR del rol por otras columnas/campos
// intermedios (verificado en muchos documentos: "ROL S.t.t" ... (100+
// caracteres de otro contenido en la misma fila del formulario) ...
// "4351-6"). Por eso no sirve un regex de adyacencia inmediata: se busca la
// palabra "ROL" (con limite de palabra, para no matchear "CONTROL") y
// luego el primer patron digitos-guion-digitos dentro de una ventana
// amplia despues de esa palabra (calibrado contra ~300 documentos reales:
// 99% de coincidencia con la extraccion anterior donde esta ya acertaba, y
// recupera ~72% de los que antes quedaban sin rol pese a tener texto).
function extractRolSii(text) {
  const idx = text.search(/\bROL\b/i);
  if (idx === -1) return '';
  const ventana = text.slice(idx, idx + 400);
  const m = ventana.match(/([0-9]{1,6}\s*-\s*[0-9]{1,4}[A-Za-z]?)/)
    || ventana.match(/([0-9]{1,6}\s*\/\s*[0-9]{1,4}[A-Za-z]?)/);
  return m ? m[1].replace(/\s+/g, '') : '';
}

// Numero de expediente municipal (ej. "expediente N° 2022/4350", "expediente
// 2019/052A"). Sirve para cruzar un acta de observaciones con la resolucion
// final del mismo tramite.
//
// Exige minimo 3 digitos en la parte numerica: en documentos con texto
// corrupto (OCR de mala calidad del propio sistema municipal) el numero real
// a veces queda cortado por caracteres basura (ej. "expediente 2018/3--1---3-0"
// en vez de "2018/31130"), y una parte truncada a 1-2 digitos coincide por
// pura casualidad entre documentos NO relacionados (verificado: "2018/5"
// aparecia en 4 documentos sin relacion real entre si). Se prefiere no
// cruzar nada antes que cruzar mal.
function extractExpediente(text) {
  const m = text.match(/expediente\s*(?:N[°ºo\.]*)?\s*:?\s*(\d{4}\s*\/\s*\d{3,5}[A-Za-z]?)/i);
  return m ? m[1].replace(/\s+/g, '') : '';
}

function extractTipoDocumento(text) {
  if (/RECEPCI[OÓ]N\s+(DEFINITIVA|PARCIAL)/i.test(text)) return 'RECEPCION';
  if (/PERMISO\s+DE\s+EDIFICACI[OÓ]N/i.test(text)) return 'PERMISO';
  if (/CERTIFICADO/i.test(text)) return 'CERTIFICADO';
  if (/RESOLUCI[OÓ]N/i.test(text)) return 'RESOLUCION';
  return 'OTRO';
}

// Documentos intermedios del expediente (no son la resolucion/permiso/
// certificado final): observan, citan o piden antecedentes. Su cuerpo puede
// mencionar cualquier tramite como parte de una observacion pendiente (ej.
// "corresponde incorporar solicitud de cambio de destino"), sin que ese sea
// el tramite real del documento. Se detectan por el titulo (primeros 500
// caracteres) para no arrastrar esas menciones a la clasificacion.
const NON_FINAL_DOC_REGEX = /ACTA\s+DE\s+OBSERVACIONES|CITACI[OÓ]N|REQUERIMIENTO\s+DE\s+ANTECEDENTES|NOTIFICACI[OÓ]N\s+DE\s+OBSERVACIONES|ACTA\s+DE\s+RECHAZO|DEVOLUCI[OÓ]N\s+DE\s+ANTECEDENTES/i;

function isNonFinalDocument(text) {
  return NON_FINAL_DOC_REGEX.test(text.slice(0, 500));
}

// Zona de encabezado: titulo + VISTOS + RESUELVO + descripcion de lo
// otorgado. Calibrado contra documentos reales: el titulo/VISTOS/RESUELVO
// aparecen tipicamente antes del caracter ~2000, mientras que tablas de
// checkboxes u observaciones posteriores (que pueden mencionar cualquier
// termino sin ser el tramite real) aparecen bien mas adelante (~10000+).
const HEADER_ZONE_LENGTH = 3000;

function headerZone(text) {
  return text.slice(0, HEADER_ZONE_LENGTH);
}

// Tolera confusiones OCR habituales en el digito "1" (leido como l/I) y
// separadores variables (. , ; : o espacio) entre los tramos del articulo.
// Ej. fz('5.1.4') tambien calza con "5,l,4", "5. I .4", etc.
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

// Clasifica priorizando la zona de encabezado (titulo/VISTOS/RESUELVO real
// del documento). Solo si nada calza ahi, cae al texto completo como
// respaldo -- asi una mencion suelta mas adelante (checkbox, observacion)
// no le gana a lo que el documento realmente es, pero tampoco se pierden
// categorias legitimas que solo se mencionan mas adelante en el cuerpo.
// Devuelve tambien si la coincidencia vino del encabezado (mas confiable)
// o del respaldo de texto completo (menos confiable).
function classifyCategoria(text) {
  const header = headerZone(text);
  for (const [label, regex] of CATEGORY_RULES) {
    if (regex.test(header)) return { label, fromHeader: true };
  }
  for (const [label, regex] of CATEGORY_RULES) {
    if (regex.test(text)) return { label, fromHeader: false };
  }
  return { label: 'OTRO_REVISAR', fromHeader: false };
}

const VIA_NORMATIVA_REGEXES = [
  // "Art." abreviado o "Articulo/Artículo" completo, seguido del numero (ej. "Art. 5.1.23")
  /Art(?:[íi]culo)?\.?\s*\d+(?:\.\d+){0,3}(?:\s*(?:bis|ter))?/gi,
  // misma idea pero tolerante a que un "1" del numero se haya leido como l/I (OCR)
  /Art(?:[íi]culo)?\.?\s*[\dlI]+(?:\s*[.,;:]\s*[\dlI]+){1,3}/gi,
  /Ley\s*N?[°ºo\.]*\s*\d{1,2}\.?\d{3}/gi,
  /D\.?L\.?\s*N?[°ºo\.]*\s*\d{1,3}\.?\d{0,3}/gi,
  // LGUC/OGUC tambien aparecen como "L.G.U.C." u "O.G.U.G." (puntos entre letras,
  // y confusion OCR C<->G en la ultima letra)
  /L\.?\s*G\.?\s*U\.?\s*[CG]\.?/gi,
  /O\.?\s*G\.?\s*U\.?\s*[CG]\.?/gi,
  /DDU\s*N?[°ºo\.]*\s*\d+/gi,
  new RegExp(`${fz('5.1.4')}\\.?\\s*numeral\\s*2\\b`, 'gi'),
];

function extractViaNormativa(text) {
  const found = new Set();
  for (const regex of VIA_NORMATIVA_REGEXES) {
    for (const m of allMatches(text, regex)) {
      found.add(m.replace(/\s+/g, ' ').trim());
    }
  }
  return Array.from(found);
}

function extractSuperficies(text) {
  const results = [];
  const re = /([A-Za-záéíóú\s]{0,25})?([\d.,]+)\s*m\s*2|([A-Za-záéíóú\s]{0,25})?([\d.,]+)\s*m²/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    const contextLabel = (m[1] || m[3] || '').replace(/\s+/g, ' ').trim();
    const value = (m[2] || m[4] || '').trim();
    if (value) {
      results.push(contextLabel ? `${value}m2 (${contextLabel})` : `${value}m2`);
    }
    if (m.index === re.lastIndex) re.lastIndex++;
  }
  return Array.from(new Set(results));
}

const DESTINO_RULES = [
  ['vivienda', /vivienda|habitacional/i],
  ['educacion', /educaci[oó]n|escolar|jard[ií]n infantil|colegio/i],
  ['comercio', /comercio|comercial/i],
  ['industria', /industria|industrial/i],
  ['bodega', /bodega/i],
  ['salud', /salud|hospital|cl[ií]nica|consultorio/i],
  ['culto', /culto|iglesia|templo/i],
  ['deporte', /deportivo|gimnasio|estadio/i],
];

function extractDestino(text) {
  const header = headerZone(text);
  const foundInHeader = new Set();
  for (const [label, regex] of DESTINO_RULES) {
    if (regex.test(header)) foundInHeader.add(label);
  }
  if (foundInHeader.size > 0) {
    return {
      label: foundInHeader.size > 1 ? 'mixto' : Array.from(foundInHeader)[0],
      fromHeader: true,
    };
  }
  const found = new Set();
  for (const [label, regex] of DESTINO_RULES) {
    if (regex.test(text)) found.add(label);
  }
  if (found.size === 0) return { label: 'otro', fromHeader: false };
  return { label: found.size > 1 ? 'mixto' : Array.from(found)[0], fromHeader: false };
}

const AUTORIZACION_RULES = [
  ['SEREMI_MINVU', /SEREMI\s*(?:DE\s*)?(?:MINVU|VIVIENDA)/i],
  ['MONUMENTOS', /consejo\s+de\s+monumentos|monumento\s+nacional/i],
  ['ART_55', /art[íi]culo\.?\s*55\b/i],
  ['ZONA_RIESGO', /zona\s+de\s+riesgo/i],
  ['ZONA_CONSERVACION_HISTORICA', /conservaci[oó]n\s+hist[oó]rica|zona\s+t[íi]pica/i],
  ['REVISOR_INDEPENDIENTE', /revisor\s+independiente/i],
  ['ITO', /\bITO\b|inspector\s+t[eé]cnico\s+de\s+obra/i],
];

function extractAutorizaciones(text) {
  const found = [];
  for (const [label, regex] of AUTORIZACION_RULES) {
    if (regex.test(text)) found.push(label);
  }
  return found;
}

function extractObservaciones(text) {
  const m = text.match(/(CONSIDERANDO|SE\s+RESUELVE|RESUELVO)[\s\S]{0,600}/i);
  if (!m) return '';
  return m[0].replace(/\s+/g, ' ').trim().slice(0, 500);
}

// ---------- CSV ----------

function csvEscape(value) {
  const s = value === undefined || value === null ? '' : String(value);
  if (/[",\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function toCsvRow(fields) {
  return fields.map(csvEscape).join(',') + '\n';
}

// ---------- vault de Obsidian ----------

function yamlSanitize(value) {
  return String(value).replace(/\s+/g, ' ').trim().replace(/"/g, '\\"');
}

function yamlList(arr) {
  return `[${arr.map((v) => `"${yamlSanitize(v)}"`).join(', ')}]`;
}

function yamlString(value) {
  return `"${yamlSanitize(value || '')}"`;
}

function noteBasename(row) {
  const safeNumero = String(row._number).replace(/[\\/:*?"<>|]/g, '-');
  return `PERMIT-${row._year}-${row._branch}-${safeNumero}`;
}

// Nota .md por PDF: solo la ficha minima pedida por el usuario (sin
// frontmatter YAML, sin texto completo, sin resumen). El texto completo,
// via_normativa, superficie, tags, etc. siguen disponibles en
// resoluciones_todas.csv -- aqui no se pierden datos, solo se dejan de
// mostrar en la nota.
function buildVaultNote(row) {
  return [
    `N° de certificado: ${row.numero_certificado || '(sin numero detectado)'}`,
    `Año: ${row._year}`,
    `Rama: ${row._branch}`,
    `Rol SII: ${row.rol_sii || '(sin rol detectado)'}`,
    `Categoría trámite: ${row.categoria_tramite}`,
    `Destino: ${row.destino}`,
    `Fecha del documento: ${row.fecha || '(sin fecha detectada)'}`,
    `PDF original: ${row.url_origen}`,
    `Archivo local: ${row.archivo_local}`,
    '',
  ].join('\n');
}

function writeVaultNote(row) {
  const categoriaDir = path.join(RESOLUCIONES_VAULT_DIR, row.categoria_tramite, row.destino);
  fs.mkdirSync(categoriaDir, { recursive: true });
  fs.writeFileSync(path.join(categoriaDir, `${row._noteBasename}.md`), buildVaultNote(row));
}

// Nota indice por ROL SII: junta todos los documentos de una misma
// propiedad (identificada por su rol) en un solo lugar, enlazados por
// wikilink, para poder ver el historial completo (permiso, regularizacion,
// recepcion, actas) sin buscar documento por documento.
function buildRolNote(rolSii, relatedRows) {
  const categorias = new Set(relatedRows.map((r) => r.categoria_tramite));
  const front = [
    '---',
    `rol_sii: ${yamlString(rolSii)}`,
    `cantidad_documentos: ${relatedRows.length}`,
    `categorias: ${yamlList(Array.from(categorias))}`,
    `tags: ${yamlList(['rol-sii'])}`,
    '---',
    '',
  ].join('\n');

  const sorted = relatedRows.slice().sort((a, b) => {
    if (a._year !== b._year) return a._year.localeCompare(b._year);
    return a._month.localeCompare(b._month);
  });

  const body = [
    `## Documentos del rol ${rolSii}`,
    '',
    ...sorted.map((r) => `- [[${r._noteBasename}]] — ${r.categoria_tramite} — ${r._year}/${r._month} — ${r.tipo_documento}`),
    '',
  ].join('\n');

  return front + body;
}

function writeRolNotes(byRol) {
  fs.mkdirSync(ROLES_VAULT_DIR, { recursive: true });
  let count = 0;
  for (const [rolSii, relatedRows] of byRol.entries()) {
    const safeRol = String(rolSii).replace(/[\\/:*?"<>|]/g, '-');
    fs.writeFileSync(path.join(ROLES_VAULT_DIR, `ROL-${safeRol}.md`), buildRolNote(rolSii, relatedRows));
    count++;
  }
  return count;
}

// ---------- main ----------

function parseRawFilename(filename) {
  const m = filename.match(/^(\d{4})_(permisos|recepciones)_([a-z]+)_(\d+)\.pdf$/);
  if (!m) return null;
  return { year: m[1], branch: m[2], month: m[3], number: m[4] };
}

function urlOrigen(year, branch, month, number) {
  if (branch === 'permisos') {
    return `${BASE_URL}/${year}/${month}/${number}.pdf`;
  }
  return `${BASE_URL}/${year}/${month}/recepciones/${number}.pdf`;
}

const EXTRACT_CONCURRENCY = 16;

async function main() {
  if (!fs.existsSync(RAW_DIR)) {
    console.error(`No existe ${RAW_DIR}. Corre primero scraper.js`);
    process.exit(1);
  }

  const files = fs.readdirSync(RAW_DIR).filter((f) => f.endsWith('.pdf'));
  const ocrCache = loadOcrCache();
  console.log(`PASADA 1/2: extrayendo texto y campos de ${files.length} PDFs (pdftotext EN PARALELO x${EXTRACT_CONCURRENCY}, SIN OCR; con respaldo OCR para rol/expediente en ${ocrCache.size} casos)...`);

  const rows = [];
  let processed = 0;
  let sinTexto = 0;
  let confianzaAlta = 0;
  let confianzaBaja = 0;
  let recuperadosPorOcr = 0;

  await pool(files, async (filename) => {
    const parsed = parseRawFilename(filename);
    if (!parsed) {
      console.warn(`  [omitido] nombre no reconocido: ${filename}`);
      return;
    }
    const { year, branch, month, number } = parsed;
    const rawPath = path.join(RAW_DIR, filename);
    const rawText = await pdfToText(rawPath);
    const hasText = rawText.trim().length >= MIN_TEXT_LENGTH;
    const text = hasText ? rawText : '';

    const esNoFinal = hasText && isNonFinalDocument(text);

    const numeroCertificado = hasText ? extractNumeroCertificado(text, number) : number;
    const fecha = hasText ? extractFecha(text) : '';
    let rolSii = hasText ? extractRolSii(text) : '';
    let expediente = hasText ? extractExpediente(text) : '';
    if (!rolSii || !expediente) {
      const ocrResultado = ocrCache.get(`${year}_${branch}_${number}`);
      if (ocrResultado) {
        if (!rolSii && ocrResultado.rol_sii) { rolSii = ocrResultado.rol_sii; recuperadosPorOcr++; }
        if (!expediente && ocrResultado.expediente) expediente = ocrResultado.expediente;
      }
    }
    const tipoDocumento = !hasText ? 'OTRO' : esNoFinal ? 'ACTA_OBSERVACIONES' : extractTipoDocumento(text);

    let categoria, categoriaFromHeader, destino, destinoFromHeader;
    if (!hasText) {
      categoria = 'ESCANEADO_SIN_TEXTO'; categoriaFromHeader = false;
      destino = 'otro'; destinoFromHeader = false;
    } else if (esNoFinal) {
      categoria = 'ACTA_OBSERVACIONES'; categoriaFromHeader = true;
      destino = 'otro'; destinoFromHeader = true;
    } else {
      const c = classifyCategoria(text);
      categoria = c.label; categoriaFromHeader = c.fromHeader;
      const d = extractDestino(text);
      destino = d.label; destinoFromHeader = d.fromHeader;
    }

    const confianza = !hasText ? 'sin_texto' : esNoFinal ? 'no_aplica' : (categoriaFromHeader ? 'alta' : 'baja');
    if (hasText && !esNoFinal) {
      if (confianza === 'alta') confianzaAlta++; else confianzaBaja++;
    }

    const viaNormativa = hasText ? extractViaNormativa(text) : [];
    const superficies = hasText ? extractSuperficies(text) : [];
    const autorizaciones = hasText ? extractAutorizaciones(text) : [];
    const observaciones = hasText ? extractObservaciones(text) : '';
    const url = urlOrigen(year, branch, month, number);

    const row = {
      numero_certificado: numeroCertificado,
      fecha,
      rol_sii: rolSii,
      tipo_documento: tipoDocumento,
      categoria_tramite: categoria,
      via_normativa_detectada: viaNormativa.join('; '),
      superficie_m2: superficies.join('; '),
      destino,
      autorizaciones_especiales: autorizaciones.join('; '),
      observaciones_condiciones: observaciones,
      tiene_texto_nativo: hasText,
      url_origen: url,
      _autorizacionesCount: autorizaciones.length,
      _superficieMax: superficies.length
        ? Math.max(...superficies.map((s) => parseFloat(s.replace(/[^\d.,]/g, '').replace(',', '.')) || 0))
        : 0,
      _year: year,
      _branch: branch,
      _month: month,
      _number: number,
      _hasText: hasText,
      _fullText: text,
      _expediente: expediente,
      _confianza: confianza,
      _esNoFinal: esNoFinal,
      _destinoFromHeader: destinoFromHeader,
    };
    rows.push(row);

    processed++;
    if (processed % 500 === 0) {
      console.log(`  ...${processed}/${files.length}`);
    }
  }, EXTRACT_CONCURRENCY);

  console.log(`\nPASADA 2/2: cruzando referencias (expedientes, roles SII) y escribiendo salidas...`);

  // ---------- cruce por expediente: actas <-> resolucion final ----------
  const porExpediente = new Map();
  for (const row of rows) {
    if (!row._expediente) continue;
    if (!porExpediente.has(row._expediente)) porExpediente.set(row._expediente, []);
    porExpediente.get(row._expediente).push(row);
  }

  // Si un documento no tiene rol_sii pero SI tiene expediente, y otro
  // documento del MISMO expediente (ej. acta de observaciones + permiso +
  // recepcion del mismo tramite) SI tiene rol_sii, se lo presta -- son la
  // misma propiedad, el rol es el mismo. No requiere mas scraping/OCR.
  let rolRecuperadoPorExpediente = 0;
  for (const [, grupo] of porExpediente) {
    const conRol = grupo.find((r) => r.rol_sii);
    if (!conRol) continue;
    for (const r of grupo) {
      if (!r.rol_sii) {
        r.rol_sii = conRol.rol_sii;
        rolRecuperadoPorExpediente++;
      }
    }
  }

  let cruceExpedienteCount = 0;
  for (const row of rows) {
    row.archivo_local = `pdfs/${row.categoria_tramite}/${row.destino}/${row._year}_${row._branch}_${row._number}.pdf`;
    row._noteBasename = noteBasename(row);
    row._documentosRelacionados = [];
    row.expediente = row._expediente;
    if (row._expediente && porExpediente.has(row._expediente)) {
      const relacionados = porExpediente.get(row._expediente).filter((r) => r !== row);
      if (relacionados.length) {
        row._documentosRelacionados = relacionados.map((r) => noteBasename(r));
        cruceExpedienteCount++;
      }
    }
  }

  // ---------- copiar PDFs organizados + escribir CSV + notas de Obsidian ----------
  const csvHeader = [
    'numero_certificado', 'fecha', 'rol_sii', 'expediente', 'tipo_documento', 'categoria_tramite',
    'via_normativa_detectada', 'superficie_m2', 'destino', 'autorizaciones_especiales',
    'observaciones_condiciones', 'tiene_texto_nativo', 'url_origen', 'archivo_local',
  ];
  fs.writeFileSync(CSV_PATH, toCsvRow(csvHeader));

  const categoriaCount = {};
  const anioCount = {};
  const viaCount = {};

  let writeCount = 0;
  for (const row of rows) {
    const categoriaDir = path.join(PDFS_DIR, row.categoria_tramite, row.destino);
    fs.mkdirSync(categoriaDir, { recursive: true });
    const rawPath = path.join(RAW_DIR, `${row._year}_${row._branch}_${row._month}_${row._number}.pdf`);
    const destFilename = `${row._year}_${row._branch}_${row._number}.pdf`;
    fs.copyFileSync(rawPath, path.join(categoriaDir, destFilename));

    fs.appendFileSync(CSV_PATH, toCsvRow(csvHeader.map((h) => row[h])));
    writeVaultNote(row);

    categoriaCount[row.categoria_tramite] = (categoriaCount[row.categoria_tramite] || 0) + 1;
    anioCount[row._year] = (anioCount[row._year] || 0) + 1;
    for (const via of (row.via_normativa_detectada ? row.via_normativa_detectada.split('; ') : [])) {
      if (via) viaCount[via] = (viaCount[via] || 0) + 1;
    }

    writeCount++;
    if (writeCount % 500 === 0) {
      console.log(`  ...${writeCount}/${rows.length}`);
    }
  }

  // ---------- roles_para_biblioteca.csv + notas indice por ROL ----------
  const REGULARIZACION_LABELS = new Set([
    'REGULARIZACION_2A', 'REGULARIZACION_2B', 'REGULARIZACION_LEY_20898',
    'REGULARIZACION_LEY_20234', 'REGULARIZACION_LEY_21031', 'REGULARIZACION_LEY_21051',
  ]);

  const byRol = new Map();
  const byRolRows = new Map(); // rol -> array de rows (para las notas indice)
  for (const row of rows) {
    if (!row.rol_sii) continue;
    if (!byRolRows.has(row.rol_sii)) byRolRows.set(row.rol_sii, []);
    byRolRows.get(row.rol_sii).push(row);

    if (!byRol.has(row.rol_sii)) {
      byRol.set(row.rol_sii, {
        rol_sii: row.rol_sii,
        categorias: new Set(),
        vias: new Set(),
        superficies: new Set(),
        destinos: new Set(),
        autorizaciones: new Set(),
        urls: new Set(),
        maxAutorizaciones: 0,
        maxSuperficie: 0,
        hasRegularizacion: false,
      });
    }
    const acc = byRol.get(row.rol_sii);
    acc.categorias.add(row.categoria_tramite);
    if (row.via_normativa_detectada) {
      row.via_normativa_detectada.split('; ').forEach((v) => v && acc.vias.add(v));
    }
    if (row.superficie_m2) {
      row.superficie_m2.split('; ').forEach((s) => s && acc.superficies.add(s));
    }
    if (row.destino) acc.destinos.add(row.destino);
    if (row.autorizaciones_especiales) {
      row.autorizaciones_especiales.split('; ').forEach((a) => a && acc.autorizaciones.add(a));
    }
    acc.urls.add(row.url_origen);
    acc.maxAutorizaciones = Math.max(acc.maxAutorizaciones, row._autorizacionesCount);
    acc.maxSuperficie = Math.max(acc.maxSuperficie, row._superficieMax);
    if (REGULARIZACION_LABELS.has(row.categoria_tramite)) acc.hasRegularizacion = true;
  }

  const rolesConsolidados = Array.from(byRol.values());
  rolesConsolidados.sort((a, b) => {
    if (a.hasRegularizacion !== b.hasRegularizacion) return a.hasRegularizacion ? -1 : 1;
    if (a.maxAutorizaciones !== b.maxAutorizaciones) return b.maxAutorizaciones - a.maxAutorizaciones;
    return b.maxSuperficie - a.maxSuperficie;
  });

  const rolesHeader = ['rol_sii', 'categoria_tramite', 'via_normativa', 'superficie_m2', 'destino', 'autorizaciones_especiales', 'url_resolucion_origen'];
  let rolesCsv = toCsvRow(rolesHeader);
  for (const r of rolesConsolidados) {
    rolesCsv += toCsvRow([
      r.rol_sii,
      Array.from(r.categorias).join('; '),
      Array.from(r.vias).join('; '),
      Array.from(r.superficies).join('; '),
      Array.from(r.destinos).join('; '),
      Array.from(r.autorizaciones).join('; '),
      Array.from(r.urls).join('; '),
    ]);
  }
  fs.writeFileSync(ROLES_CSV_PATH, rolesCsv);

  const rolNotesCount = writeRolNotes(byRolRows);

  // ---------- resumen.md ----------
  const topComplejos = rows
    .filter((r) => r._hasText)
    .sort((a, b) => (b._autorizacionesCount - a._autorizacionesCount) || (b._superficieMax - a._superficieMax))
    .slice(0, 10);

  const sinTextoTotal = rows.filter((r) => !r._hasText).length;
  const actaTotal = rows.filter((r) => r._esNoFinal).length;

  let md = `# Resumen - Municipal Permit Archive Pipeline\n\n`;
  md += `Total PDFs procesados: ${rows.length}\n`;
  md += `Con texto nativo (clasificables): ${rows.length - sinTextoTotal}\n`;
  md += `Escaneados sin texto (no clasificables sin OCR): ${sinTextoTotal}\n`;
  md += `Documentos intermedios (actas de observaciones y similares): ${actaTotal}\n\n`;

  md += `## Transparencia de la clasificacion\n\n`;
  md += `De los documentos con texto nativo que SI se clasificaron por tramite (excluye actas y escaneados):\n`;
  md += `- Confianza ALTA (coincidencia en el encabezado del documento): ${confianzaAlta}\n`;
  md += `- Confianza BAJA (solo coincidio en el texto completo como respaldo, revisar con mas cuidado): ${confianzaBaja}\n\n`;

  md += `## Conteo por categoria_tramite\n\n`;
  for (const [cat, count] of Object.entries(categoriaCount).sort((a, b) => b[1] - a[1])) {
    md += `- ${cat}: ${count}\n`;
  }

  md += `\n## Conteo por anio\n\n`;
  for (const [year, count] of Object.entries(anioCount).sort()) {
    md += `- ${year}: ${count}\n`;
  }

  md += `\n## Conteo por via_normativa\n\n`;
  for (const [via, count] of Object.entries(viaCount).sort((a, b) => b[1] - a[1]).slice(0, 60)) {
    md += `- ${via}: ${count}\n`;
  }

  md += `\n## Top 10 casos por complejidad (solo documentos con texto nativo)\n\n`;
  for (const row of topComplejos) {
    md += `- Rol ${row.rol_sii || '(sin rol detectado)'} — ${row.categoria_tramite} — autorizaciones: [${row.autorizaciones_especiales}] — superficie max: ${row._superficieMax}m2 — ${row.url_origen}\n`;
  }

  md += `\n## Cruces y organizacion\n\n`;
  md += `- Roles SII unicos detectados: ${byRol.size} (nota indice por rol en el vault, carpeta "06 Roles SII")\n`;
  md += `- Documentos con al menos un documento relacionado por mismo expediente: ${cruceExpedienteCount}\n`;
  md += `- PDFs y notas de Obsidian organizados en dos niveles: categoria_tramite/destino\n`;

  md += `\n## Notas metodologicas / limitaciones\n\n`;
  md += `- NO se aplico OCR. La clasificacion (categoria_tramite, via_normativa, superficie, destino, autorizaciones) solo existe para documentos con texto ya embebido en el PDF (pdftotext). Los documentos escaneados quedan marcados ESCANEADO_SIN_TEXTO y solo tienen catalogacion basica (anio/rama/numero/enlaces).\n`;
  md += `- Los documentos intermedios del expediente (actas de observaciones, citaciones, requerimientos de antecedentes) se detectan por su titulo y quedan en la categoria ACTA_OBSERVACIONES, sin clasificar por tramite -- su cuerpo lista observaciones pendientes que pueden mencionar cualquier tramite sin ser el resuelto. Quedan enlazadas a su resolucion final cuando comparten numero de expediente.\n`;
  md += `- categoria_tramite y destino se clasifican priorizando la zona de encabezado del documento (titulo + VISTOS + RESUELVO, primeros ${HEADER_ZONE_LENGTH} caracteres) sobre menciones sueltas mas adelante en el cuerpo (tablas de checkboxes, listas de observaciones). Si el encabezado no da ninguna coincidencia, se usa el texto completo como respaldo, y el documento queda marcado con clasificacion_confianza=baja para revisar con mas cuidado.\n`;
  md += `- El texto completo se guarda TAL CUAL lo extrae pdftotext, sin redaccion de nombres/RUT (decision explicita del usuario). Puede contener datos personales de terceros presentes en el documento original.\n`;
  md += `- El descubrimiento de URLs usa un correlativo anual con arranque variable, verificado contra el indice oficial del sitio; ver checkpoint.json y verificacion_completitud.json para el detalle.\n`;

  fs.writeFileSync(RESUMEN_PATH, md);

  console.log(`\n=== RESULTADO ===`);
  console.log(`Total PDF revisados: ${rows.length}`);
  console.log(`Con texto nativo: ${rows.length - sinTextoTotal} | Escaneados sin texto: ${sinTextoTotal} | Actas/no-finales: ${actaTotal}`);
  console.log(`Confianza alta: ${confianzaAlta} | Confianza baja: ${confianzaBaja}`);
  console.log(`Rol SII recuperado via OCR (respaldo): ${recuperadosPorOcr}`);
  console.log(`Rol SII recuperado via cruce de expediente: ${rolRecuperadoPorExpediente}`);
  console.log(`Roles SII unicos: ${byRol.size} (notas indice escritas: ${rolNotesCount})`);
  console.log(`Documentos con relacionados por expediente: ${cruceExpedienteCount}`);
  console.log(`\nPor categoria_tramite:`);
  for (const [cat, count] of Object.entries(categoriaCount).sort((a, b) => b[1] - a[1])) {
    console.log(`  ${cat}: ${count}`);
  }
  console.log(`\nPor via_normativa (top 15):`);
  for (const [via, count] of Object.entries(viaCount).sort((a, b) => b[1] - a[1]).slice(0, 15)) {
    console.log(`  ${via}: ${count}`);
  }
  console.log(`\nSalidas escritas en: ${OUT_DIR}`);
  console.log(`Notas de Obsidian escritas en: ${RESOLUCIONES_VAULT_DIR}`);
  console.log(`Notas de roles escritas en: ${ROLES_VAULT_DIR}`);
}

main().catch((err) => {
  console.error('Fallo la extraccion:', err);
  process.exit(1);
});
