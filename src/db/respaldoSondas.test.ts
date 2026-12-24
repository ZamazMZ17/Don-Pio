import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "./db";
import { generarRespaldo, restaurarRespaldo } from "./respaldo";
import { agregarDeuda, crearTienda, deudaDe } from "./tiendas";
import { cobrarDeudas, registrarEntrega } from "./entregas";
import { cerrarDia, guardarStock } from "./jornada";
import {
  abonarMovimientoPollero,
  borrarPollero,
  crearPollero,
  registrarMovimientoPollero,
  saldoDePollero,
} from "./polleros";

/*
 * Sondas dirigidas sobre el respaldo: «¿y si lo paso a otro teléfono?» y
 * «¿y si restauro uno viejo sobre el mismo teléfono?».
 */

const HOY = "2026-08-22";

beforeEach(async () => {
  await Promise.all(db.tables.map((t) => t.clear()));
});

describe("el respaldo lleva Polleros", () => {
  it("pasar a otro teléfono conserva los polleros, sus compras y lo que se les debe", async () => {
    const p = await crearPollero("Beto");
    const m = await registrarMovimientoPollero(
      { polleroId: p.id!, tipo: "compra", pollos: 10, total: 20000, pagado: 5000 },
      HOY,
    );
    await abonarMovimientoPollero(m, 3000, HOY);
    expect(await saldoDePollero(p.id!)).toEqual({ leDebo: 12000, meDebe: 0 });

    const r = await generarRespaldo();
    await Promise.all(db.tables.map((t) => t.clear())); // otro teléfono, vacío
    await restaurarRespaldo(JSON.parse(JSON.stringify(r)));

    const [nuevo] = await db.polleros.toArray();
    expect(nuevo?.nombre).toBe("Beto");
    expect(await saldoDePollero(nuevo.id!)).toEqual({ leDebo: 12000, meDebe: 0 });
    expect(await db.pagosPollero.count()).toBe(2);
  });

  it("los movimientos de un pollero borrado no se le pegan a otro al restaurar", async () => {
    const viejo = await crearPollero("Lucho");
    await registrarMovimientoPollero({ polleroId: viejo.id!, tipo: "compra", pollos: 4, total: 8000, pagado: 8000 }, HOY);
    expect(await borrarPollero(viejo.id!)).toEqual({ ok: true });
    const r = JSON.parse(JSON.stringify(await generarRespaldo()));

    // Otro teléfono donde el contador ya llegó a ese mismo id con otra persona.
    await Promise.all(db.tables.map((t) => t.clear()));
    await db.polleros.put({ id: viejo.id, nombre: "Beto", nombreNorm: "beto", notas: "", creada: 1, ultimaVez: 1 });
    await restaurarRespaldo(r);

    const movimientos = await db.movimientosPollero.toArray();
    expect(movimientos).toHaveLength(1);
    expect(movimientos[0].polleroId).not.toBe(viejo.id);
    expect((await db.polleros.get(movimientos[0].polleroId))?.nombre).toBe("Pollero borrado");
  });

  it("un respaldo viejo, de antes de Polleros, se sigue pudiendo restaurar", async () => {
    await crearTienda("Rosa");
    const r = (await generarRespaldo()) as unknown as Record<string, unknown>;
    delete r.polleros;
    delete r.movimientosPollero;
    delete r.pagosPollero;
    await Promise.all(db.tables.map((t) => t.clear()));
    await restaurarRespaldo(r);
    expect(await db.tiendas.count()).toBe(1);
  });
});

describe("restaurar un respaldo viejo sobre el mismo teléfono", () => {
  it("no reabre un día que ya se cerró, así que no duplica las deudas", async () => {
    const t = await crearTienda("Chela");
    await guardarStock(HOY, 30, 0);
    await registrarEntrega({ tiendaId: t.id!, pollos: 2, totalDictado: 5000 }, { posicion: 1, minuto: 400 }, { fecha: HOY });

    const antesDeCerrar = await generarRespaldo();
    await cerrarDia(HOY, 0, null);
    expect(await deudaDe(t.id!)).toBe(5000);

    await restaurarRespaldo(JSON.parse(JSON.stringify(antesDeCerrar)));
    expect((await db.jornadas.get(HOY))?.estado).toBe("cerrada");

    // Si se hubiera reabierto, cerrarlo otra vez cargaría la deuda dos veces.
    await cerrarDia(HOY, 0, null);
    expect(await deudaDe(t.id!)).toBe(5000);
  });

  it("no resucita una deuda que se cobró después de sacar el respaldo", async () => {
    const t = await crearTienda("Paty");
    await agregarDeuda(t.id!, 4000, "2026-08-20");
    const viejo = await generarRespaldo();

    await cobrarDeudas(t.id!, 4000, HOY);
    expect(await deudaDe(t.id!)).toBe(0);

    await restaurarRespaldo(JSON.parse(JSON.stringify(viejo)));
    expect(await deudaDe(t.id!)).toBe(0);
  });
});
