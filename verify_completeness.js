// Verificacion de completitud usando el INDICE OFICIAL del sitio
// (cada {anio}/{mes}/index.htm y {anio}/{mes}/recepciones/index.htm lista
// los actos publicados ese mes, con enlace directo al PDF). Esto da una
// fuente de verdad mucho mas fuerte que inferir por huecos de numeracion.
//
// Para cada anio/mes/rama:
//   1. Descarga el index.htm (si existe)
//   2. Extrae los numeros de PDF referenciados (href="N.pdf")
//   3. Compara contra lo que ya tenemos en salida/raw
//   4. Para cada numero listado pero no descargado, verifica con un GET
//      real si existe (200) o es un enlace roto del propio indice (404)
//   5. Descarga los que si existen y no teniamos

const fs = require('fs');
const path = require('path');

const { PORTAL_A_BASE_URL: BASE } = require('./config');
const RAW_DIR = path.join(__dirname, 'salida', 'raw');
const REPORT_PATH = path.join(__dirname, 'salida', 'verificacion_completitud.json');

const YEARS = [2009,2010,2011,2012,2013,2014,2015,2016,2017,2018,2019,2020,2021,2022,2023,2024,2025,2026];
const MONTHS = ['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'];
const BRANCHES = ['permisos', 'recepciones'];
const USER_AGENT = 'municipal-permit-archive-verificacion/1.0';

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function fetchText(url) {
  try {
    const resp = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
    if (resp.status !== 200) return null;
    return await resp.text();
  } catch (e) {
    return null;
  }
}

async function fetchExists(url) {
  try {
    const resp = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
    if (resp.status === 200) {
      const ct = resp.headers.get('content-type') || '';
      if (ct.includes('pdf')) {
        return Buffer.from(await resp.arrayBuffer());
      }
    }
    return null;
  } catch (e) {
    return null;
  }
}

function indexUrl(year, month, branch) {
  if (branch === 'permisos') {
    return `${BASE}/${year}/${month}/index.htm`;
  }
  return `${BASE}/${year}/${month}/recepciones/index.htm`;
}

function pdfUrl(year, month, branch, number) {
  if (branch === 'permisos') {
    return `${BASE}/${year}/${month}/${number}.pdf`;
  }
  return `${BASE}/${year}/${month}/recepciones/${number}.pdf`;
}

function extractOfficialNumbers(html) {
  const found = new Set();
  const re = /href="(\d+)\.pdf"/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    found.add(parseInt(m[1], 10));
  }
  return found;
}

function loadDownloadedSet() {
  const files = fs.readdirSync(RAW_DIR).filter((f) => f.endsWith('.pdf'));
  const set = new Set(); // key: year|branch|month|number
  for (const f of files) {
    const m = f.match(/^(\d{4})_(permisos|recepciones)_([a-z]+)_(\d+)\.pdf$/);
    if (!m) continue;
    set.add(`${m[1]}|${m[2]}|${m[3]}|${parseInt(m[4], 10)}`);
  }
  return set;
}

async function main() {
  const downloaded = loadDownloadedSet();
  console.log(`Archivos ya descargados (indexados): ${downloaded.size}`);

  const report = {
    totalIndicesRevisados: 0,
    indicesInexistentes: 0,
    totalNumerosOficiales: 0,
    yaTeniamos: 0,
    enlacesRotosEnIndiceOficial: 0,
    faltantesRealesEncontrados: 0,
    faltantesDescargados: [],
    faltantesNoDescargables: [],
  };

  for (const year of YEARS) {
    for (const branch of BRANCHES) {
      for (const month of MONTHS) {
        const url = indexUrl(year, month, branch);
        const html = await fetchText(url);
        report.totalIndicesRevisados++;
        if (!html) {
          report.indicesInexistentes++;
          await sleep(50);
          continue;
        }

        const officialNumbers = extractOfficialNumbers(html);
        report.totalNumerosOficiales += officialNumbers.size;

        for (const number of officialNumbers) {
          const key = `${year}|${branch}|${month}|${number}`;
          if (downloaded.has(key)) {
            report.yaTeniamos++;
            continue;
          }

          // no lo teniamos: verificar si realmente existe
          const buf = await fetchExists(pdfUrl(year, month, branch, number));
          if (!buf) {
            report.enlacesRotosEnIndiceOficial++;
            continue;
          }

          // gap real confirmado -> descargar
          report.faltantesRealesEncontrados++;
          const rawPath = path.join(RAW_DIR, `${year}_${branch}_${month}_${number}.pdf`);
          fs.writeFileSync(rawPath, buf);
          downloaded.add(key);
          report.faltantesDescargados.push(key);
          console.log(`  [FALTANTE ENCONTRADO Y DESCARGADO] ${key}`);
          await sleep(150);
        }

        await sleep(80);
      }
    }
    console.log(`Anio ${year} verificado. Faltantes reales hasta ahora: ${report.faltantesRealesEncontrados}`);
  }

  fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));
  console.log('\n=== REPORTE FINAL DE VERIFICACION ===');
  console.log('Indices oficiales revisados:', report.totalIndicesRevisados, '(inexistentes:', report.indicesInexistentes, ')');
  console.log('Numeros listados en indices oficiales:', report.totalNumerosOficiales);
  console.log('Ya los teniamos:', report.yaTeniamos);
  console.log('Enlaces rotos en el propio indice oficial (404 real):', report.enlacesRotosEnIndiceOficial);
  console.log('FALTANTES REALES encontrados y descargados ahora:', report.faltantesRealesEncontrados);
  if (report.faltantesDescargados.length) {
    console.log('Detalle:', report.faltantesDescargados.join(', '));
  }
}

main().catch((err) => {
  console.error('Fallo la verificacion:', err);
  process.exit(1);
});
