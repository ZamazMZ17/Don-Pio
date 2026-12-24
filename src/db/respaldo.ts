import type { Table } from "dexie";
import {
  db,
  type Ajuste,
  type Deuda,
  type Entrega,
  type Gasto,
  type Jornada,
  type MovimientoPollero,
  type Pago,
  type PagoPollero,
  type Pollero,
  type Tienda,
} from "./db";
import { crearTienda } from "./tiendas";
import { crearPollero } from "./polleros";
import { CLAVE_API } from "../voz/ajustes";

/**
 * Todo lo que hace falta para levantar la app en otro teléfono: el
 * directorio, lo repartido, las deudas y los ajustes.
 *
 * **Nunca la API key.** Es de este teléfono y de este usuario — CLAUDE.md §3
 * dice que no sale de aquí salvo hacia el proveedor, y un archivo de respaldo
 * viaja por WhatsApp o correo, que no es "hacia el proveedor".
 *
 * Tampoco los dictados pendientes: son la cola de trabajo de este teléfono,
 * no datos que tenga sentido llevarse, y algunos traen el audio grabado
 * adentro, que pesa mucho para lo que aporta.
 */
export interface Respaldo {
  version: 1;
  creado: string;
  tiendas: Tienda[];
  jornadas: Jornada[];
  entregas: Entrega[];
  pagos: Pago[];
  deudas: Deuda[];
  gastos: Gasto[];
  ajustes: Ajuste[];
  /**
   * Los colegas repartidores y lo que se compra y vende con ellos. Faltaban:
   * pasar a otro teléfono perdía todas las compras y ventas y lo que se les
   * debía. Opcionales para que los respaldos de antes se sigan pudiendo
   * restaurar.
   */
  polleros?: Pollero[];
  movimientosPollero?: MovimientoPollero[];
  pagosPollero?: PagoPollero[];
}

export async function generarRespaldo(): Promise<Respaldo> {
  const [tiendas, jornadas, entregas, pagos, deudas, gastos, ajustes, polleros, movimientosPollero, pagosPollero] =
    await Promise.all([
      db.tiendas.toArray(),
      db.jornadas.toArray(),
      db.entregas.toArray(),
      db.pagos.toArray(),
      db.deudas.toArray(),
      db.gastos.toArray(),
      db.ajustes.toArray(),
      db.polleros.toArray(),
      db.movimientosPollero.toArray(),
      db.pagosPollero.toArray(),
    ]);

  return {
    version: 1,
    creado: new Date().toISOString(),
    tiendas,
    jornadas,
    entregas,
    pagos,
    deudas,
    gastos,
    ajustes: ajustes.filter((a) => a.clave !== CLAVE_API),
    polleros,
    movimientosPollero,
    pagosPollero,
  };
}

function esRespaldo(x: unknown): x is Respaldo {
  if (!x || typeof x !== "object") return false;
  const r = x as Record<string, unknown>;
  // Las siete listas, no solo las tres primeras: un archivo a medio truncar
  // (o tocado a mano) con `tiendas`/`jornadas`/`entregas` bien pero sin, por
  // ejemplo, `pagos`, pasaba este filtro y reventaba a mitad de la
  // transacción con un `TypeError` críptico en vez de este mensaje claro.
  return (
    r.version === 1 &&
    Array.isArray(r.tiendas) &&
    Array.isArray(r.jornadas) &&
    Array.isArray(r.entregas) &&
    Array.isArray(r.pagos) &&
    Array.isArray(r.deudas) &&
    Array.isArray(r.gastos) &&
    Array.isArray(r.ajustes) &&
    (r.polleros === undefined || Array.isArray(r.polleros)) &&
    (r.movimientosPollero === undefined || Array.isArray(r.movimientosPollero)) &&
    (r.pagosPollero === undefined || Array.isArray(r.pagosPollero))
  );
}

/**
 * Guarda una fila del respaldo en su id original si ese id está libre en este
 * teléfono. Si el id ya es de otra fila con una `creada` distinta, la guarda
 * como una fila nueva y devuelve el id que le tocó — así una tienda o entrega
 * ajena nunca pisa una tuya solo porque el contador autoincremental de los dos
 * teléfonos haya llegado por casualidad al mismo número.
 *
 * Si ya es **la misma fila** (misma `creada`, que no cambia nunca), se queda
 * la de este teléfono. Antes se pisaba con la del respaldo, y restaurar uno
 * viejo sobre el mismo teléfono devolvía cada fila a como estaba el día del
 * respaldo: una deuda cobrada después volvía a aparecer como pendiente, una
 * entrega corregida volvía a su cuenta vieja. Lo de este teléfono es lo más
 * reciente que hay de esa fila.
 */
async function ponerOAgregar<T extends { id?: number; creada: number }>(
  tabla: Table<T, number>,
  fila: T,
): Promise<number> {
  const viejo = fila.id;
  const local = viejo !== undefined ? await tabla.get(viejo) : undefined;
  if (local === undefined) return tabla.put(fila);
  if (local.creada === fila.creada) return viejo!;
  const { id: _id, ...resto } = fila;
  return tabla.add(resto as T);
}

/**
 * Restaura un respaldo. No borra lo que ya haya en este teléfono, y cada fila
 * se guarda por su clave — restaurar dos veces el mismo archivo no duplica
 * nada, y restaurar sobre un teléfono con datos propios los mezcla en vez de
 * perderlos, sin que una tienda o entrega ajena pise una tuya por una
 * coincidencia de id (ver `ponerOAgregar`).
 */
export async function restaurarRespaldo(bruto: unknown): Promise<void> {
  if (!esRespaldo(bruto)) {
    throw new Error("Ese archivo no es un respaldo de Don Pio.");
  }
  const datos = bruto;

  await db.transaction(
    "rw",
    [
      db.tiendas,
      db.jornadas,
      db.entregas,
      db.pagos,
      db.deudas,
      db.gastos,
      db.ajustes,
      db.polleros,
      db.movimientosPollero,
      db.pagosPollero,
    ],
    async () => {
      const idsTienda = new Map<number, number>();
      for (const t of datos.tiendas) {
        const nuevo = await ponerOAgregar(db.tiendas, t);
        if (t.id !== undefined) idsTienda.set(t.id, nuevo);
      }

      /*
       * Una entrega o deuda puede apuntar a una tienda que el respaldo no
       * trae: se borró en el celular de origen después de saldar su cuenta
       * (`borrarTienda` no toca su historial, solo la fila de la tienda). Sin
       * remapear ese id también, quedaba en el número crudo del celular de
       * origen — que en este celular puede ser, por casualidad, el id de una
       * tienda real sin ninguna relación, y le pegaría un historial ajeno a
       * un cliente que nada tiene que ver. Se le arma una tienda de
       * reemplazo, una sola por id huérfano, en vez de confiar en ese número.
       */
      const idsHuerfanos = new Set<number>();
      for (const e of datos.entregas) if (!idsTienda.has(e.tiendaId)) idsHuerfanos.add(e.tiendaId);
      for (const p of datos.pagos) if (!idsTienda.has(p.tiendaId)) idsHuerfanos.add(p.tiendaId);
      for (const d of datos.deudas) if (!idsTienda.has(d.tiendaId)) idsHuerfanos.add(d.tiendaId);
      for (const idViejo of idsHuerfanos) {
        const reemplazo = await crearTienda("Tienda borrada");
        idsTienda.set(idViejo, reemplazo.id!);
      }

      const idsEntrega = new Map<number, number>();
      for (const e of datos.entregas) {
        const nuevo = await ponerOAgregar(db.entregas, {
          ...e,
          tiendaId: idsTienda.get(e.tiendaId) ?? e.tiendaId,
        });
        if (e.id !== undefined) idsEntrega.set(e.id, nuevo);
      }

      for (const p of datos.pagos) {
        await ponerOAgregar(db.pagos, {
          ...p,
          tiendaId: idsTienda.get(p.tiendaId) ?? p.tiendaId,
          entregaId: p.entregaId !== null ? (idsEntrega.get(p.entregaId) ?? p.entregaId) : null,
        });
      }

      for (const d of datos.deudas) {
        await ponerOAgregar(db.deudas, {
          ...d,
          tiendaId: idsTienda.get(d.tiendaId) ?? d.tiendaId,
          entregaId: d.entregaId !== null ? (idsEntrega.get(d.entregaId) ?? d.entregaId) : null,
        });
      }

      for (const g of datos.gastos) {
        await ponerOAgregar(db.gastos, g);
      }

      /*
       * Una jornada es una fila por fecha. Si este teléfono ya tiene ese día,
       * se queda el suyo — salvo que el del respaldo esté cerrado y el de
       * aquí no: cerrar es irreversible y ya convirtió lo pendiente en deudas.
       * Antes se pisaba siempre, y restaurar un respaldo sacado antes de
       * cerrar reabría el día; cerrarlo otra vez cargaba las deudas dos veces.
       */
      for (const j of datos.jornadas) {
        const local = await db.jornadas.get(j.fecha);
        if (!local || (j.estado === "cerrada" && local.estado !== "cerrada")) await db.jornadas.put(j);
      }
      await db.ajustes.bulkPut(datos.ajustes);

      // Polleros: mismo cuidado con los ids que con las tiendas.
      const idsPollero = new Map<number, number>();
      for (const p of datos.polleros ?? []) {
        const nuevo = await ponerOAgregar(db.polleros, p);
        if (p.id !== undefined) idsPollero.set(p.id, nuevo);
      }
      // `borrarPollero` deja sus movimientos (cuentan en el stock de esos
      // días): igual que con las tiendas, nunca se confía en el id crudo.
      const polleroHuerfano = new Set<number>();
      for (const m of datos.movimientosPollero ?? []) if (!idsPollero.has(m.polleroId)) polleroHuerfano.add(m.polleroId);
      for (const pg of datos.pagosPollero ?? []) if (!idsPollero.has(pg.polleroId)) polleroHuerfano.add(pg.polleroId);
      for (const idViejo of polleroHuerfano) {
        idsPollero.set(idViejo, (await crearPollero("Pollero borrado")).id!);
      }

      const idsMovimiento = new Map<number, number>();
      for (const m of datos.movimientosPollero ?? []) {
        const nuevo = await ponerOAgregar(db.movimientosPollero, {
          ...m,
          polleroId: idsPollero.get(m.polleroId) ?? m.polleroId,
        });
        if (m.id !== undefined) idsMovimiento.set(m.id, nuevo);
      }
      for (const pg of datos.pagosPollero ?? []) {
        await ponerOAgregar(db.pagosPollero, {
          ...pg,
          polleroId: idsPollero.get(pg.polleroId) ?? pg.polleroId,
          movimientoId: idsMovimiento.get(pg.movimientoId) ?? pg.movimientoId,
        });
      }
    },
  );
}
