// Abre el navegador, espera a que el USUARIO inicie sesion manualmente
// (detectando la redireccion automatica a buscar_rol tras el login exitoso,
// sin necesitar que nadie escriba en esta terminal), guarda la sesion y el
// HTML de la pagina para poder escribir selectores precisos.

const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const { execFile } = require('child_process');

const { PORTAL_B_LOGIN_URL: LOGIN_URL } = require('../config');

// Beep periodico mientras se espera el login: el usuario pidio explicitamente
// una alerta sonora porque no siempre esta cerca del PC. Un solo beep al
// abrir la ventana se pierde si el usuario pasa cerca minutos despues, asi
// que se repite cada 2 minutos hasta que se detecte el login o se agote el
// timeout de 10 minutos.
function beep() {
  execFile('powershell', ['-NoProfile', '-Command', '[console]::beep(1000, 300); Start-Sleep -Milliseconds 150; [console]::beep(1000, 300)'], () => {});
}

async function main() {
  const browser = await chromium.launch({ headless: false });
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();

  await page.goto(LOGIN_URL);
  console.log('Ventana abierta. Esperando que inicies sesion (hasta 10 minutos)...');
  beep();
  const beepInterval = setInterval(beep, 120000);

  try {
    await page.waitForURL((url) => {
      const p = url.pathname.toLowerCase();
      return p.includes('buscar_rol') || p.includes('carpeta_index');
    }, { timeout: 600000 });
  } catch (e) {
    // Si el login nunca llego (timeout de 10 min), cerrar el browser aqui
    // -- sin esto, el Chromium queda huerfano (el finally solo limpia el
    // beep, nunca llamaba a browser.close() en este camino).
    clearInterval(beepInterval);
    await browser.close();
    throw e;
  } finally {
    clearInterval(beepInterval);
  }
  console.log('Login detectado, ya estamos en buscar_rol.');

  await page.waitForTimeout(1500);
  const formHtml = await page.locator('form').first().evaluate((el) => el.outerHTML).catch(() => '(no se encontro form)');
  fs.writeFileSync(path.join(__dirname, 'form.html'), formHtml);
  fs.writeFileSync(path.join(__dirname, 'pagina_completa.html'), await page.content());
  await context.storageState({ path: path.join(__dirname, 'sesion.json') });
  console.log('Guardado form.html, pagina_completa.html, sesion.json');

  // Ahora probamos una consulta real con un rol conocido, para capturar el HTML de resultados.
  const inputs = await page.locator('form input[type="text"], form input:not([type])').all();
  console.log(`Inputs de texto encontrados en el form: ${inputs.length}`);
  if (inputs.length) {
    await inputs[0].fill('3200-616');
    const btn = page.getByRole('button', { name: /consultar/i }).first();
    await btn.click().catch((e) => console.log('no se pudo click en Consultar:', e.message));
    await page.waitForTimeout(2500);
    fs.writeFileSync(path.join(__dirname, 'resultado.html'), await page.content());
    console.log('Guardado resultado.html (consulta de prueba con rol 3200-616)');
  }

  await browser.close();
}

main().catch((e) => { console.error(e); process.exit(1); });
