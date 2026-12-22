// Servicio intermedio para leer el carnet del optómetra (Cloudflare Worker).
// Guarda la clave de Anthropic en secreto y solo atiende a la página de la óptica.
//
// Variables que se configuran en Cloudflare (Settings > Variables and Secrets):
//   ANTHROPIC_API_KEY  (secreto)  clave de la API de Anthropic
//   ACCESS_CODE        (secreto)  código que escribe el personal en la página
//   ALLOWED_ORIGIN     (texto)    https://TU-USUARIO.github.io   (sin / al final; varios separados por coma)
//   MODEL              (texto, opcional)  por defecto claude-sonnet-5-5

const MAX_IMAGE_B64 = 6_000_000;   // ~4.5 MB de imagen
const MAX_CATALOG = 16_000;        // caracteres de la lista de lentes

function json(body, status, cors) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...cors },
  });
}

function buildPrompt(catalog) {
  return [
    "La imagen es una tarjeta azul (carnet) de Óptica ADV, llenada a mano por el optómetra, con la fórmula y el tipo de lente para un paciente. Puede venir con unos lentes o una montura en la misma foto: ignóralos.",
    "Distribución de la tarjeta, de arriba abajo: datos del paciente (nombre, apellidos, cédula, edad, sexo, fecha, teléfonos); casillas Diabetes, Hipertenso y Usa Lentes (ignóralas); casillas del lente: \"Bif Invisible\", \"Bif Ftop\", \"Multifocal\", \"Monofocal\"; luego \"AR\", \"Fotocromático\", \"Blue\", \"Poly\"; luego \"Cr39\", \"AR\", \"Blue\", \"G. Sol\"; una tabla LENSOMETRIA (fórmula del lente viejo); \"Digital\", \"Transitions\"; DP; una tabla RX FINAL (la fórmula a fabricar, con ESF, CYL, EJE, ADD y AV para OD y OI); y observaciones.",
    "Una casilla está elegida solo si tiene un visto (✓ o V) o está resaltada con marcador. Una línea vacía o con una raya no está elegida. Las X junto a Diabetes e Hipertenso no son opciones de lente.",
    "Tu trabajo: 1) lee lo marcado y la fórmula RX FINAL; 2) elige de la lista de abajo los lentes que corresponden a lo marcado.",
    "Equivalencias: Monofocal = sección Monofocales; Bif Invisible o Bif Ftop = Bifocales; Multifocal = Multifocal o Multifocal GEO. \"Poly\" es policarbonato (poli). \"AR\" y \"Blue\" van juntos en los nombres como \"AR blue\". \"Foto\" es fotocromático. \"te\" es terminado y \"ta\" es tallado.",
    "Reglas de la elección: devuelve hasta 5 candidatos, el mejor primero, y usa solo ids de la lista. El candidato debe coincidir con el tipo, el material y los tratamientos marcados; si no hay AR, Blue ni fotocromático marcados, elige el lente básico sin esos tratamientos. Si el carnet no indica terminado o tallado, incluye las dos versiones y dilo en nota. Si nada de la lista corresponde, devuelve candidatos vacío y explica en nota. No inventes.",
    "No devuelvas cédula ni teléfonos. Responde SOLO con un objeto JSON con esta forma:",
    "{\"legible\":true,\"cliente\":\"nombre y apellido, o vacío\",\"marcado\":{\"tipo\":\"multifocal | monofocal | bifocal invisible | bifocal flaptop | ninguno\",\"material\":[\"cr39\"],\"tratamientos\":[\"AR\"]},\"rx\":{\"OD\":{\"esf\":\"\",\"cil\":\"\",\"eje\":\"\",\"add\":\"\",\"av\":\"\"},\"OI\":{\"esf\":\"\",\"cil\":\"\",\"eje\":\"\",\"add\":\"\",\"av\":\"\"},\"dp\":\"\"},\"observaciones\":\"\",\"candidatos\":[{\"id\":\"\",\"motivo\":\"por qué coincide, en pocas palabras\"}],\"nota\":\"\"}",
    "Si la imagen no es un carnet legible responde {\"legible\":false}. Deja en blanco lo que no se lea.",
    "",
    "Lista de lentes (id | sección | nombre):",
    catalog,
  ].join("\n");
}

export default {
  async fetch(req, env) {
    const origin = req.headers.get("Origin") || "";
    const allowed = (env.ALLOWED_ORIGIN || "").split(",").map((s) => s.trim()).filter(Boolean);
    const cors = {
      "Access-Control-Allow-Origin": allowed.includes(origin) ? origin : "null",
      "Access-Control-Allow-Headers": "Content-Type, X-Codigo",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Vary": "Origin",
    };

    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (req.method !== "POST") return json({ error: "metodo" }, 405, cors);
    if (!allowed.includes(origin)) return json({ error: "origen" }, 403, cors);
    if (!env.ACCESS_CODE || req.headers.get("X-Codigo") !== env.ACCESS_CODE) {
      return json({ error: "codigo" }, 401, cors);
    }

    let body;
    try { body = await req.json(); } catch { return json({ error: "formato" }, 400, cors); }
    const imagen = typeof body.imagen === "string" ? body.imagen : "";
    const tipo = ["image/jpeg", "image/png", "image/webp"].includes(body.tipo) ? body.tipo : "image/jpeg";
    const lista = typeof body.lista === "string" ? body.lista.slice(0, MAX_CATALOG) : "";
    if (!imagen || !lista) return json({ error: "formato" }, 400, cors);
    if (imagen.length > MAX_IMAGE_B64) return json({ error: "grande" }, 413, cors);

    let res;
    try {
      res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": env.ANTHROPIC_API_KEY,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: env.MODEL || "claude-sonnet-5-5",
          max_tokens: 1500,
          messages: [{
            role: "user",
            content: [
              { type: "image", source: { type: "base64", media_type: tipo, data: imagen } },
              { type: "text", text: buildPrompt(lista) },
            ],
          }],
        }),
      });
    } catch {
      return json({ error: "red" }, 502, cors);
    }
    if (res.status === 429) return json({ error: "limite" }, 429, cors);
    if (!res.ok) return json({ error: "api", estado: res.status }, 502, cors);

    const data = await res.json();
    const text = (data.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");
    const a = text.indexOf("{"), z = text.lastIndexOf("}");
    if (a < 0 || z < a) return json({ error: "lectura" }, 502, cors);
    try {
      return json(JSON.parse(text.slice(a, z + 1)), 200, cors);
    } catch {
      return json({ error: "lectura" }, 502, cors);
    }
  },
};
