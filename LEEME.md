# Laura · Presupuestos telefónicos para Ventytec

Esta rama se prueba por separado del servicio principal. El servidor usa las dependencias de `package.json`.

## Prueba restringida con un contacto existente

Configurar `LAURA_CRM_DRAFTS=prueba` y la huella de la ruta autorizada. El servidor comprueba la firma de Twilio. Solo ofrece guardar en llamadas entrantes directas cuyo origen y destino coinciden con la ruta configurada. Un desvío identificado, una llamada oculta o una ruta distinta se quedan en consulta. Esta comprobación limita la prueba por número y no acredita por sí sola la identidad de una persona.

Con una empresa y un contacto que ya existan, pedir una BS-400, elegir el tope manual y una unidad. Preguntar por las condiciones comerciales. Laura debe evitar comunicar importes. Esperar al final del resumen y decir «Sí, confirmo». Comprobar que hay una sola oferta en **Borrador** de la variante BS-400 + MK y que no se ha enviado. El modo de prueba impide crear empresas y contactos.

Los eventos `llamada_con_borrador` y `llamada_solo_consulta` distinguen el permiso efectivo de la llamada. `catalogo_resultados_…` indica el número de coincidencias. `consulta_conflicto_…` identifica el campo que conviene aclarar. `audio_bloqueado_…` indica la causa del bloqueo sin conservar la conversación.

## Qué hace el servidor

- Mantiene las rutas `/incoming-call` y `/media-stream`, Twilio Media Streams, OpenAI Realtime, la voz `marin`, PCMU y la detección de voz `server_vad`. El saludo identifica a Laura como asistente virtual.
- Busca productos por `Ref_Proveedor`, `Product_Code` y `Product_Name`. Distingue maquinaria de accesorios y descarta fichas inactivas o sin precio de catálogo positivo. El importe se utiliza dentro del servidor para la línea de Zoho. La respuesta a la herramienta de voz contiene solo opciones, nombres y referencias.
- Distingue empresas y contactos con los datos aportados en la llamada. Prioriza razón social y correo vinculado. Ante coincidencias dudosas, pide revisión. No edita fichas existentes. En el modo general, para los nuevos registros utiliza nombre, apellidos, empresa, correo y teléfono. No inventa CIF, dirección ni otros datos fiscales.
- Prepara hasta 12 líneas distintas y admite de 1 a 100 unidades enteras por línea. Esos límites son configuraciones de esta versión. Los pedidos especiales, conceptos sin ficha y servicios que requieran cálculos quedan para revisión manual.
- Antes de escribir exige una llamada autenticada, un resumen cotejado, la marca de reproducción de Twilio y una confirmación posterior de voz. La frase recomendada es «Sí, confirmo». Una corrección obliga a preparar un resumen nuevo. Solo hay un intento de guardado por llamada.
- Comprueba los artículos de nuevo antes de crear fichas. Guarda en `Quotes` con `Quote_Stage = Borrador`, `COMERCIAL_RESPONSABLE = FRANCISCO JIMENEZ` y el propietario configurado si existe. Relee la oferta por ID y compara sus vínculos, fase, comercial, líneas, cantidades, precios y ausencia de descuentos. No envía presupuestos, no activa artículos y no cambia fases.
- Si la respuesta de Zoho es incierta, no reintenta el POST ni anuncia éxito. Puede haber quedado una empresa, un contacto o incluso un borrador creado antes del fallo. Revisar Zoho antes de repetir la operación. No hay borrado automático, notificación externa ni creación de tarea de seguimiento.

## Comprobación local

En la carpeta descomprimida, con Node.js 20 o posterior y npm disponibles, ejecutar en orden

```sh
npm ci --ignore-scripts
node --check server.js
node --test laura.test.js
```

Las 43 pruebas utilizan información ficticia, un servidor local y dobles de Twilio, OpenAI y Zoho. No necesitan secretos. Las comprobaciones de catálogo realizadas por separado con acceso de lectura identificaron la DS-501 y la DW-241 mediante la referencia del proveedor y dos variantes activas de BS-400 con tarifa válida. El catálogo puede cambiar.

## Preparación del entorno de prueba

1. Crear una rama de pruebas sin fusionarla en `main`. El servicio actual de Render sigue `main` y tiene despliegue automático. El repositorio es público. Mantener todos los secretos en variables protegidas y los datos reales fuera de las pruebas.
2. Usar una instancia de pruebas independiente con un único proceso y número de prueba, sin cambiar el desvío de la línea principal. Arrancar con `npm start`. El estado básico se consulta en `GET /`. Un resultado correcto solo acredita que la aplicación ha arrancado.
3. Configurar el webhook de voz de pruebas por POST con la URL HTTPS exacta terminada en `/incoming-call`, sin barra final ni parámetros. Probar primero en modo consulta con la firma configurada. Comprobar el saludo, la interrupción, el retardo y la distinción de variantes.
4. Antes de activar la escritura, comprobar los permisos del OAuth de esa instancia. Se necesita lectura de Accounts, Contacts, Products y Quotes, y creación en Accounts, Contacts y Quotes. El acceso del chat a Zoho es independiente del token de Render. Revisar las automatizaciones que puedan enviar correos, incluidas las externas. Los insert utilizan `trigger: []` y omiten cadencias.
5. Para la prueba restringida, verificar que aparece `borradores_habilitados_prueba_restringida`. Probar la llamada de la primera sección y verificar que otro origen queda en consulta. Comprobar el precio interno, fiscalidad, plantilla y condiciones de pago antes de considerar un envío manual.
6. Para volver a solo consulta, dejar `LAURA_CRM_DRAFTS=false` y reiniciar la instancia de prueba. La versión anterior de producción sigue disponible en la revisión indicada arriba.

### Variables

| Variable | Uso |
| --- | --- |
| `OPENAI_API_KEY`, `OPENAI_REALTIME_MODEL` | Mantener la configuración existente. El modelo por defecto es `gpt-realtime`. |
| `ZOHO_ACCOUNTS_URL`, `ZOHO_API_URL` | Orígenes HTTPS de Zoho sin rutas. Se admiten los dominios EU y COM, y el origen de API sandbox. Comprobar la organización y el entorno antes de escribir. |
| `ZOHO_CLIENT_ID`, `ZOHO_CLIENT_SECRET`, `ZOHO_REFRESH_TOKEN` | Credenciales del entorno correspondiente. No se incluyen en el paquete. |
| `ZOHO_OWNER_ID` | ID de propietario, si se configura. Verificar que pertenece a Francisco en el entorno de prueba. El comercial responsable es un campo independiente. |
| `TWILIO_AUTH_TOKEN` | Secreto de la cuenta Twilio que firma el webhook. Si se configura, se rechazan firmas ausentes o incorrectas. Sin él se conserva el modo de consulta sin validar firma, adecuado solo para pruebas locales aisladas. |
| `LAURA_PUBLIC_ORIGIN` | Origen HTTPS público exacto de la instancia que recibe la llamada, sin rutas. En pruebas establecerlo explícitamente. De lo contrario se usa `RENDER_EXTERNAL_URL` o el origen del servicio actual. |
| `LAURA_CRM_DRAFTS` | Por defecto desactivado. La escritura requiere autenticación de Twilio. Usar `prueba` para la ruta restringida. El valor `true` sin huella permite altas en modo general. |
| `LAURA_TRIAL_ROUTE_SHA256` | SHA-256 en hexadecimal minúsculo de `From\|To` en UTF-8, con ambos números en E.164 y una barra vertical entre ellos. No publicar la huella ni los números. Una huella ausente o incorrecta desactiva la escritura en modo de prueba. |
| `LAURA_TRANSCRIBE_MODEL` | Modelo de transcripción de entrada para validar la confirmación. Por defecto `gpt-4o-mini-transcribe`. Solo se solicita en modo escritura y puede añadir coste. |
| `ZOHO_LAURA_UNIQUE_FIELD` | Opcional. Nombre API de un campo de texto único de al menos 64 caracteres en Quotes, con prefijo `Laura_`. Solo configurarlo si ya existe y está marcado como único. |

## Límites que debe validar la prueba telefónica

- El audio se retiene hasta disponer de la transcripción completa para filtrar expresiones económicas y comprobar el resumen. Esto puede añadir una pausa. El filtro de frases y la transcripción pueden fallar. Probar solicitudes directas e indirectas de precios y descuentos, interrupciones, ruido y correcciones. Mantener la prueba aislada si algún resultado es incorrecto.
- La protección contra duplicados combina la referencia de llamada en el asunto, una cola de escritura y una memoria temporal de cinco minutos por pedido. El asunto tiene el formato `LAURA… | modelo`. El código de llamada es un resumen criptográfico parcial, sin teléfono ni correo. No sustituye a la unicidad en la base de datos si se reinicia la aplicación durante un alta o hay varias instancias. Los permisos de Twilio de un solo uso también viven en memoria. Una instalación con varios procesos necesitaría compartirlos.
- Los permisos reales de creación, las reglas particulares de Zoho, la latencia y la reproducción de audio por teléfono quedan pendientes de la prueba aislada. El registro `borrador_verificado` indica una relectura conforme de la oferta. Los eventos `revision_…`, `consulta_…` y `audio_bloqueado` sirven para diagnosticar sin registrar el texto de la llamada, credenciales ni importes.

## Referencias de implementación

[Zoho CRM, altas](https://www.zoho.com/crm/developer/docs/api/v8/insert-records.html) · [Consulta por ID](https://www.zoho.com/crm/developer/docs/api/v8/get-records.html) · [Búsquedas](https://www.zoho.com/crm/developer/docs/api/v8/search-records.html) · [Firmas de Twilio](https://www.twilio.com/docs/usage/security) · [Mensajes de Media Streams](https://www.twilio.com/docs/voice/media-streams/websocket-messages) · [Conversaciones Realtime](https://developers.openai.com/api/docs/guides/realtime-conversations/)
