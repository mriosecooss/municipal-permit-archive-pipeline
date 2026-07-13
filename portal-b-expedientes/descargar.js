// Descarga expedientes del portal de consulta ciudadana portalb (DOM Digital),
// consultando por cada Rol SII ya catalogado en ../salida/roles_para_biblioteca.csv.
//
// El login esta protegido con reCAPTCHA y no se automatiza (seria evadir
// una proteccion anti-bot del sitio). En su lugar se reutiliza la sesion
// que el usuario ya abrio a mano en el navegador (capturada por
// inspeccionar.js en sesion.json): la busqueda es un POST normal a
// /Carpetas/buscar_rol (sin token anti-forgery en ese form) y la descarga
// es un GET directo a /Carpetas/DownloadDoc?url=... -- ambos autenticados
// solo por cookie de sesion, sin necesitar navegador.
//
// La sesion del sitio puede expirar; si eso pasa, correr inspeccionar.js
// de nuevo para renovar sesion.json y volver a correr este script (es
// resumible via checkpoint.json, no repite roles ya hechos).

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const { PORTAL_B_BASE_URL: BASE } = require('../config');
const BUSCAR_URL = `${BASE}/Carpetas/buscar_rol`;

// Alerta sonora cuando la sesion expira y se necesita reingresar credenciales
// a mano -- el usuario no siempre esta cerca del PC para ver la consola.
// Console.Beep() de .NET suena por los parlantes/audio por defecto (no el
// beeper interno del case), asi que es audible con el volumen normal.
function alertaSonora() {
  const script = 'for ($i=0; $i -lt 6; $i++) { [console]::beep(1200, 400); Start-Sleep -Milliseconds 150 }';
  execFile('powershell', ['-NoProfile', '-Command', script], () => {});
}

const ROLES_CSV = path.join(__dirname, '..', 'salida', 'roles_para_biblioteca.csv');
const RESOLUCIONES_CSV = path.join(__dirname, '..', 'salida', 'resoluciones_todas.csv');
const PDFS_ROOT = path.join(__dirname, '..', 'salida');
const SESION_PATH = path.join(__dirname, 'sesion.json');
const { ROLES_DIR: OUT_DIR } = require('../config');
const CHECKPOINT_PATH = path.join(__dirname, 'checkpoint.json');

const PAUSE_MS = 100; // pausa entre roles -- probando 100ms de nuevo con el fix de timeouts no-permanentes aplicado
const MAX_TIMEOUTS = 3; // timeouts acumulados (en corridas distintas) antes de omitir un rol para siempre

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else inQuotes = false; }
      else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (c === '\r') { /* ignore */ }
    else field += c;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows;
}

function loadRoles() {
  const text = fs.readFileSync(ROLES_CSV, 'utf8');
  const rows = parseCsv(text);
  const header = rows[0];
  const rolIdx = header.indexOf('rol_sii');
  return rows.slice(1).filter((r) => r[rolIdx]).map((r) => r[rolIdx]);
}

// rol_sii -> lista de archivo_local (rutas relativas a salida/) ya
// descargados de el portal A (transparencia activa), para copiarlos (NO moverlos: se
// mantienen intactos donde estan porque las notas de Obsidian ya apuntan
// ahi via "Archivo local") a la misma carpeta del rol en Desktop/Roles.
function loadResolucionesPorRol() {
  const text = fs.readFileSync(RESOLUCIONES_CSV, 'utf8');
  const rows = parseCsv(text);
  const header = rows[0];
  const rolIdx = header.indexOf('rol_sii');
  const archivoIdx = header.indexOf('archivo_local');
  const map = new Map();
  for (const r of rows.slice(1)) {
    const rol = r[rolIdx];
    const archivo = r[archivoIdx];
    if (!rol || !archivo) continue;
    if (!map.has(rol)) map.set(rol, []);
    map.get(rol).push(archivo);
  }
  return map;
}

// ordenar_desktop_roles.js renombra "dom_{year}_{branch}_{numero}.pdf" a
// "{year}_{categoria}_dom{numero}.pdf" (pierde el prefijo "dom_" crudo pero
// conserva el numero como sufijo "_dom{numero}.pdf"). Si solo revisamos
// fs.existsSync() del nombre crudo, un archivo ya renombrado parece "nuevo"
// y se vuelve a copiar en cada reinicio de este script -- eso generaba
// decenas de miles de duplicados. Por eso ademas revisamos si ya existe
// algun archivo en la carpeta que termine en "_dom{numero}.pdf".
function copiarResolucionesDelRol(rol, archivos, rolDir) {
  let copiados = 0;
  const existentes = fs.existsSync(rolDir) ? fs.readdirSync(rolDir) : [];
  for (const rel of archivos) {
    const src = path.join(PDFS_ROOT, rel);
    if (!fs.existsSync(src)) continue;
    const base = path.basename(rel);
    const destName = `dom_${base}`;
    const dest = path.join(rolDir, destName);
    if (fs.existsSync(dest)) continue;
    const m = base.match(/^\d{4}_[a-z_]+_(\d+)\.pdf$/i);
    if (m) {
      const numero = m[1];
      const yaRenombrado = existentes.some((f) => new RegExp(`_dom${numero}\\.pdf$`, 'i').test(f));
      if (yaRenombrado) continue;
    }
    fs.copyFileSync(src, dest);
    copiados++;
  }
  return copiados;
}

function loadCheckpoint() {
  if (fs.existsSync(CHECKPOINT_PATH)) return JSON.parse(fs.readFileSync(CHECKPOINT_PATH, 'utf8'));
  return { done: {} };
}

function saveCheckpoint(cp) {
  // Escritura atomica: los lectores concurrentes (limpiar_vacios.js,
  // monitor_combinado.js) hacen JSON.parse sin proteccion -- un
  // writeFileSync directo puede dejarlos leyendo JSON a medio escribir.
  // Escribir a un temp y renombrar evita esa ventana (rename es atomico
  // en el mismo volumen).
  const tmpPath = `${CHECKPOINT_PATH}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(cp, null, 2));
  fs.renameSync(tmpPath, CHECKPOINT_PATH);
}

function safeName(s) {
  return String(s).replace(/[\\/:*?"<>|]/g, '-');
}

function cookieHeader() {
  const s = JSON.parse(fs.readFileSync(SESION_PATH, 'utf8'));
  return s.cookies.filter((c) => c.domain.includes('portal B (consulta ciudadana de expedientes)')).map((c) => `${c.name}=${c.value}`).join('; ');
}

function extractDownloadLinks(html) {
  const re = /href="(\/consultaciudadana\/Carpetas\/DownloadDoc\?[^"]+)"/g;
  const out = [];
  let m;
  while ((m = re.exec(html)) !== null) {
    out.push(m[1].replace(/&amp;/g, '&'));
  }
  return out;
}

function looksLoggedOut(html) {
  return /name="Password"|Iniciar sesión|Error de Google ReCaptcha/i.test(html);
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const roles = loadRoles();
  const cp = loadCheckpoint();
  const cookie = cookieHeader();
  const resolucionesPorRol = loadResolucionesPorRol();
  console.log(`Roles a consultar: ${roles.length} (ya hechos: ${Object.keys(cp.done).length})`);

  let okCount = 0, sinResultados = 0, errores = 0, procesados = 0, copiadosTotal = 0;

  // Paso de copia DOM: siempre se reintenta para TODOS los roles, incluso
  // los ya consultados en portalb -- es solo copia local (sin red), idempotente
  // (se salta si el destino ya existe), asi que recoge documentos nuevos
  // que aparecieron tras una re-extraccion (ej. el fix de rol_sii) sin
  // tener que volver a golpear el sitio de portalb para roles ya resueltos.
  // domRepasoHecho marca, por rol, que ya se reviso/copio su dom_ una vez --
  // asi el repaso no vuelve a golpear el disco (mkdirSync + readdirSync) para
  // los ~10 mil roles ya procesados en cada reinicio del script, que antes
  // tomaba minutos en el HDD sin necesidad (el CSV de resoluciones no cambia).
  if (!cp.domRepasoHecho) cp.domRepasoHecho = {};
  for (const rol of roles) {
    // Si portalb ya confirmo que no hay nada para este rol, no se recrea la
    // carpeta solo para guardar copias de el portal A (transparencia activa): esta
    // carpeta es para documentacion del portal, no un archivo de respaldo
    // de lo que ya tenemos catalogado en otro lado.
    if (cp.done[rol] && cp.done[rol].status === 'sin_resultados') continue;
    if (cp.domRepasoHecho[rol]) continue;
    const archivosDom = resolucionesPorRol.get(rol) || [];
    if (!archivosDom.length) continue;
    const rolDirPrevio = path.join(OUT_DIR, safeName(rol));
    fs.mkdirSync(rolDirPrevio, { recursive: true });
    const copiados = copiarResolucionesDelRol(rol, archivosDom, rolDirPrevio);
    copiadosTotal += copiados;
    cp.domRepasoHecho[rol] = true;
    if (cp.done[rol] && copiados > 0) {
      cp.done[rol].archivos_dom_copiados = (cp.done[rol].archivos_dom_copiados || 0) + copiados;
    }
  }
  if (copiadosTotal > 0) {
    saveCheckpoint(cp);
    console.log(`Copia DOM (repaso de todos los roles): ${copiadosTotal} archivos nuevos copiados.\n`);
  }
  copiadosTotal = 0;

  for (const rol of roles) {
    if (cp.done[rol]) continue;

    const rolDir = path.join(OUT_DIR, safeName(rol));

    try {
      const resp = await fetch(BUSCAR_URL, {
        method: 'POST',
        headers: {
          Cookie: cookie,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: `rol=${encodeURIComponent(rol)}&carpeta=&agno=&direccion=`,
        signal: AbortSignal.timeout(20000),
      });
      const html = await resp.text();

      if (looksLoggedOut(html)) {
        console.log('\n>>> La sesion parece haber expirado. Corre "node inspeccionar.js" de nuevo para renovarla y vuelve a correr este script.');
        alertaSonora();
        break;
      }

      const links = extractDownloadLinks(html);
      let n = 0;
      if (links.length) {
        fs.mkdirSync(rolDir, { recursive: true });
        // Si un intento anterior de este mismo rol timeoutio a mitad de
        // camino, algunos portalb_doc_N.pdf ya fueron descargados y
        // renombrados por ordenar_desktop_roles.js (que corre en paralelo)
        // a "..._portalbN.pdf". Sin este chequeo, reintentar el rol desde
        // cero vuelve a descargar y renombrar esos mismos N, generando un
        // duplicado "_2" por cada reintento -- el mismo bug que ya se
        // habia limpiado una vez (102.249 archivos).
        const existentes = fs.readdirSync(rolDir);
        for (const link of links) {
          n++;
          const yaDescargado = fs.existsSync(path.join(rolDir, `portalb_doc_${n}.pdf`))
            || existentes.some((f) => new RegExp(`_portalb${n}(_\\d+)?\\.pdf$`, 'i').test(f));
          if (yaDescargado) continue;
          const pdfResp = await fetch(`${BASE.replace('/consultaciudadana', '')}${link}`, { headers: { Cookie: cookie }, signal: AbortSignal.timeout(20000) });
          const buf = Buffer.from(await pdfResp.arrayBuffer());
          fs.writeFileSync(path.join(rolDir, `portalb_doc_${n}.pdf`), buf);
          await sleep(50);
        }
        okCount++;
      } else {
        sinResultados++;
      }

      // Solo si portalb SI tuvo resultados: se copian ademas las resoluciones
      // de el portal A (transparencia activa) a la misma carpeta. Si portalb no tuvo nada
      // para este rol, no se crea carpeta solo para guardar esas copias
      // (esta carpeta es para documentacion del portal, no un respaldo de
      // lo que ya esta catalogado en otro lado).
      const archivosDom = resolucionesPorRol.get(rol) || [];
      let copiados = 0;
      if (n > 0 && archivosDom.length) {
        fs.mkdirSync(rolDir, { recursive: true });
        copiados = copiarResolucionesDelRol(rol, archivosDom, rolDir);
        copiadosTotal += copiados;
      }

      cp.done[rol] = { status: n > 0 ? 'descargado' : 'sin_resultados', archivos_portalb: n, archivos_dom_copiados: copiados };
      if (cp.timeoutCounts && cp.timeoutCounts[rol]) delete cp.timeoutCounts[rol];
      saveCheckpoint(cp);
    } catch (err) {
      errores++;
      const mensaje = String(err.message || err);
      // Los timeouts son transitorios (el sitio throttlea bajo carga y se
      // recupera solo) -- no se marcan como error permanente al primer
      // par de fallos, para que el rol se reintente en la proxima corrida.
      // Pero si un mismo rol acumula MAX_TIMEOUTS timeouts en corridas
      // distintas, ya no es transitorio para ESE rol especificamente (sea
      // por tener demasiados documentos, o por algo puntual del sitio) --
      // se marca como omitido para no seguir gastando 20s en el en cada
      // corrida futura. Queda con status distinto (no "error" ni
      // "descargado") para poder identificarlo y revisarlo a mano despues.
      if (!/timeout/i.test(mensaje)) {
        cp.done[rol] = { status: 'error', mensaje };
        saveCheckpoint(cp);
      } else {
        if (!cp.timeoutCounts) cp.timeoutCounts = {};
        cp.timeoutCounts[rol] = (cp.timeoutCounts[rol] || 0) + 1;
        if (cp.timeoutCounts[rol] >= MAX_TIMEOUTS) {
          cp.done[rol] = { status: 'omitido_timeout_repetido', intentos: cp.timeoutCounts[rol] };
          delete cp.timeoutCounts[rol];
          console.log(`  [omitido] ${rol}: ${MAX_TIMEOUTS} timeouts acumulados, se deja de reintentar.`);
        }
        saveCheckpoint(cp);
      }
      console.log(`[error] ${rol}: ${mensaje}`);
    }

    procesados++;
    if (procesados % 50 === 0) {
      console.log(`  ...${procesados}/${roles.length} (ok: ${okCount}, sin resultados: ${sinResultados}, errores: ${errores}, copiados DOM: ${copiadosTotal})`);
    }
    await sleep(PAUSE_MS);
  }

  console.log(`\nListo. Descargados portalb: ${okCount} | Sin resultados portalb: ${sinResultados} | Errores: ${errores} | Copiados de transparencia: ${copiadosTotal}`);
}

main().catch((err) => {
  console.error('Fallo el script:', err);
  process.exit(1);
});
