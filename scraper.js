// Fase 1: descubrimiento + descarga de PDFs desde el portal A (transparencia activa municipal)
// Solo lectura, respeta rate limits, checkpoint resumable.
//
// Esquema de numeracion descubierto empiricamente (con pruebas manuales antes
// de programar el barrido completo):
// - El numero NO reinicia cada mes: es un correlativo que avanza dentro del
//   ANIO (reinicia cada 1 de enero), tanto para "permisos" como "recepciones".
// - Algunos anios/ramas NO arrancan en numero=1 (ej. 2023/recepciones arranca
//   en ~13, no hay nada antes en ningun mes).
// - CRITICO: numeros consecutivos pueden caer en meses NO adyacentes o incluso
//   "hacia atras" (ej. 2023 recepciones: num 16->septiembre, 17->octubre,
//   18->noviembre, 19,20,21->diciembre). Un modelo de "puntero de mes con
//   lookahead corto" pierde documentos reales. Por eso cada numero se
//   verifica contra los 12 meses (probando primero el ultimo mes exitoso,
//   que suele repetirse, y solo si falla se consultan los 11 restantes en
//   lotes concurrentes).
// - Existen documentos sueltos con numero bajo insertados en meses
//   posteriores (ej. 2026/mayo/1.pdf sin continuidad). Se verifican aparte
//   por si caen fuera del rango del barrido principal.

const fs = require('fs');
const path = require('path');

const { PORTAL_A_BASE_URL: BASE } = require('./config');
const OUT_DIR = path.join(__dirname, 'salida');
const RAW_DIR = path.join(OUT_DIR, 'raw');
const CHECKPOINT_PATH = path.join(OUT_DIR, 'checkpoint.json');

const YEARS = [2009, 2010, 2011, 2012, 2013, 2014, 2015, 2016, 2017, 2018, 2019, 2020, 2021, 2022, 2023, 2024, 2025, 2026];
const MONTHS = ['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'];
const BRANCHES = ['permisos', 'recepciones'];

const MISS_STREAK_LIMIT = 150;    // fin de anio/rama tras N numeros consecutivos sin hit en NINGUN mes
const STRAY_CHECK_NUMBERS = [1, 2, 3]; // chequeo barato de sueltos por mes
const CONCURRENCY = 9;
const NUMBER_PAUSE_MS = 200;      // pausa tras resolver cada numero
const GALLOP_PAUSE_MS = 125;
const USER_AGENT = 'municipal-permit-archive-research/1.0 (contacto: uso academico/transparencia)';
const MAX_NUMBER_SAFETY = 5000;

let THROTTLED_MODE = false;

fs.mkdirSync(RAW_DIR, { recursive: true });

function loadCheckpoint() {
  if (fs.existsSync(CHECKPOINT_PATH)) {
    return JSON.parse(fs.readFileSync(CHECKPOINT_PATH, 'utf8'));
  }
  return {};
}

function saveCheckpoint(cp) {
  fs.writeFileSync(CHECKPOINT_PATH, JSON.stringify(cp, null, 2));
}

function urlFor(year, month, branch, number) {
  if (branch === 'permisos') {
    return `${BASE}/${year}/${month}/${number}.pdf`;
  }
  return `${BASE}/${year}/${month}/recepciones/${number}.pdf`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchOne(url) {
  try {
    const resp = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
    if (resp.status === 429 || resp.status === 503) {
      return { status: resp.status, throttled: true };
    }
    if (resp.status !== 200) {
      return { status: resp.status };
    }
    const contentType = resp.headers.get('content-type') || '';
    if (!contentType.includes('pdf')) {
      return { status: resp.status, notPdf: true };
    }
    const buf = Buffer.from(await resp.arrayBuffer());
    return { status: 200, buffer: buf };
  } catch (err) {
    return { status: 0, error: String(err) };
  }
}

async function fetchWithRetry(url) {
  for (;;) {
    const r = await fetchOne(url);
    if (r.throttled) {
      console.log(`[429/503] pausa 30s -> ${url}`);
      THROTTLED_MODE = true;
      await sleep(30000);
      continue;
    }
    return r;
  }
}

function saveHit(year, branch, month, number, buffer) {
  const rawPath = path.join(RAW_DIR, `${year}_${branch}_${month}_${number}.pdf`);
  fs.writeFileSync(rawPath, buffer);
}

function pause() {
  return sleep(THROTTLED_MODE ? NUMBER_PAUSE_MS * 3 : NUMBER_PAUSE_MS);
}

// Verifica un numero contra los 12 meses. Prueba primero preferredMonthIdx
// (suele repetirse entre documentos consecutivos), y si falla, el resto en
// lotes concurrentes de tamano CONCURRENCY.
async function checkNumberAllMonths(year, branch, number, preferredMonthIdx) {
  if (preferredMonthIdx !== null && preferredMonthIdx !== undefined) {
    const r = await fetchWithRetry(urlFor(year, MONTHS[preferredMonthIdx], branch, number));
    if (r.status === 200 && r.buffer) {
      return { monthIdx: preferredMonthIdx, buffer: r.buffer };
    }
  }

  const remaining = [];
  for (let mi = 0; mi < 12; mi++) {
    if (mi !== preferredMonthIdx) remaining.push(mi);
  }

  for (let i = 0; i < remaining.length; i += CONCURRENCY) {
    const batch = remaining.slice(i, i + CONCURRENCY);
    const results = await Promise.all(
      batch.map((mi) => fetchWithRetry(urlFor(year, MONTHS[mi], branch, number)))
    );
    for (let j = 0; j < batch.length; j++) {
      if (results[j].status === 200 && results[j].buffer) {
        return { monthIdx: batch[j], buffer: results[j].buffer };
      }
    }
  }

  return null;
}

const GALLOP_NUMBERS = [1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1024, 2048, 4096];

// Localiza el primer documento real de un anio/rama probando pasos
// exponenciales contra los 12 meses, y afina el resultado con busqueda
// binaria (misma logica de "12 meses por numero") dentro del rango hallado.
async function bootstrapFind(year, branch) {
  let prevNumber = 0;

  for (const n of GALLOP_NUMBERS) {
    const results = await Promise.all(
      MONTHS.map((month) => fetchWithRetry(urlFor(year, month, branch, n)))
    );
    await sleep(GALLOP_PAUSE_MS);

    const hitMonthIdx = results.findIndex((r) => r.status === 200 && r.buffer);

    if (hitMonthIdx !== -1) {
      let lo = prevNumber + 1;
      let hi = n;
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        const found = await checkNumberAllMonths(year, branch, mid, hitMonthIdx);
        if (found) {
          hi = mid;
        } else {
          lo = mid + 1;
        }
        await sleep(GALLOP_PAUSE_MS);
      }
      return { monthIdx: hitMonthIdx, number: lo };
    }

    prevNumber = n;
  }

  return null; // sin datos para este anio/rama dentro del rango explorado
}

async function strayCheck(cp, year, branch) {
  const key = `${year}|${branch}`;
  const state = cp[key];
  for (const month of MONTHS) {
    if (state.strayChecked[month]) continue;
    for (const n of STRAY_CHECK_NUMBERS) {
      const alreadyHit = state.hits.some((h) => h.month === month && h.number === n);
      if (alreadyHit) continue;
      const r = await fetchWithRetry(urlFor(year, month, branch, n));
      if (r.status === 200 && r.buffer) {
        saveHit(year, branch, month, n, r.buffer);
        state.hits.push({ month, number: n, stray: true });
        console.log(`  [suelto] ${year}/${month}/${branch}/${n}.pdf`);
      }
      await pause();
    }
    state.strayChecked[month] = true;
    saveCheckpoint(cp);
  }
}

async function scanYearBranch(cp, year, branch) {
  const key = `${year}|${branch}`;
  if (!cp[key]) {
    cp[key] = {
      lastMonthIdx: null,
      number: 1,
      consecutiveMisses: 0,
      hits: [],
      strayChecked: {},
      bootstrapped: false,
      mainDone: false,
      done: false,
    };
  }
  const state = cp[key];

  if (!state.bootstrapped) {
    const anchor = await bootstrapFind(year, branch);
    if (anchor === null) {
      console.log(`OK  ${key}: sin datos detectados (bootstrap vacio)`);
      state.bootstrapped = true;
      state.mainDone = true;
    } else {
      state.lastMonthIdx = anchor.monthIdx;
      state.number = anchor.number;
      state.bootstrapped = true;
      console.log(`  [bootstrap] ${key}: primer documento en ${MONTHS[anchor.monthIdx]}/${anchor.number}`);
    }
    saveCheckpoint(cp);
  }

  if (!state.mainDone) {
    while (
      state.consecutiveMisses < MISS_STREAK_LIMIT &&
      state.number <= MAX_NUMBER_SAFETY
    ) {
      const result = await checkNumberAllMonths(year, branch, state.number, state.lastMonthIdx);

      if (result) {
        saveHit(year, branch, MONTHS[result.monthIdx], state.number, result.buffer);
        state.hits.push({ month: MONTHS[result.monthIdx], number: state.number });
        state.lastMonthIdx = result.monthIdx;
        state.consecutiveMisses = 0;
      } else {
        state.consecutiveMisses++;
      }
      state.number++;
      saveCheckpoint(cp);
      await pause();

      if (state.consecutiveMisses > 0 && state.consecutiveMisses % 50 === 0 && !result) {
        console.log(`  [avance] ${key}: ${state.consecutiveMisses} misses seguidos, en numero ${state.number}...`);
      }
    }

    state.mainDone = true;
    saveCheckpoint(cp);
    console.log(`OK  ${key}: barrido principal listo, ${state.hits.length} hits, corte en numero ${state.number}`);
  }

  await strayCheck(cp, year, branch);

  state.done = true;
  saveCheckpoint(cp);
  console.log(`FIN ${key}: total ${state.hits.length} documentos`);
}

async function main() {
  const cp = loadCheckpoint();

  for (const year of YEARS) {
    for (const branch of BRANCHES) {
      const key = `${year}|${branch}`;
      if (cp[key] && cp[key].done) {
        console.log(`SKIP ${key} (ya completo)`);
        continue;
      }
      await scanYearBranch(cp, year, branch);
    }
  }

  const totalHits = Object.values(cp).reduce((acc, s) => acc + s.hits.length, 0);
  console.log(`\nDescubrimiento completo. Total PDFs descargados: ${totalHits}`);
  console.log(`Guardados en: ${RAW_DIR}`);
}

main().catch((err) => {
  console.error('Fallo el scraper:', err);
  process.exit(1);
});
