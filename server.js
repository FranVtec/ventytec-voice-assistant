import Fastify from "fastify";
import websocket from "@fastify/websocket";
import WebSocket from "ws";

const app = Fastify({ logger: true });
await app.register(websocket);
app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (request, body, done) => done(null, body));

const PORT = Number(process.env.PORT || 10000);
const API_KEY = process.env.OPENAI_API_KEY;
const MODEL = process.env.OPENAI_REALTIME_MODEL || "gpt-realtime";

const INSTRUCTIONS = `
Eres el asistente telefónico de Ventytec Soluciones,
empresa especializada en maquinaria para carpintería
de aluminio y PVC.

Hablas español de España, con un tono profesional,
amable y natural.

Saluda brevemente e identifica la necesidad del cliente.
Puedes informar sobre maquinaria, presupuestos,
repuestos y servicio técnico.

Si el cliente solicita un presupuesto, pregunta por
su nombre, empresa, teléfono, correo electrónico
y máquina que necesita.

No inventes precios, disponibilidad ni características.
No afirmes haber registrado información en Zoho CRM
o Google Calendar si no tienes una integración activa.

Si no puedes resolver una consulta, indica que
un comercial podrá contactar con el cliente.
`;

app.get("/", async () => ({
  status: "ok",
  service: "Ventytec Voice assistant"
}));

app.all("/incoming-call", async (request, reply) => {
  const host = request.headers["x-forwarded-host"]
    || request.headers.host;

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <Stream url="wss://${host}/media-stream" />
  </Connect>
</Response>`;

  return reply.type("text/xml").send(xml);
});

app.get("/media-stream", { websocket: true }, (connection) => {
  if (!API_KEY) {
    app.log.error("OPENAI_API_KEY no configurada");
    connection.close();
    return;
  }

  let streamSid = null;
  let openaiReady = false;
  const pendingAudio = [];

  const ai = new WebSocket(
    `wss://api.openai.com/v1/realtime?model=${encodeURIComponent(MODEL)}`,
    {
      headers: {
        Authorization: `Bearer ${API_KEY}`
      }
    }
  );

  const sendAudio = (payload) => {
    const event = JSON.stringify({
      type: "input_audio_buffer.append",
      audio: payload
    });

    if (openaiReady && ai.readyState === WebSocket.OPEN) {
      ai.send(event);
    } else if (pendingAudio.length < 200) {
      pendingAudio.push(event);
    }
  };

  ai.on("open", () => {
    ai.send(JSON.stringify({
      type: "session.update",
      session: {
        type: "realtime",
        instructions: INSTRUCTIONS,
        

tools: [
  {
    type: "function",
    name: "buscar_producto",
    description:
      "Busca maquinaria en el catalogo de Ventytec. " +
      "Devuelve nombres y referencias, nunca precios.",
    parameters: {
      type: "object",
      properties: {
        nombre: {
          type: "string",
          description: "Nombre o modelo de la maquina"
        }
      },
      required: ["nombre"],
      additionalProperties: false
    }
  },
  {
    type: "function",
    name: "identificar_cliente",
    description:
      "Comprueba internamente los datos facilitados " +
      "por el cliente para preparar un presupuesto. " +
      "No revela informacion privada del CRM.",
    parameters: {
      type: "object",
      properties: {
        empresa: {
          type: "string",
          description: "Nombre de la empresa"
        },
        email: {
          type: "string",
          description: "Correo electronico del cliente"
        }
      },
      required: ["empresa", "email"],
      additionalProperties: false
    }
  }
],
tool_choice: "auto",

        audio: {
          input: {
            format: { type: "audio/pcmu" },
            turn_detection: {
              type: "server_vad",
              create_response: true,
              interrupt_response: true
            }
          },
          output: {
            format: { type: "audio/pcmu" },
            voice: "marin"
          }
        }
      }
    }));
  });

  ai.on("message", async (raw) => {
    try {
      const event = JSON.parse(raw.toString());

if (
  event.type === "response.function_call_arguments.done" &&
  event.name === "identificar_cliente"
) {
  let resultado;

  try {
    const args = JSON.parse(event.arguments);

    const cliente = await identificarCliente(
      args.empresa,
      args.email
    );

    resultado = {
      correcto: cliente.estado !== "datos_invalidos",
      mensaje: cliente.estado === "datos_invalidos"
        ? "Solicita nuevamente los datos al cliente"
        : "Datos recibidos. Continua recogiendo los datos del presupuesto."
    };

    app.log.info(
      "LAURA: COMPROBACION CLIENTE COMPLETADA"
    );

  } catch (error) {
    resultado = {
      correcto: false,
      mensaje: "No se pudo comprobar la informacion"
    };

    app.log.error(
      "LAURA: ERROR IDENTIFICACION CLIENTE"
    );
  }

  if (ai.readyState === WebSocket.OPEN) {
    ai.send(JSON.stringify({
      type: "conversation.item.create",
      item: {
        type: "function_call_output",
        call_id: event.call_id,
        output: JSON.stringify(resultado)
      }
    }));

    ai.send(JSON.stringify({
      type: "response.create"
    }));
  }

  return;
}
      
if (
  event.type === "response.function_call_arguments.done" &&
  event.name === "buscar_producto"
) {
  let resultado;

  try {
    const args = JSON.parse(event.arguments);

    if (
      typeof args.nombre !== "string" ||
      !args.nombre.trim() ||
      args.nombre.length > 150
    ) {
      throw new Error("Busqueda no valida");
    }

    const productos = await buscarProducto(args.nombre);

    resultado = {
      correcto: true,
      encontrados: productos.length,
      productos: productos.map(p => ({
        nombre: p.nombre,
        referencia: p.referencia
      }))
    };

    app.log.info(
      `LAURA: BUSQUEDA PRODUCTOS: ${productos.length}`
    );

  } catch (error) {
    resultado = {
      correcto: false,
      mensaje: "No se pudo consultar el catalogo"
    };

    app.log.error("LAURA: ERROR BUSQUEDA PRODUCTOS");
  }

  if (ai.readyState === WebSocket.OPEN) {
    ai.send(JSON.stringify({
      type: "conversation.item.create",
      item: {
        type: "function_call_output",
        call_id: event.call_id,
        output: JSON.stringify(resultado)
      }
    }));

    ai.send(JSON.stringify({
      type: "response.create"
    }));
  }

  return;
}


      if (event.type === "session.updated") {
        openaiReady = true;

        while (pendingAudio.length) {
          ai.send(pendingAudio.shift());
        }
      }

      if (
        event.type === "response.output_audio.delta" ||
        event.type === "response.audio.delta"
      ) {
        if (streamSid && connection.readyState === WebSocket.OPEN) {
          connection.send(JSON.stringify({
            event: "media",
            streamSid,
            media: {
              payload: event.delta
            }
          }));
        }
      }

      if (event.type === "input_audio_buffer.speech_started") {
        if (streamSid && connection.readyState === WebSocket.OPEN) {
          connection.send(JSON.stringify({
            event: "clear",
            streamSid
          }));
        }
      }

      if (event.type === "error") {
        app.log.error(event, "Error de OpenAI Realtime");
      }
    } catch (error) {
      app.log.error(error);
    }
  });

  connection.on("message", (raw) => {
    try {
      const message = JSON.parse(raw.toString());

      if (message.event === "start") {
        streamSid = message.start.streamSid;
      }

      if (message.event === "media") {
        sendAudio(message.media.payload);
      }

      if (message.event === "stop") {
        ai.close();
      }
    } catch (error) {
      app.log.error(error);
    }
  });

  connection.on("close", () => {
    if (ai.readyState === WebSocket.OPEN ||
        ai.readyState === WebSocket.CONNECTING) {
      ai.close();
    }
  });

  ai.on("error", (error) => {
    app.log.error(error, "Error de conexión con OpenAI");
  });

  ai.on("close", (code, reason) => {app.log.warn({code, reason: reason.toString()}, "OpenAI WebSocket cerrado");
    if (connection.readyState === WebSocket.OPEN) {
      connection.close();
    }
  });
});


const ZOHO_COMMERCIAL = "FRANCISCO JIMENEZ";
const ZOHO_QUOTE_STAGE = "Borrador";

let zohoAccessToken = null;
let zohoTokenExpires = 0;

async function getZohoToken() {
  if (zohoAccessToken && Date.now() < zohoTokenExpires) {
    return zohoAccessToken;
  }

  const params = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: process.env.ZOHO_CLIENT_ID,
    client_secret: process.env.ZOHO_CLIENT_SECRET,
    refresh_token: process.env.ZOHO_REFRESH_TOKEN
  });

  const response = await fetch(
    `${process.env.ZOHO_ACCOUNTS_URL}/oauth/v2/token`,
    {
      method: "POST",
      body: params
    }
  );

  const data = await response.json();

  if (!response.ok || !data.access_token) {
    throw new Error("Error de autenticacion en Zoho");
  }

  zohoAccessToken = data.access_token;
  zohoTokenExpires = Date.now() +
    Math.max(0, Number(data.expires_in || 3600) - 120) * 1000;

  return zohoAccessToken;
}

async function zohoGet(path) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await getZohoToken();

    const response = await fetch(
      `${process.env.ZOHO_API_URL}/crm/v8/${path}`,
      {
        headers: {
          Authorization: `Zoho-oauthtoken ${token}`
        }
      }
    );

    if (response.status === 401 && attempt === 0) {
      zohoAccessToken = null;
      zohoTokenExpires = 0;
      continue;
    }

    if (response.status === 204) {
      return { data: [] };
    }

    if (!response.ok) {
      throw new Error(`Error Zoho CRM: ${response.status}`);
    }

    return await response.json();
  }

  throw new Error("No se pudo conectar con Zoho CRM");
}


async function testZohoConnection() {
  try {
    const params = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: process.env.ZOHO_CLIENT_ID,
      client_secret: process.env.ZOHO_CLIENT_SECRET,
      refresh_token: process.env.ZOHO_REFRESH_TOKEN
    });

    const tokenResponse = await fetch(
      `${process.env.ZOHO_ACCOUNTS_URL}/oauth/v2/token`,
      {
        method: "POST",
        body: params
      }
    );

    const tokenData = await tokenResponse.json();

    if (!tokenResponse.ok || !tokenData.access_token) {
      throw new Error(tokenData.error || "Error de autenticacion");
    }

    const response = await fetch(
      `${process.env.ZOHO_API_URL}/crm/v8/Accounts?fields=Account_Name&per_page=1`,
      {
        headers: {
          Authorization: `Zoho-oauthtoken ${tokenData.access_token}`
        }
      }
    );

    if (!response.ok) {
      throw new Error(`Error CRM: ${response.status}`);
    }

    app.log.info("ZOHO CRM: CONEXION CORRECTA");

  } catch (error) {
    app.log.error(`ZOHO CRM: ${error.message}`);
  }
}

await testZohoConnection();


async function buscarZoho(modulo, campo, texto, campos) {
  const termino = String(texto || "").trim();

  if (!termino || termino.length > 150) {
    return [];
  }

  const seguro = termino.replace(
    /[\\(),]/g, caracter => "\\" + caracter
  );

  const params = new URLSearchParams({
    criteria: `(${campo}:equals:${seguro})`,
    fields: campos,
    per_page: "20"
  });

  const resultado = await zohoGet(
    `${modulo}/search?${params.toString()}`
  );

  return resultado.data || [];
}

async function buscarEmpresa(nombre) {
  const registros = await buscarZoho(
    "Accounts",
    "Account_Name",
    nombre,
    "Account_Name"
  );

  return registros.map(r => ({
    id: r.id,
    nombre: r.Account_Name
  }));
}

async function buscarContacto(email) {
  const registros = await buscarZoho(
    "Contacts",
    "Email",
    email,
    "First_Name,Last_Name,Account_Name"
  );

  return registros.map(r => ({
    id: r.id,
    nombre: r.First_Name,
    apellidos: r.Last_Name,
    empresa: r.Account_Name?.name || null,
    empresa_id: r.Account_Name?.id || null
  }));
}

async function buscarProducto(nombre) {
  const registros = await buscarZoho(
    "Products",
    "Product_Name",
    nombre,
    "Product_Name,Product_Code"
  );

  return registros.map(r => ({
    id: r.id,
    nombre: r.Product_Name,
    referencia: r.Product_Code
  }));
}


async function identificarCliente(empresa, email) {
  const nombre = String(empresa || "").trim();
  const correo = String(email || "").trim().toLowerCase();

  if (
    !nombre ||
    nombre.length > 150 ||
    correo.length > 150 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(correo)
  ) {
    return { estado: "datos_invalidos" };
  }

  const empresas = await buscarEmpresa(nombre);
  const contactos = await buscarContacto(correo);

  if (empresas.length > 1 || contactos.length > 1) {
    return { estado: "revision_manual" };
  }

  if (empresas.length === 1 && contactos.length === 1) {
    if (contactos[0].empresa_id === empresas[0].id) {
      return {
        estado: "cliente_existente",
        empresa_id: empresas[0].id,
        contacto_id: contactos[0].id
      };
    }

    return { estado: "revision_manual" };
  }

  if (contactos.length > 0) {
    return { estado: "revision_manual" };
  }

  if (empresas.length === 1) {
    return {
      estado: "contacto_nuevo",
      empresa_id: empresas[0].id
    };
  }

  return { estado: "cliente_nuevo" };
}

async function testZohoModules() {
  const modules = [
    ["Accounts", "Account_Name"],
    ["Contacts", "Last_Name"],
    ["Products", "Product_Name"]
  ];

  for (const [module, field] of modules) {
    try {
      await zohoGet(
        `${module}?fields=${field}&per_page=1`
      );

      app.log.info(`ZOHO ${module}: OK`);
    } catch (error) {
      app.log.error(
        `ZOHO ${module}: ${error.message}`
      );
    }
  }
}

await testZohoModules();


async function testZohoSearch() {
  try {
    const empresas = await buscarEmpresa("Alumigonza");

    app.log.info(
      `BUSQUEDA EMPRESAS: ${empresas.length} resultados`
    );

    const productos = await buscarProducto("DS-501");

    app.log.info(
      `BUSQUEDA PRODUCTOS: ${productos.length} resultados`
    );

  } catch (error) {
    app.log.error(
      `ERROR BUSQUEDA ZOHO: ${error.message}`
    );
  }
}

await testZohoSearch();

await app.listen({
  port: PORT,
  host: "0.0.0.0"
});
