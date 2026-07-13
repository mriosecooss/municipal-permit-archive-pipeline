# Municipal Permit Archive Pipeline

Pipeline de scraping, extracción, OCR y clasificación para construir un archivo local, buscable por **rol de propiedad** (ID catastral), del historial completo de trámites de construcción (permisos, regularizaciones, recepciones de obra, autorizaciones) de un municipio.

**Objetivo real del proyecto:** en vez de tener que consultar dos portales públicos distintos cada vez que se necesita el historial de una propiedad, terminar con una sola carpeta local (`data/roles/{rol}/`) donde cada propiedad tiene todos sus documentos juntos, ya identificados por año y tipo de trámite en el propio nombre del archivo.

> **Nota de privacidad:** este repositorio contiene únicamente el *código* del pipeline. No incluye ningún documento descargado, CSV de resultados, ni el índice generado — esos datos contienen información personal de terceros (nombres de propietarios, direcciones, roles de propiedad) y nunca se publicaron. Las URLs de los dos portales fuente se configuran por variable de entorno (`.env`, ver `.env.example`) y no vienen incluidas: quien reutilice este código debe completarlas con las de su propio municipio.

---

## Arquitectura general

El pipeline combina dos fuentes de datos públicas de un mismo municipio:

- **Portal A** — un sitio de transparencia activa donde el municipio publica PDFs de resoluciones (permisos, recepciones de obra) de forma abierta, sin necesidad de autenticación.
- **Portal B** — un sistema de consulta ciudadana de expedientes, que requiere iniciar sesión (con verificación reCAPTCHA) para buscar, por rol de propiedad, los documentos asociados a ese expediente.

Ninguno de los dos portales por sí solo tiene el archivo completo: Portal A publica solo resoluciones (no todo tipo de documento, y no organizadas por propiedad), y Portal B tiene el expediente completo pero solo se puede consultar rol por rol, uno a la vez, con sesión manual. El pipeline cruza ambas fuentes y las junta en una sola estructura de carpetas por rol.

---

## Bitácora del proyecto

### Fase 1 — Descarga inicial desde Portal A (`scraper.js`)

Descubre y descarga todos los PDFs de resoluciones publicados en Portal A, guardándolos crudos en `data/output/raw/`. Sin autenticación, sin OCR — solo descarga masiva con reintentos.

### Fase 2 — Extracción y clasificación (`extract.js`)

Procesa cada PDF descargado con `pdftotext` (texto **ya embebido** en el PDF — política deliberada de "sin OCR" para esta fase, salvo la excepción de la Fase 3) y extrae:

- Rol de propiedad (buscando la palabra "ROL" y una ventana de texto después, no adyacencia inmediata — se verificó que el valor del rol suele estar separado de su etiqueta por otras columnas del formulario).
- Número de certificado (se usa siempre el número del propio archivo/URL, no un regex sobre el texto — un regex daba ~4% de falsos positivos por referencias cruzadas a otras resoluciones dentro del mismo documento).
- Fecha, tipo de documento, código de trámite normativo (cuando aparece impreso entre paréntesis cerca del título).
- Número de expediente municipal, para cruzar actas de observaciones con su resolución final (exigiendo mínimo 3 dígitos numéricos — se comprobó que fragmentos más cortos coincidían por pura casualidad entre expedientes sin relación real).

Genera un CSV consolidado y notas individuales (formato tipo Obsidian) por resolución y por rol.

### Fase 3 — Recuperación de rol vía OCR (3 pasadas de respaldo)

Cuando `pdftotext` no encuentra el rol (documentos escaneados sin capa de texto), se aplican 3 pasadas de OCR crecientes en resolución (300 → 600 → 1200 DPI) con recorte a la zona del formulario donde suele aparecer el dato. Resultado final: **100% de cobertura de rol** sobre el total de documentos descargados en esta fase.

### Fase 4 — Migración a estructura por rol (`ordenar_desktop_roles.js`)

Se decide reorganizar todo en una carpeta por rol (`data/roles/{rol}/`) en vez de depender del CSV/notas. Este script renombra los archivos ya descargados con el prefijo `{año}_{categoría}_`, usando OCR únicamente para los documentos de Portal B (que son escaneos sin texto nativo) y `pdftotext` para los de Portal A. Es idempotente: solo toca archivos que aún conserven el nombre crudo.

### Fase 5 — Cruce con Portal B (`portal-b-expedientes/`)

Por cada rol ya identificado, se consulta el expediente completo en Portal B y se descargan los documentos encontrados a la misma carpeta del rol, copiando también (sin duplicar) los documentos ya obtenidos de Portal A para ese mismo rol.

Puntos técnicos relevantes de esta fase:

- **Login manual, nunca automatizado.** El portal usa reCAPTCHA; el flujo abre un navegador real, el usuario inicia sesión a mano, y el script detecta la redirección exitosa y guarda la sesión.
- **Resumible por checkpoint**, guardado tras cada rol procesado — nunca reprocesa roles ya hechos.
- **Descubrimiento de un falso "vencimiento de sesión":** al bajar demasiado la pausa entre solicitudes, el portal empezó a responder con demoras crecientes hasta el timeout. Se diagnosticó comparando tiempos de respuesta de distintos endpoints (autenticado vs. no autenticado, mismo sitio vs. sitio externo): era *throttling* atado a la sesión por ráfaga de solicitudes, no una expiración real por tiempo. Un login nuevo resolvía el síntoma al instante. Conclusión operativa: no bajar la pausa entre solicitudes más allá de un mínimo razonable — valores más agresivos resultaban, en la práctica, más lentos por los timeouts repetidos.
- **Bug de duplicación masiva encontrado y corregido:** el paso de "repaso" (que copia documentos de Portal A ya vistos) verificaba si un archivo ya existía usando su nombre *crudo*, pero la fase de ordenamiento (Fase 4) ya lo había renombrado con el prefijo de año/categoría. Al no encontrar el nombre crudo, cada reinicio del descargador volvía a copiar miles de archivos que en realidad ya estaban, solo que renombrados — inflando la carpeta de destino a más del doble de su tamaño real. Se corrigió verificando también por sufijo de número de documento, no solo por nombre exacto.
- **Timeouts explícitos** agregados a las solicitudes de red (antes, una sola solicitud lenta podía trabar el proceso completo indefinidamente).

### Fase 6 — Código de trámite retroactivo (`agregar_codigo_tramite_retroactivo.js`)

Muchos documentos traen, cerca del título, un código entre paréntesis que identifica el tipo exacto de trámite según la normativa de construcción aplicable. Se detectó que ese código **siempre** aparece en la mitad superior derecha de la primera página — un recorte de imagen dirigido a esa zona (en vez de OCR de la página completa o de varias páginas) redujo el tiempo estimado de esta pasada de aproximadamente 59 horas a 5 horas.

Se probó también un patrón de detección más amplio ("cualquier ley mencionada en el documento") que resultó ser un error: enganchaba referencias normativas mencionadas de pasada en el cuerpo del texto, sin relación con el tipo real de trámite, mal-etiquetando cerca de 19.300 archivos de una revisión de 43.900. Se revirtió por completo y se volvió a un patrón estricto, verificado visualmente contra varios ejemplos reales antes de aceptarlo. **Lección aplicada en el resto del proyecto:** cualquier regla de clasificación "amplia" debe verificarse visualmente contra una muestra real antes de aplicarse a todo el corpus.

### Fase 7 — Reparación OCR reforzada de documentos sin fecha/categoría (esta sesión)

Con un paquete de idioma adicional instalado para el motor de OCR, se reintentó clasificar los documentos de Portal B que habían quedado sin fecha o sin categoría reconocida, con una estrategia de 3 niveles crecientes (más páginas, más DPI, distintos modos de segmentación del motor de OCR).

**Resultado de la primera pasada:** 440 de 685 documentos recuperados.

**Investigación antes de dar por perdido el resto:** en vez de asumir que los documentos restantes eran ilegibles, se tomó una muestra y se comparó manualmente contra el texto real extraído. Se encontró que el regex de fecha solo reconocía años de 4 dígitos con separador `/` o `-`, mientras que muchos certificados antiguos (años 90) usan año de 2 dígitos con separador de punto (`20/04/99`, `17.03.03`). Se corrigió el regex para aceptar ambos formatos, con una heurística de siglo (años ≤30 → 2000+n, mayores → 1900+n). **Resultado tras el fix: 197 de 447 adicionales recuperados**, con el patch aplicado a los 447 restantes de la primera pasada.

**Pasada de "máximo esfuerzo" sobre los que seguían sin mejora:** antes de subir el DPI a ciegas, se verificó la resolución nativa de los documentos escaneados (~1670–1710 píxeles de ancho en la primera página, consistente en una muestra al azar). El nivel de OCR ya en uso (900 DPI) ya representaba una ampliación de ~12x sobre ese tamaño nativo — subir el DPI más allá de eso solo interpola una imagen de por sí borrosa, sin aportar información nueva. En cambio, el esfuerzo se invirtió en:

- Barrido de 8 combinaciones de modo de segmentación × motor de reconocimiento del OCR (en vez de una sola combinación fija por nivel).
- Ampliación del límite de páginas revisadas por documento (de 8 a 15).
- Concurrencia al máximo de núcleos disponibles de la máquina, sin límite de tiempo.

**Resultado: solo 4 de 251 adicionales recuperados** — confirmando que el techo real era la resolución nativa del escaneo, no la configuración del OCR. Se decidió no seguir insistiendo por esta vía.

**Total de la fase: 831 documentos recuperados** sobre el total de 1.072 que habían quedado sin fecha/categoría tras la clasificación original.

### Fase 8 — Reparación de categoría en documentos de Portal A (esta sesión)

Un grupo separado de documentos de Portal A (no de Portal B) había quedado sin categoría reconocida. Investigando la causa, se encontró que **no era un problema de OCR de imagen**, sino de **corrupción sistemática en la capa de texto ya embebida** del PDF (heredada del generador original del documento, no del propio pipeline): confusiones letra a letra muy consistentes entre ciertos caracteres visualmente similares, y ocasionalmente un espacio insertado a mitad de palabra.

Se implementó una comparación por **distancia de edición ponderada** (penaliza distinto una sustitución entre letras confundibles que entre letras no relacionadas), restringida deliberadamente al **título real del documento** y no a todo el texto: se comprobó que el cuerpo de considerandos legales de estos documentos cita, de forma genérica, muchos tipos de trámite distintos como referencia normativa boilerplate — buscar en todo el texto generaba falsos positivos por esa razón, no por error de la técnica de comparación en sí.

Antes de aplicar cualquier cambio, cada categoría candidata se validó contra una muestra de documentos **ya correctamente clasificados** de otras categorías, para confirmar que la nueva regla no los reclasificaría mal. Esta validación encontró y evitó dos errores reales antes de tocar ningún archivo:

1. Una combinación de palabras clave demasiado genérica coincidía por azar con un tipo de formulario que, en su texto legal boilerplate, menciona sin relación real varios tipos de trámite — confirmado con un caso real donde el texto correspondía en realidad a una autorización de instalación de una grúa, no a una demolición, pese a que el título del formulario (compartido por ambos casos) mencionaba "demolición" en su nombre.
2. Un patrón de respaldo demasiado amplio, calibrado sobre la ley de regularización más común del corpus, estuvo a punto de mal-clasificar documentos que en realidad correspondían a otra ley de regularización distinta (identificable por su propio número de ley, verificado con tolerancia a un solo dígito corrupto).

**Resultado: 145 de 179 documentos recuperados (81%)**, dejando deliberadamente sin tocar 34 casos donde la clasificación automática no alcanzaba el nivel de confianza necesario (8 de ellos, un tipo de formulario cuyo título es ambiguo respecto al trámite real y requiere leer la parte resolutiva del documento, no solo el título).

### Fase 9 — Limpieza e índice maestro

- Se generó un índice maestro (rol / año / categoría / código de trámite / ruta) a partir de los nombres de archivo ya normalizados, sin necesidad de abrir ningún PDF — permite filtrar el archivo completo sin depender de la estructura de carpetas.
- Se retiraron las notas individuales (formato tipo Obsidian) generadas en la Fase 2, ya que la misma información vive ahora, de forma más completa, en la estructura de carpetas por rol.
- Los documentos que llegaron al límite real de lo automatizable (confirmado con evidencia, no solo por conteo de reintentos) se retiraron del archivo final, dejando una cobertura del **100% de documentos completamente identificados** en la estructura final.

---

## Resultado final

| Métrica | Valor |
|---|---|
| Roles de propiedad procesados | ~15.900 |
| Documentos en el archivo final | 21.600 |
| Cobertura de identificación (año + categoría) | 100% |

---

## Estructura del repositorio

```
config.js                              # Config centralizada (rutas + URLs vía variables de entorno)
.env.example                           # Plantilla de variables de entorno (sin valores reales)
scraper.js                             # Fase 1: descarga desde Portal A
extract.js                             # Fase 2: extraccion de campos + notas
ocr_faltantes.js / ocr_reintentar.js /
ocr_reintentar2.js                     # Fase 3: 3 pasadas de OCR de respaldo para rol
ordenar_desktop_roles.js               # Fase 4: migracion a estructura por rol
agregar_codigo_tramite_retroactivo.js  # Fase 6: codigo de tramite retroactivo
reparar_portalb_ocr_reforzado.js       # Fase 7: reparacion OCR (3 niveles)
reparar_portalb_ocr_maximo.js          # Fase 7: pasada de "maximo esfuerzo"
reparar_dom_categoria.js               # Fase 8: reparacion de categoria (Portal A)
build_indice.js                        # Fase 9: indice maestro
detectar_duplicados.js / borrar_duplicados.js /
limpiar_vacios.js                      # utilidades de mantenimiento
monitor_progreso.js / monitor_descarga.js /
monitor_combinado.js                   # monitores de avance para corridas largas
verify_completeness.js                 # verificacion de cobertura contra el portal fuente
portal-b-expedientes/
  inspeccionar.js                      # login manual (navegador real, reCAPTCHA)
  descargar.js                         # Fase 5: descarga por rol desde Portal B
  limpiar_originales.js                # limpieza de originales redundantes
```

## Uso

1. `npm install`
2. Copiar `.env.example` a `.env` y completar con las URLs y rutas de tu propio despliegue.
3. Requiere instalados por separado: `pdftotext`/`pdftoppm` (poppler-utils) y Tesseract OCR (con el paquete de idioma que corresponda).
4. Correr los scripts en el orden de las fases descritas arriba. Cada script imprime su propio progreso y es, en general, seguro de interrumpir y volver a correr (ver comentarios de cada archivo para los detalles de idempotencia de ese script en particular).
