// Borra carpetas de rol ya verificadas en portalb como sin_resultados que
// solo contienen copias de el portal A (transparencia activa) (nada descargado de
// portalb) -- misma politica ya aplicada dos veces antes (5.948 y luego 171
// carpetas). Pensado para correr repetidamente mientras la descarga sigue
// avanzando y va generando nuevos casos.

const fs = require('fs');
const path = require('path');

const { ROLES_DIR } = require('./config');
const CHECKPOINT_PATH = path.join(__dirname, 'portal-b-expedientes', 'checkpoint.json');
const LOG_PATH = path.join(__dirname, 'borrado_vacias_portalb.log');

function main() {
  const cp = JSON.parse(fs.readFileSync(CHECKPOINT_PATH, 'utf8'));
  let borrados = 0;
  const logLines = [];
  for (const [rol, info] of Object.entries(cp.done || {})) {
    if (info.status !== 'sin_resultados') continue;
    const dir = path.join(ROLES_DIR, rol);
    if (!fs.existsSync(dir)) continue;
    const files = fs.readdirSync(dir);
    const soloTransparencia = files.length > 0 && files.every((f) => /^dom_|^\d{4}.*_dom\d/i.test(f));
    if (!soloTransparencia) continue;
    fs.rmSync(dir, { recursive: true, force: true });
    logLines.push(`${new Date().toISOString()} BORRADA ${dir} (${files.length} archivos)`);
    borrados++;
  }
  if (logLines.length) fs.appendFileSync(LOG_PATH, logLines.join('\n') + '\n');
  console.log(`[limpiar_vacios] carpetas borradas esta pasada: ${borrados}`);
}

main();
