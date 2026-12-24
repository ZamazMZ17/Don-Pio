import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../db/db";
import { registrarEntrega } from "../db/entregas";
import { crearTienda } from "../db/tiendas";
import { hoyISO } from "../lib/fecha";
import { intencionVacia, type Intencion } from "./intencion";
import { interpretarYa } from "./interpretar";
import {
  camposCorregidos,
  guardarDictadoFallido,
  guardarResultadoDictado,
  lineasRegistro,
  precisionDictado,
  registroJsonl,
} from "./registroDictados";

const entrega = (cambios: Partial<Intencion> = {}): Intencion => ({
  ...intencionVacia(),
  intencion: "nueva_entrega",
  cliente: "Rosa",
  pollos: 5,
  tandasKg: [12.4],
  precioPorKg: 9.5,
  ...cambios,
});

beforeEach(async () => {
  await Promise.all(db.tables.map((t) => t.clear()));
});

describe("camposCorregidos", () => {
  it("nada cambió: lista vacía", () => {
    expect(camposCorregidos(entrega(), entrega(), false)).toEqual([]);
  });

  it("detecta cada campo cambiado, y el cliente cuando eligió otra tienda", () => {
    const final = entrega({ pollos: 15, precioPorKg: 9.8, tandasKg: [12.4, 3.1] });
    expect(camposCorregidos(entrega(), final, true).sort()).toEqual(
      ["peso", "pollos", "precio", "tienda"].sort(),
    );
  });

  it("el peso dictado como tandas o como total es el mismo peso", () => {
    const final = entrega({ tandasKg: [], pesoTotalKg: 12.4 });
    expect(camposCorregidos(entrega(), final, false)).toEqual([]);
  });

  it("en un pago solo mira el monto", () => {
    const pago = (monto: number) => ({ ...intencionVacia(), intencion: "registrar_pago" as const, monto });
    expect(camposCorregidos(pago(50), pago(50), false)).toEqual([]);
    expect(camposCorregidos(pago(50), pago(80), false)).toEqual(["monto"]);
  });
});

describe("el registro de dictados", () => {
  it("junta lo oído, lo entendido, lo confirmado y cómo quedó la entrega", async () => {
    const t = await crearTienda("Rosa");
    const r = await interpretarYa("rosa cinco pollos doce cuatro a nueve cincuenta", {
      archivo: "dictado-1.m4a",
      duracionMs: 4200,
      msConVoz: 2100,
    }, "voz");
    const id = await registrarEntrega(
      { tiendaId: t.id!, pollos: 15, tandas: [12400], precioKg: 950 },
      { posicion: 1, minuto: 400 },
    );
    await db.dictados.update(r.dictadoId, { entregaId: id });
    await guardarResultadoDictado(r.dictadoId, entrega({ pollos: 15 }), ["pollos"]);

    const [l] = await lineasRegistro();
    expect(l.oido).toBe("rosa cinco pollos doce cuatro a nueve cincuenta");
    expect(l.entrada).toBe("voz");
    expect(l.audio).toBe("dictado-1.m4a");
    expect(l.corregido).toEqual(["pollos"]);
    expect((l.confirmado as Intencion).pollos).toBe(15);
    expect(l.entregaHoy).toMatchObject({ tienda: "Rosa", pollos: 15, pesoKg: 12.4, precioKg: 9.5 });

    // JSON Lines: una línea por dictado, cada una JSON válido.
    const jsonl = await registroJsonl();
    expect(jsonl.trim().split("\n")).toHaveLength(1);
    expect(() => JSON.parse(jsonl.trim())).not.toThrow();
  });

  it("guarda también los dictados que fallaron, con su audio", async () => {
    await guardarDictadoFallido({ archivo: "dictado-2.m4a", msConVoz: 3000 }, "no se reconoció nada", "2026-08-22", 420);
    const [l] = await lineasRegistro();
    expect(l.estado).toBe("error");
    expect(l.audio).toBe("dictado-2.m4a");
    expect(l.error).toBe("no se reconoció nada");
  });
});

describe("precisionDictado", () => {
  it("cuenta confirmados, aciertos y los campos que más se corrigen", async () => {
    const a = await interpretarYa("rosa cinco pollos");
    const b = await interpretarYa("elsa tres pollos");
    const c = await interpretarYa("olga dos pollos");
    await guardarResultadoDictado(a.dictadoId, entrega(), []);
    await guardarResultadoDictado(b.dictadoId, entrega(), ["peso", "precio"]);
    await guardarResultadoDictado(c.dictadoId, entrega(), ["peso"]);
    await guardarDictadoFallido({ archivo: "x.m4a" }, "corte", hoyISO(), 1);

    const p = await precisionDictado("2000-01-01");
    expect(p.confirmados).toBe(3);
    expect(p.sinCorregir).toBe(1);
    expect(p.perdidos).toBe(1);
    expect(p.campos[0]).toEqual({ campo: "peso", veces: 2 });
  });
});
