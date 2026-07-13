// Borra los duplicados reales (mismo contenido, confirmado por hash MD5)
// detectados por detectar_duplicados.js, dejando UN solo archivo por grupo.
//
// Criterio para elegir cual conservar: el nombre "limpio" sin el sufijo
// "_N" que agrega renombrarUnico() al chocar nombres (ej. preferir
// "..._dom225.pdf" por sobre "..._dom225_2.pdf"). Si todos los del grupo
// tienen sufijo (no deberia pasar, pero por si acaso), se conserva el de
// numero mas bajo.
//
// Misma logica de agrupamiento que detectar_duplicados.js: (carpeta,
// tamaño) -> hash MD5 completo, solo se tocan grupos con hash identico
// confirmado.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

const { ROLES_DIR } = require('./config');
const CONCURRENCY = os.cpus().length;
const LOG_PATH = path.join(__dirname, 'borrado_duplicados.log');

function hashFile(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('md5');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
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

// Extrae el sufijo numerico "_N" agregado por renombrarUnico (justo antes
// de ".pdf", despues de domNNN/portalbNNN). Archivos sin ese sufijo -> null.
function sufijoDuplicado(nombre) {
  const m = nombre.match(/_(dom|portalb)\d+_(\d+)\.pdf$/i);
  return m ? parseInt(m[2], 10) : null;
}

function elegirConservar(rutas) {
  const conInfo = rutas.map((r) => ({ ruta: r, sufijo: sufijoDuplicado(path.basename(r)) }));
  const sinSufijo = conInfo.filter((x) => x.sufijo === null);
  if (sinSufijo.length >= 1) return sinSufijo[0].ruta;
  conInfo.sort((a, b) => a.sufijo - b.sufijo);
  return conInfo[0].ruta;
}

async function main() {
  const logStream = fs.createWriteStream(LOG_PATH, { flags: 'a' });
  const roles = fs.readdirSync(ROLES_DIR).filter((r) => fs.statSync(path.join(ROLES_DIR, r)).isDirectory());
  console.log(`Roles a revisar: ${roles.length}`);

  const porTamano = new Map();
  let totalArchivos = 0;
  for (const rol of roles) {
    const dir = path.join(ROLES_DIR, rol);
    const files = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.pdf'));
    for (const f of files) {
      totalArchivos++;
      const full = path.join(dir, f);
      const size = fs.statSync(full).size;
      const key = `${dir}::${size}`;
      if (!porTamano.has(key)) porTamano.set(key, []);
      porTamano.get(key).push(full);
    }
  }
  console.log(`Total archivos PDF: ${totalArchivos}`);

  const candidatos = [];
  for (const [, rutas] of porTamano) {
    if (rutas.length > 1) candidatos.push(rutas);
  }
  const totalCandidatos = candidatos.reduce((a, r) => a + r.length, 0);
  console.log(`Grupos candidatos (misma carpeta + mismo tamaño): ${candidatos.length} | archivos a hashear: ${totalCandidatos}`);

  let hasheados = 0;
  let borrados = 0;
  let bytesLiberados = 0;
  let errores = 0;

  await pool(candidatos, async (rutas) => {
    const hashes = new Map();
    for (const ruta of rutas) {
      try {
        const h = await hashFile(ruta);
        if (!hashes.has(h)) hashes.set(h, []);
        hashes.get(h).push(ruta);
      } catch (e) { /* ignorar archivo ilegible */ }
      hasheados++;
    }
    for (const [, rutasIguales] of hashes) {
      if (rutasIguales.length <= 1) continue;
      const conservar = elegirConservar(rutasIguales);
      const size = fs.statSync(conservar).size;
      for (const ruta of rutasIguales) {
        if (ruta === conservar) continue;
        try {
          fs.unlinkSync(ruta);
          borrados++;
          bytesLiberados += size;
          logStream.write(`BORRADO ${ruta} (se conservo ${conservar})\n`);
        } catch (e) {
          errores++;
          logStream.write(`ERROR no se pudo borrar ${ruta}: ${e.code || e.message}\n`);
        }
      }
    }
    if (hasheados % 5000 < rutas.length) {
      console.log(`  ...${hasheados}/${totalCandidatos} hasheados | ${borrados} borrados hasta ahora`);
    }
  }, CONCURRENCY);

  logStream.end();
  console.log(`\n=== LISTO ===`);
  console.log(`Archivos borrados: ${borrados}`);
  console.log(`Errores al borrar: ${errores}`);
  console.log(`Espacio liberado: ${(bytesLiberados / 1024 / 1024 / 1024).toFixed(2)} GB`);
  console.log(`Detalle completo en: ${LOG_PATH}`);
}

main().catch((err) => {
  console.error('Fallo el borrado de duplicados:', err);
  process.exit(1);
});
