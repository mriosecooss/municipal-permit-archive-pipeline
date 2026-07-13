// Busca archivos DUPLICADOS DE VERDAD (mismo contenido, no solo nombre
// parecido) dentro de cada carpeta de Roles. Muchos archivos de un mismo
// rol comparten prefijo "{year}_{categoria}_domN.pdf" y a simple vista
// parecen iguales, pero son resoluciones distintas (N distinto). Esto solo
// reporta pares/casos donde el CONTENIDO es identico byte a byte.
//
// Estrategia: agrupar por (carpeta, tamaño en bytes) primero (barato), y
// solo calcular hash MD5 completo para los grupos con mas de 1 archivo del
// mismo tamaño (esos son los unicos candidatos reales a duplicado).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

const { ROLES_DIR } = require('./config');
const CONCURRENCY = os.cpus().length;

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

async function main() {
  const roles = fs.readdirSync(ROLES_DIR).filter((r) => fs.statSync(path.join(ROLES_DIR, r)).isDirectory());
  console.log(`Roles a revisar: ${roles.length}`);

  // (carpeta, size) -> [rutas]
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
  console.log(`Grupos (misma carpeta + mismo tamaño exacto): ${candidatos.length} | archivos candidatos a hashear: ${totalCandidatos}`);

  let procesados = 0;
  const gruposConHash = [];
  await pool(candidatos, async (rutas) => {
    const hashes = new Map();
    for (const ruta of rutas) {
      try {
        const h = await hashFile(ruta);
        if (!hashes.has(h)) hashes.set(h, []);
        hashes.get(h).push(ruta);
      } catch (e) { /* ignorar archivo ilegible */ }
    }
    for (const [h, rutasIguales] of hashes) {
      if (rutasIguales.length > 1) gruposConHash.push(rutasIguales);
    }
    procesados += rutas.length;
    if (procesados % 500 < rutas.length) console.log(`  ...${procesados}/${totalCandidatos} candidatos hasheados`);
  }, CONCURRENCY);

  let archivosDuplicadosSobrantes = 0;
  let bytesSobrantes = 0;
  console.log(`\n=== Grupos con contenido IDÉNTICO confirmado: ${gruposConHash.length} ===`);
  for (const grupo of gruposConHash) {
    const size = fs.statSync(grupo[0]).size;
    archivosDuplicadosSobrantes += grupo.length - 1;
    bytesSobrantes += size * (grupo.length - 1);
    console.log(`  [${grupo.length} copias, ${(size / 1024).toFixed(0)} KB c/u]`);
    for (const r of grupo) console.log(`    - ${r}`);
  }
  console.log(`\nResumen: ${gruposConHash.length} grupos duplicados | ${archivosDuplicadosSobrantes} archivos sobrantes | ${(bytesSobrantes / 1024 / 1024).toFixed(1)} MB desperdiciados`);
}

main().catch((err) => {
  console.error('Fallo la busqueda de duplicados:', err);
  process.exit(1);
});
