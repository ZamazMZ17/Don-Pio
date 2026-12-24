import { registerPlugin, type PluginListenerHandle } from "@capacitor/core";

/**
 * El puente al reconocedor propio (`android/.../Reconocedor.java`).
 *
 * Existe porque el plugin de la comunidad no deja pedirle al servicio de voz
 * lo que este dictado necesita: tiempos de silencio largos (él dicta con
 * pausas), preferir el reconocimiento **en el teléfono** (la espera a la red
 * era la demora que se sentía al dictar) y el resultado final repasado de
 * cada tramo, no solo los parciales.
 *
 * En un APK viejo el plugin no está registrado y cualquier llamada revienta
 * con «not implemented»: `useReconocedor` lo detecta y cae al plugin de la
 * comunidad, así que la escucha nunca se queda sin motor.
 */

/** Por qué se cerró un tramo de escucha. */
export type MotivoCorte = "resultado" | "silencio" | "red" | "idioma" | "permiso" | "error";

export interface CorteNativo {
  /** El texto final del tramo cuando `motivo` es «resultado»; "" en errores. */
  texto: string;
  motivo: MotivoCorte;
  codigo?: number;
}

interface OpcionesIniciar {
  idioma?: string;
  /** Reconocer en el teléfono si hay paquete de idioma. Falso = puede usar la red. */
  preferirOffline?: boolean;
  /** Cuánto silencio aguanta antes de cerrar el tramo por su cuenta. */
  silencioMs?: number;
  /** Nombres y alias locales que ayudan a reconocer el directorio del reparto. */
  frasesFavorecidas?: string[];
}

/** Respuesta de `grabacionTerminar`: cómo quedó el audio del dictado. */
export interface FinGrabacion {
  /** Falta si no se llegó a grabar nada útil (el archivo vacío se borra). */
  archivo?: string;
  duracionMs?: number;
  msConVoz?: number;
}

interface ReconocedorNativoPlugin {
  disponible(): Promise<{ disponible: boolean }>;
  /** Solo desde Android 13 se puede grabar sin quitarle el micrófono al reconocedor. */
  grabacionDisponible(): Promise<{ disponible: boolean; sdk: number }>;
  /** Nunca rechaza: si no se puede grabar dice por qué y el dictado sigue sin audio. */
  grabacionIniciar(opciones: { dias: number }): Promise<{ activa: boolean; archivo?: string; motivo?: string }>;
  grabacionTerminar(): Promise<FinGrabacion>;
  grabacionCancelar(): Promise<void>;
  /** Escribe un texto en Documentos/DonPio (o en una subcarpeta suya). */
  escribirDocumento(opciones: { nombre: string; texto: string; carpeta?: string }): Promise<{ ruta: string }>;
  iniciar(opciones: OpcionesIniciar): Promise<void>;
  detener(): Promise<void>;
  cancelar(): Promise<void>;
  addListener(evento: "parcial", fn: (d: { texto: string }) => void): Promise<PluginListenerHandle>;
  addListener(evento: "corte", fn: (d: CorteNativo) => void): Promise<PluginListenerHandle>;
  removeAllListeners(): Promise<void>;
}

export const ReconocedorNativo = registerPlugin<ReconocedorNativoPlugin>("Reconocedor");

/** ¿El error es «este APK no trae el plugin»? Entonces toca el motor viejo. */
export function esPluginAusente(e: unknown): boolean {
  return e instanceof Error && /not implemented|no implementad/i.test(e.message);
}
