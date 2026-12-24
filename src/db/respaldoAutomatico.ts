import { esNativo } from "../lib/plataforma";
import { hoyISO } from "../lib/fecha";
import { guardarAjuste, leerAjuste } from "../voz/ajustes";
import { ReconocedorNativo } from "../voz/reconocedorNativo";
import { generarRespaldo } from "./respaldo";

/**
 * La copia de seguridad que se hace sola.
 *
 * El respaldo de Ajustes es manual, y uno manual se hace el día que uno se
 * acuerda: si el teléfono se pierde, se moja o alguien borra los datos de la
 * app, se pierde todo lo de después. Esta se escribe sola una vez al día en
 * Documentos/DonPio/Respaldos, una por **día de la semana**
 * (`respaldo-lunes.json`…): siempre quedan las últimas siete, cada una pisa a
 * la de hace una semana y la carpeta nunca crece. Esa carpeta es pública y no
 * se borra al desinstalar la app, y se restaura con el mismo botón de siempre.
 */

export const CLAVE_RESPALDO_AUTO = "respaldoAuto";
const DIAS = ["domingo", "lunes", "martes", "miercoles", "jueves", "viernes", "sabado"];

/** Nombre del archivo de hoy: uno por día de la semana. */
export function nombreRespaldoDelDia(fecha = new Date()): string {
  return `respaldo-${DIAS[fecha.getDay()]}.json`;
}

/**
 * Escribe la copia de hoy si todavía no se hizo (o siempre, con `forzar`,
 * para después de cerrar el día). Nunca lanza: una copia que falla no puede
 * estorbar a lo que él esté haciendo.
 */
export async function respaldoAutomatico(forzar = false): Promise<boolean> {
  if (!esNativo) return false;
  try {
    const ultima = await leerAjuste(CLAVE_RESPALDO_AUTO);
    if (!forzar && ultima?.startsWith(hoyISO())) return false;
    const texto = JSON.stringify(await generarRespaldo());
    await ReconocedorNativo.escribirDocumento({
      carpeta: "Respaldos",
      nombre: nombreRespaldoDelDia(),
      texto,
    });
    await guardarAjuste(CLAVE_RESPALDO_AUTO, new Date().toISOString());
    return true;
  } catch {
    return false;
  }
}
