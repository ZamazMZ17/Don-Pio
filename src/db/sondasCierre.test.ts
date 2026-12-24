import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "./db";
import { entregasSinPrecio, fijarTotal, registrarEntrega } from "./entregas";
import { cerrarDia, guardarStock } from "./jornada";
import { crearTienda, deudaDe } from "./tiendas";

const HOY = "2026-08-22";
const MANANA = "2026-08-23";

beforeEach(async () => {
  await Promise.all(db.tables.map((t) => t.clear()));
});

describe("una entrega sin precio al cerrar el día", () => {
  it("no desaparece: queda a la vista y, al ponerle el total, se vuelve deuda", async () => {
    const t = await crearTienda("Confianza");
    await guardarStock(HOY, 30, 0);
    const id = await registrarEntrega(
      { tiendaId: t.id!, pollos: 3, sinPesar: true },
      { posicion: 1, minuto: 400 },
      { fecha: HOY },
    );
    await cerrarDia(HOY, 0, null);
    expect(await deudaDe(t.id!)).toBe(0);

    const sueltas = await entregasSinPrecio(MANANA);
    expect(sueltas.map((s) => s.tienda?.nombre)).toEqual(["Confianza"]);

    await fijarTotal(id, 4500);
    expect(await deudaDe(t.id!)).toBe(4500);
    expect(await entregasSinPrecio(MANANA)).toEqual([]);
  });

  it("las de hoy (día abierto) no salen: esas ya están en Cobranza", async () => {
    const t = await crearTienda("Rosa");
    await registrarEntrega({ tiendaId: t.id!, pollos: 2, sinPesar: true }, { posicion: 1, minuto: 400 }, { fecha: MANANA });
    expect(await entregasSinPrecio(MANANA)).toEqual([]);
  });
});
