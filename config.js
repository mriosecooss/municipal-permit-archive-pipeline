// Configuracion centralizada. Todas las rutas y URLs especificas del
// despliegue real viven en variables de entorno (ver .env.example) -- este
// archivo solo define valores por defecto neutros / relativos para que el
// codigo sea reutilizable en cualquier maquina o municipio sin tocar nada.

const path = require('path');

module.exports = {
  // Carpeta final donde queda un PDF por tramite, organizada por rol/ID de
  // propiedad (una subcarpeta por rol).
  ROLES_DIR: process.env.ROLES_DIR || path.join(__dirname, 'data', 'roles'),

  // Carpeta de salida de los scripts de descarga/extraccion (CSVs, logs de
  // checkpoint, etc.)
  SALIDA_DIR: process.env.SALIDA_DIR || path.join(__dirname, 'data', 'output'),

  // Carpeta de notas tipo Obsidian generadas por extract.js (una nota por
  // resolucion + una por rol). Opcional -- solo se usa si existe.
  VAULT_DIR: process.env.VAULT_DIR || path.join(__dirname, 'data', 'notes'),

  // Paquete de idioma de Tesseract instalado para el OCR reforzado.
  TESSDATA_DIR: process.env.TESSDATA_DIR || path.join(__dirname, 'tessdata_custom'),

  // Carpeta de trabajo del descargador de expedientes (checkpoint.json,
  // logs, sesion.json).
  PORTAL_B_DIR: process.env.PORTAL_B_DIR || path.join(__dirname, 'portal-b-expedientes'),

  // Portal A: sitio de transparencia activa donde el municipio publica los
  // PDFs de resoluciones/permisos/recepciones de obra (scraper.js, extract.js).
  PORTAL_A_BASE_URL: process.env.PORTAL_A_BASE_URL || '',

  // Portal B: sistema de consulta ciudadana de expedientes municipales, con
  // login manual (portal-b-expedientes/*).
  PORTAL_B_BASE_URL: process.env.PORTAL_B_BASE_URL || '',
  PORTAL_B_LOGIN_URL: process.env.PORTAL_B_LOGIN_URL || '',
};
