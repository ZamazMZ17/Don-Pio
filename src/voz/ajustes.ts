import { db } from "../db/db";

/**
 * La key vive en el dispositivo y nunca sale de aquí salvo hacia el proveedor.
 * **No se publica la app con la key dentro** (CLAUDE.md §3).
 */
export const CLAVE_API = "iaApiKey";
export const CLAVE_MODELO = "iaModelo";
export const CLAVE_HORA_CIERRE = "horaCierre";
export const CLAVE_STOCK_DEFECTO = "stockDefecto";
export const CLAVE_REDONDEO = "redondeoAbajo";
export const CLAVE_SONIDO = "avisoSonido";
export const CLAVE_ORDEN = "ordenLista";
/**
 * Cómo se ve la pantalla Hoy: "agenda" (lo ya hecho, como siempre) o "ruta"
 * (todos los clientes en orden de ruta, para ir tocando y registrando de uno
 * en uno). Solo se usa cuando la Agenda está a la vista (`CLAVE_VER_AGENDA`);
 * si no, Hoy es siempre Ruta — ver `modoHoyEfectivo()`.
 */
export const CLAVE_MODO_HOY = "modoHoy";
/**
 * Si el interruptor Agenda / Ruta se enseña en Hoy. **Apagado por defecto**:
 * pedido del dueño, que reparte tocando la Ruta y casi no usaba la Agenda, así
 * que el interruptor solo le ocupaba sitio arriba.
 *
 * Apagarlo no borra nada: la vista sigue ahí y `CLAVE_MODO_HOY` se conserva,
 * así que al volver a encenderlo desde Ajustes reaparece donde la dejó.
 */
export const CLAVE_VER_AGENDA = "verAgenda";

/**
 * Cómo se ve Hoy de verdad. Con la Agenda escondida no hay forma de salir de
 * Ruta —el interruptor no está—, así que el modo guardado no manda: si se
 * respetara, alguien que dejó Hoy en "agenda" antes de la actualización se
 * quedaría en una vista sin manera de cambiarla.
 *
 * Lo miran **los dos** lados, Hoy y App: si cada uno lo dedujera por su cuenta,
 * App podría enseñar el micrófono de la Agenda sobre una lista de Ruta.
 */
export function modoHoyEfectivo(modo: string, verAgenda: boolean): "agenda" | "ruta" {
  if (!verAgenda) return "ruta";
  return modo === "agenda" ? "agenda" : "ruta";
}
/**
 * Cómo se ordena la cobranza. Por defecto `retorno`: **del último al primero**,
 * porque reparte de ida y cobra de vuelta, así que la última tienda a la que le
 * dejó es la primera que se vuelve a encontrar.
 */
export const CLAVE_ORDEN_COBRANZA = "ordenCobranza";
/**
 * Cómo se ve Cobranza: "deudas" (solo las que faltan por cobrar, y
 * desaparecen al pagar, como siempre) o "ruta" (todas las tiendas de hoy en
 * orden real, cobradas o no, sin desaparecer — para ir tocando de vuelta sin
 * que el scroll salte). Por defecto "deudas": es la vista de siempre.
 */
export const CLAVE_MODO_COBRANZA = "modoCobranza";
/** Cómo se ordena el directorio: "ruta" (por parada) o "abc" (alfabético). */
export const CLAVE_ORDEN_TIENDAS = "ordenTiendas";
/**
 * Dictar con el micrófono del teclado (Gboard) en vez de grabar audio para
 * Gemini. Es gratis, no gasta cuota de la API y transcribe muy bien: el teclado
 * de Google usa el mismo motor, pero sin pasar por nuestra clave.
 */
export const CLAVE_MODO_TECLADO = "modoTeclado";
/** Prioriza el modelo descargado del teléfono sobre el reconocimiento mejorado por red. */
export const CLAVE_VOZ_SIN_CONEXION = "vozSinConexion";
/**
 * Guardar el audio de cada dictado en Documentos/DonPio/Audios, para estudiar
 * después dónde se equivoca el dictado. Encendido por defecto. Solo funciona
 * desde Android 13 y con el botón de voz de Don Pio (no con el del teclado).
 */
export const CLAVE_GUARDAR_AUDIO = "guardarAudio";
/** Cuántos días se conservan los audios antes de borrarse solos. */
export const CLAVE_DIAS_AUDIO = "diasAudio";
/**
 * Dictados seguidos que salieron sin texto aunque el micrófono oyó voz
 * mientras se grababa. A los dos se apaga la grabación sola: en ese teléfono
 * el reconocedor no acepta el audio que le pasa la app.
 */
export const CLAVE_AUDIO_FALLOS = "audioFallos";
/** "1" si la grabación se apagó sola por eso — para explicarlo en Ajustes. */
export const CLAVE_AUDIO_AUTO_APAGADO = "audioAutoApagado";
/**
 * El día en que ya se le preguntó con cuánto sale. Guardarlo evita que la
 * pantalla vuelva a saltar cada vez que entra a Hoy: preguntar una vez es
 * ayudar, insistir es estorbar.
 */
export const CLAVE_STOCK_OFRECIDO = "stockOfrecido";
/**
 * "oscuro" | "claro" | "sistema". Por defecto **claro**, no "sistema": pedido
 * explícito del dueño — ver estilos.css.
 */
export const CLAVE_TEMA = "tema";
/**
 * Cuántas entradas de `cambios.ts` ya vio. Un número, no una fecha: evita
 * ambigüedad cuando hay varias entradas el mismo día. Ver `ui/Novedades.tsx`.
 */
export const CLAVE_CAMBIOS_VISTOS = "cambiosVistos";

/** Hasta qué hora tiene sentido preguntar por el stock del día. */
export const HORA_TOPE_STOCK = 11;

/**
 * Los nombres de modelo cambian cada pocos meses, así que el modelo se edita
 * desde Ajustes sin tocar el código. Este es el que ya está comprobado con la
 * key de este usuario en Lykari; `gemini-2.5-flash` le devolvía 404.
 */
export const MODELO_POR_DEFECTO = "gemini-3.5-flash";

export async function leerAjuste(clave: string): Promise<string | undefined> {
  return (await db.ajustes.get(clave))?.valor;
}

export async function guardarAjuste(clave: string, valor: string): Promise<void> {
  const limpio = valor.trim();
  if (limpio) await db.ajustes.put({ clave, valor: limpio });
  else await db.ajustes.delete(clave);
}

export interface ConfigIA {
  apiKey?: string;
  modelo: string;
}

export async function configuracionIA(): Promise<ConfigIA> {
  const [apiKey, modelo] = await Promise.all([leerAjuste(CLAVE_API), leerAjuste(CLAVE_MODELO)]);
  return { apiKey, modelo: modelo || MODELO_POR_DEFECTO };
}

export async function hayKey(): Promise<boolean> {
  return !!(await leerAjuste(CLAVE_API));
}
