// Reclasifica archivos dom_OTRO_REVISAR cuya categoria fallo por corrupcion
// de la capa de texto embebida (no OCR de imagen -- confusiones sistematicas
// i/l/t/1/r y o/0 en el texto extraido via pdftotext). Usa distancia de
// edicion ponderada tolerante a esas confusiones, evaluada SOLO en el titulo
// del documento (antes de "VISTOS", cuyo cuerpo legal cita muchos tipos de
// tramite de forma generica y contaminaria el matching).
//
// Solo aplica las 3 categorias validadas manualmente contra muestras:
//   - REGULARIZACION_LEY_20898 (exige ademas reconocer el numero de ley,
//     no solo el boilerplate -- evita confundir con otras leyes de
//     regularizacion: 20234/21031/21051/21052)
//   - ZONA_CATASTROFE (palabra "catastrofe" explicita, o Ley 21.052)
//   - AMPLIACION (titulo explicito, no boilerplate AOPD)
// Deliberadamente NO reclasifica los formularios AOPD (Autorizacion de Obras
// Preliminares y/o Demolicion): se verifico que el titulo del formulario dice
// siempre "...Y/O DEMOLICION" aunque el tramite real sea otra cosa (ej. se
// encontro un caso real de instalacion de grua mal candidato a "DEMOLICION"
// por titulo). Esos requieren leer la clausula resolutiva, no el titulo.

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);

const { ROLES_DIR } = require('./config');
const HEADER_ZONE = 3000;

function cortarAntesDeVistos(raw) {
  const m = raw.match(/V[I1líÍ]ST[O0][sS5]\s*:/i);
  if (m && m.index > 30) return raw.slice(0, m.index);
  return raw.slice(0, 500);
}

const CONFUSABLE_GROUPS = [
  ['I', 'L', 'T', '1', 'R'],
  ['O', '0'],
];
const GROUP_OF = {};
CONFUSABLE_GROUPS.forEach((g, gi) => g.forEach((ch) => { GROUP_OF[ch] = gi; }));

function subCost(a, b) {
  if (a === b) return 0;
  if (GROUP_OF[a] !== undefined && GROUP_OF[a] === GROUP_OF[b]) return 0.3;
  return 1;
}

function weightedLevenshtein(a, b) {
  const m = a.length, n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + subCost(a[i - 1], b[j - 1]));
    }
  }
  return dp[m][n];
}

function normalize(text) {
  return text.toUpperCase()
    .replace(/[ÁÀ]/g, 'A').replace(/[ÉÈ]/g, 'E').replace(/[ÍÌ]/g, 'I')
    .replace(/[ÓÒ]/g, 'O').replace(/[ÚÙ]/g, 'U')
    .replace(/[^A-ZÑ0-9]/g, '');
}

function tokenize(raw) {
  return raw.split(/[^A-Za-zÁÉÍÓÚáéíóúÑñ]+/).filter(Boolean).map(normalize);
}

function fuzzyWord(tokens, word) {
  const wn = normalize(word);
  const maxDist = wn.length <= 6 ? 0 : wn.length <= 9 ? 1 : wn.length <= 13 ? 2 : 3;
  for (let i = 0; i < tokens.length; i++) {
    if (weightedLevenshtein(tokens[i], wn) <= maxDist) return true;
    if (i + 1 < tokens.length) {
      const merged = tokens[i] + tokens[i + 1];
      if (Math.abs(merged.length - wn.length) <= 2 && weightedLevenshtein(merged, wn) <= maxDist) return true;
    }
  }
  return false;
}

function fuzzyLeyNumero(raw, numero) {
  const target = numero.replace(/\D/g, '');
  const re = /LEY[^0-9]{0,15}?(\d[\d.,\s]{2,8}\d|\d)/gi;
  let m;
  while ((m = re.exec(raw)) !== null) {
    const candidato = m[1].replace(/\D/g, '');
    if (candidato.length !== target.length) continue;
    let dist = 0;
    for (let i = 0; i < target.length; i++) if (candidato[i] !== target[i]) dist++;
    if (dist <= 1) return true;
  }
  return false;
}

const RULES = [
  ['AMPLIACION', (tokens) => fuzzyWord(tokens, 'AMPLIACION')],
  ['ZONA_CATASTROFE', (tokens, raw) => fuzzyWord(tokens, 'CATASTROFE') || fuzzyLeyNumero(raw, '21052')],
  ['REGULARIZACION_LEY_20898', (tokens, raw) => {
    const cert = fuzzyWord(tokens, 'CERTIFICADO');
    const reg = fuzzyWord(tokens, 'REGULARIZACION');
    const viv = fuzzyWord(tokens, 'VIVIENDA');
    const sup = fuzzyWord(tokens, 'SUPERFICIE');
    const edif = fuzzyWord(tokens, 'EDIFICACION');
    const boilerplate = cert && (reg || viv || sup || edif);
    if (!boilerplate) return false;
    return fuzzyLeyNumero(raw, '20898');
  }],
];

function safeSlug(s) {
  return String(s).replace(/[\\/:*?"<>|]/g, '-');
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
  const roles = fs.readdirSync(ROLES_DIR).filter((r) => fs.statSync(path.join(ROLES_DIR, r)).isDirectory());
  const archivos = [];
  for (const rol of roles) {
    const dir = path.join(ROLES_DIR, rol);
    for (const f of fs.readdirSync(dir)) {
      const m = f.match(/^(\d{4})_(?:(.+)_)?dom(\d+)(?:_\d+)?\.pdf$/i);
      if (!m) continue;
      const [, year, middle, numero] = m;
      if (!/OTRO_REVISAR/.test(middle || '')) continue;
      archivos.push({ dir, f, rol, year, numero });
    }
  }
  console.log(`Total dom_OTRO_REVISAR encontrados: ${archivos.length}`);

  let mejorados = 0, sinMejora = 0;
  const stats = {};

  for (const { dir, f, year, numero } of archivos) {
    const pdfPath = path.join(dir, f);
    let raw = '';
    try {
      const res = await execFileAsync('pdftotext', ['-enc', 'UTF-8', '-f', '1', '-l', '2', pdfPath, '-']);
      raw = cortarAntesDeVistos((res.stdout || '').slice(0, HEADER_ZONE));
    } catch (e) { raw = ''; }
    const tokens = tokenize(raw);

    let categoria = '';
    for (const [label, test] of RULES) {
      if (test(tokens, raw)) { categoria = label; break; }
    }

    if (categoria) {
      const nuevoNombre = renombrarUnico(dir, `${year}_${safeSlug(categoria)}_dom${numero}.pdf`);
      try {
        fs.renameSync(pdfPath, path.join(dir, nuevoNombre));
        mejorados++;
        stats[categoria] = (stats[categoria] || 0) + 1;
      } catch (e) {
        console.log(`  no se pudo renombrar: ${f} -- ${e.code || e.message}`);
      }
    } else {
      sinMejora++;
    }
  }

  console.log(`\nListo. Mejorados: ${mejorados} | sin mejora (dejados como OTRO_REVISAR): ${sinMejora}`);
  console.log('Distribucion:', stats);
}

main().catch((err) => { console.error('Fallo:', err); process.exit(1); });
