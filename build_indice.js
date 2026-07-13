// Indice maestro: recorre Desktop/Roles y arma un CSV con
// rol_sii / archivo / tipo_origen (dom|portalb) / anio / codigo_tramite /
// categoria / ruta. Solo lectura de nombres de archivo ya categorizados
// por ordenar_desktop_roles.js -- no abre ni modifica ningun PDF.

const fs = require('fs');
const path = require('path');

const { ROLES_DIR } = require('./config');
const OUT_CSV = path.join(__dirname, 'salida', 'indice_maestro.csv');

function parseNombre(f) {
  const m = f.match(/^(\d{4}|sinfecha)_(.+)_(dom|portalb)(\d+)(?:_\d+)?\.pdf$/i);
  if (!m) return null;
  const [, year, middle, tipo, numero] = m;
  let codigo = '';
  let categoria = middle;
  const cm = middle.match(/^([A-Z]{2,8}-[\d.]+|LEY\d+-T[\dIVX]+)_(.+)$/);
  if (cm) { codigo = cm[1]; categoria = cm[2]; }
  return { year, codigo, categoria, tipo: tipo.toLowerCase(), numero };
}

function csvEscape(s) {
  if (s == null) return '';
  const str = String(s);
  return /[",\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
}

function main() {
  const roles = fs.readdirSync(ROLES_DIR).filter((r) => fs.statSync(path.join(ROLES_DIR, r)).isDirectory());
  const rows = [['rol_sii', 'archivo', 'tipo_origen', 'anio', 'codigo_tramite', 'categoria', 'ruta']];
  let sinParsear = 0;

  for (const rol of roles) {
    const dir = path.join(ROLES_DIR, rol);
    const files = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.pdf'));
    for (const f of files) {
      const ruta = path.join(dir, f);
      const info = parseNombre(f);
      if (!info) {
        rows.push([rol, f, 'SIN_CLASIFICAR', '', '', '', ruta]);
        sinParsear++;
        continue;
      }
      rows.push([rol, f, info.tipo, info.year, info.codigo, info.categoria, ruta]);
    }
  }

  const csv = rows.map((r) => r.map(csvEscape).join(',')).join('\n');
  fs.mkdirSync(path.dirname(OUT_CSV), { recursive: true });
  fs.writeFileSync(OUT_CSV, csv, 'utf8');
  console.log(`Indice generado: ${OUT_CSV}`);
  console.log(`Filas totales: ${rows.length - 1} | sin parsear (nombre no estandar): ${sinParsear}`);
}

main();
