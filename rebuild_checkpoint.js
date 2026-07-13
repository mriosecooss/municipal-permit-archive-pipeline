// Reconstruye checkpoint.json a partir de los PDFs ya presentes en salida/raw,
// tras detectar que dos procesos duplicados se pisaban el checkpoint. Los
// archivos en disco son la fuente de verdad; el checkpoint solo se usa para
// decidir por donde continuar, asi que se reconstruye de forma conservadora
// (mainDone:false para que el barrido re-verifique un poco mas alla, en vez
// de asumir que ya termino).

const fs = require('fs');
const path = require('path');

const OUT_DIR = path.join(__dirname, 'salida');
const RAW_DIR = path.join(OUT_DIR, 'raw');
const CHECKPOINT_PATH = path.join(OUT_DIR, 'checkpoint.json');
const MONTHS = ['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'];

const files = fs.readdirSync(RAW_DIR).filter((f) => f.endsWith('.pdf'));
const groups = {}; // key year|branch -> [{month, number}]

for (const filename of files) {
  const m = filename.match(/^(\d{4})_(permisos|recepciones)_([a-z]+)_(\d+)\.pdf$/);
  if (!m) {
    console.warn('nombre no reconocido, omitido:', filename);
    continue;
  }
  const [, year, branch, month, numberStr] = m;
  const key = `${year}|${branch}`;
  if (!groups[key]) groups[key] = [];
  groups[key].push({ month, number: parseInt(numberStr, 10) });
}

const cp = {};

for (const [key, hits] of Object.entries(groups)) {
  hits.sort((a, b) => a.number - b.number);
  const maxHit = hits[hits.length - 1];
  cp[key] = {
    lastMonthIdx: MONTHS.indexOf(maxHit.month),
    number: maxHit.number + 1,
    consecutiveMisses: 0,
    hits: hits.map((h) => ({ month: h.month, number: h.number })),
    strayChecked: {},
    bootstrapped: true,
    mainDone: false,
    done: false,
  };
  console.log(`${key}: ${hits.length} hits reconstruidos, retomando desde numero ${maxHit.number + 1} (mes preferente: ${maxHit.month})`);
}

// 2018|recepciones se confirmo vacio ANTES de que existiera el proceso
// duplicado (bootstrap vacio, log linea 6-7), es confiable mantenerlo.
cp['2018|recepciones'] = {
  lastMonthIdx: null,
  number: 1,
  consecutiveMisses: 0,
  hits: [],
  strayChecked: {},
  bootstrapped: true,
  mainDone: true,
  done: true,
};

// 2018|permisos coincide exactamente con el conteo de archivos en disco
// (2662) y con el "OK" de barrido principal completo antes de la duplicacion;
// se marca como terminado para no volver a escanear ~3000 numeros de mas.
if (cp['2018|permisos']) {
  cp['2018|permisos'].mainDone = true;
  cp['2018|permisos'].done = true;
}

fs.writeFileSync(CHECKPOINT_PATH, JSON.stringify(cp, null, 2));
console.log('\ncheckpoint.json reconstruido con', Object.keys(cp).length, 'combinaciones.');
console.log('Total hits reconstruidos:', Object.values(cp).reduce((a, s) => a + s.hits.length, 0));
