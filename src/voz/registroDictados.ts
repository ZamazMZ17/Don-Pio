import { db, type Dictado } from "../db/db";
import type { Intencion } from "./intencion";

/**
 * El registro de lo dictado, para **aprender de los errores**.
 *
 * Cada dictado guarda tres cosas que juntas dicen dónde falló: lo que oyó el
 * reconocedor (`transcripcion`), lo que entendió el parser (`json`) y lo que
 * él de verdad confirmó tras corregir la tarjeta (`final`, `corregido`). Con
 * el audio al lado (`audioArchivo`, en Documentos/DonPio/Audios) se puede
 * distinguir si el fallo fue de oído —el reconocedor escribió otra cosa— o de
 * entendimiento —oyó bien y el parser lo interpretó mal—, que se arreglan en
 * sitios distintos.
 *
 * Nada de esto sale del teléfono por su cuenta: se exporta a mano, desde
 * Ajustes, a un archivo de texto en la misma carpeta que los audios.
 */

export interface AudioDictado {
  /** Nombre del archivo en Documentos/DonPio/Audios; falta si no se guardó. */
  archivo?: string;
  duracionMs?: number;
  msConVoz?: number;
}

/** Los campos de la tarjeta que se comparan, con nombres para personas. */
export const NOMBRE_CAMPO: Record<string, string> = {
  tipo: "tipo de dictado",
  tienda: "cliente",
  pollos: "pollos",
  piernas: "piernas",
  pechos: "pechos",
  peso: "peso",
  precio: "precio por kilo",
  total: "total",
  sinPesar: "sin pesar",
  monto: "monto cobrado",
};

const kilos = (i: Intencion) =>
  i.tandasKg.length ? i.tandasKg.reduce((a, t) => a + t, 0) : (i.pesoTotalKg ?? 0);

const distinto = (a: number | null | undefined, b: number | null | undefined, tolerancia = 0.005) =>
  Math.abs((a ?? 0) - (b ?? 0)) > tolerancia;

/**
 * Qué cambió él entre lo que entendió el parser y lo que confirmó.
 *
 * `tiendaCambio` lo decide quien llama: si eligió otra candidata, o creó una
 * nueva cuando el emparejador ya proponía una (o al revés), el cliente estuvo
 * mal entendido aunque el texto del nombre no haya cambiado.
 */
export function camposCorregidos(original: Intencion, final: Intencion, tiendaCambio: boolean): string[] {
  const c: string[] = [];
  if (original.intencion !== final.intencion) c.push("tipo");
  if (tiendaCambio) c.push("tienda");
  if (final.intencion === "registrar_pago" || final.intencion === "abono_deuda") {
    if (distinto(original.monto, final.monto) || original.pagoTodo !== final.pagoTodo) c.push("monto");
    return c;
  }
  if (original.pollos !== final.pollos) c.push("pollos");
  if (original.piernas !== final.piernas) c.push("piernas");
  if (original.pechos !== final.pechos) c.push("pechos");
  if (distinto(kilos(original), kilos(final))) c.push("peso");
  if (distinto(original.precioPorKg, final.precioPorKg)) c.push("precio");
  if (distinto(original.totalDictado, final.totalDictado)) c.push("total");
  if (original.sinPesar !== final.sinPesar) c.push("sinPesar");
  return c;
}

/** Deja constancia de lo que se confirmó de verdad y de qué hubo que corregir. */
export async function guardarResultadoDictado(
  dictadoId: number,
  final: Intencion,
  corregido: string[],
): Promise<void> {
  await db.dictados.update(dictadoId, { final: JSON.stringify(final), corregido });
}

/**
 * Un dictado del que no salió texto (el reconocedor no entendió nada, o se
 * cortó). Se guarda igual si hay audio: son justo los casos más útiles para
 * estudiar por qué falló.
 */
export async function guardarDictadoFallido(
  audio: AudioDictado,
  error: string,
  fecha: string,
  minuto: number,
): Promise<number> {
  return db.dictados.add({
    entrada: "voz",
    fecha,
    minuto,
    transcripcion: "",
    duracionMs: audio.duracionMs ?? 0,
    audioArchivo: audio.archivo,
    msConVoz: audio.msConVoz,
    estado: "error",
    error,
    creada: Date.now(),
  });
}

/** Una línea del archivo exportado: todo lo que hace falta para estudiar un dictado. */
export interface LineaRegistro {
  id: number;
  fecha: string;
  hora: string;
  estado: Dictado["estado"];
  entrada: "voz" | "teclado" | null;
  audio: string | null;
  duracionMs: number;
  msConVoz: number | null;
  /** Lo que escribió el reconocedor. */
  oido: string;
  /** Lo que entendió el parser. */
  entendido: unknown;
  /** Lo que él confirmó en la tarjeta. */
  confirmado: unknown;
  corregido: string[] | null;
  /** Cómo quedó la entrega guardada hoy (después de lo que haya corregido en el Detalle). */
  entregaHoy: {
    tienda: string;
    pollos: number;
    piernas: number;
    pechos: number;
    pesoKg: number;
    precioKg: number;
    total: number;
  } | null;
  error: string | null;
}

const hora = (minuto: number) =>
  `${String(Math.floor(minuto / 60)).padStart(2, "0")}:${String(minuto % 60).padStart(2, "0")}`;

const leerJson = (s?: string): unknown => {
  if (!s) return null;
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
};

/** Arma las líneas del registro, de lo más viejo a lo más nuevo. */
export async function lineasRegistro(desdeFecha?: string): Promise<LineaRegistro[]> {
  const dictados = (await db.dictados.toArray())
    .filter((d) => !desdeFecha || d.fecha >= desdeFecha)
    .sort((a, b) => a.creada - b.creada);
  const idsEntrega = dictados.map((d) => d.entregaId).filter((x): x is number => x !== undefined);
  const entregas = new Map((await db.entregas.bulkGet(idsEntrega)).filter(Boolean).map((e) => [e!.id!, e!]));
  const tiendas = new Map((await db.tiendas.toArray()).map((t) => [t.id!, t.nombre]));

  return dictados.map((d) => {
    const e = d.entregaId !== undefined ? entregas.get(d.entregaId) : undefined;
    return {
      id: d.id!,
      fecha: d.fecha,
      hora: hora(d.minuto),
      estado: d.estado,
      entrada: d.entrada ?? null,
      audio: d.audioArchivo ?? null,
      duracionMs: d.duracionMs,
      msConVoz: d.msConVoz ?? null,
      oido: d.transcripcion,
      entendido: leerJson(d.json),
      confirmado: leerJson(d.final),
      corregido: d.corregido ?? null,
      entregaHoy: e
        ? {
            tienda: tiendas.get(e.tiendaId) ?? "(borrada)",
            pollos: e.pollos,
            piernas: e.piernas,
            pechos: e.pechos ?? 0,
            pesoKg: e.peso / 1000,
            precioKg: e.precioKg / 100,
            total: e.totalCalculado / 100,
          }
        : null,
      error: d.error ?? null,
    };
  });
}

/** El registro como JSON Lines: un dictado por línea, fácil de abrir y de pasarle a una IA. */
export async function registroJsonl(desdeFecha?: string): Promise<string> {
  return (await lineasRegistro(desdeFecha)).map((l) => JSON.stringify(l)).join("\n") + "\n";
}

export interface Precision {
  /** Dictados que acabaron en una tarjeta confirmada. */
  confirmados: number;
  /** De esos, cuántos se confirmaron sin tocar nada. */
  sinCorregir: number;
  /** Dictados descartados o sin texto. */
  perdidos: number;
  /** Qué campos se corrigen más, de más a menos. */
  campos: { campo: string; veces: number }[];
}

/** Cómo le va al dictado en los últimos días: lo que se enseña en Ajustes. */
export async function precisionDictado(desdeFecha: string): Promise<Precision> {
  const dictados = await db.dictados.where("fecha").aboveOrEqual(desdeFecha).toArray();
  const confirmados = dictados.filter((d) => d.corregido !== undefined);
  const veces = new Map<string, number>();
  for (const d of confirmados) for (const c of d.corregido!) veces.set(c, (veces.get(c) ?? 0) + 1);
  return {
    confirmados: confirmados.length,
    sinCorregir: confirmados.filter((d) => d.corregido!.length === 0).length,
    perdidos: dictados.filter((d) => d.estado === "descartado" || d.estado === "error").length,
    campos: [...veces.entries()]
      .map(([campo, n]) => ({ campo, veces: n }))
      .sort((a, b) => b.veces - a.veces),
  };
}
