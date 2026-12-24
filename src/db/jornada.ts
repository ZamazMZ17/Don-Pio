import { db, type Jornada } from "./db";
import { diaSemana, hoyISO, type DiaISO } from "../lib/fecha";
import { aCobrar, type Centimos } from "../lib/dinero";
import { estadoDe } from "../dominio/calculo";
import { resumenPollerosDe } from "./polleros";

/** Hora de cierre por defecto. Se cambia desde Ajustes. */
export const HORA_CIERRE_DEFECTO = "19:30";

/**
 * Una jornada en blanco, **sin escribirla**.
 *
 * Empieza siempre con stock 0 y sin entregas: cada mañana la lista arranca
 * vacía y se llena con lo que él dicte. No se arrastra nada del día anterior
 * salvo las deudas, que viven en la tienda.
 */
export function jornadaVacia(fecha: DiaISO): Jornada {
  return {
    fecha,
    stockPollos: 0,
    stockPiernas: 0,
    stockPechos: 0,
    horaCierre: HORA_CIERRE_DEFECTO,
    estado: "abierta",
    cajaContada: null,
    cuadro: null,
    creada: Date.now(),
    cerradaEn: null,
  };
}

/**
 * La jornada de un día, **solo lectura**. Si todavía no existe devuelve una en
 * blanco sin guardarla.
 *
 * Que no escriba es lo que permite llamarla desde `useLiveQuery`: Dexie corre
 * esas consultas en una transacción de solo lectura y cualquier escritura las
 * revienta. La fila se crea de verdad cuando él carga el stock o cierra el día.
 */
export async function leerJornada(fecha: DiaISO = hoyISO()): Promise<Jornada> {
  return (await db.jornadas.get(fecha)) ?? jornadaVacia(fecha);
}

export async function guardarStock(
  fecha: DiaISO,
  stockPollos: number,
  stockPiernas: number,
  /** El precio base por kilo del día. Si no se pasa, se conserva el que hubiera. */
  precioBaseKg?: Centimos,
  /**
   * Pechos comprados ya sueltos. Igual que `precioBaseKg`: si no se pasa, se
   * conserva el que hubiera — así el camino de voz, que todavía no dicta
   * pechos, no se los borra sin querer.
   */
  stockPechos?: number,
): Promise<void> {
  const actual = await leerJornada(fecha);
  await db.jornadas.put({
    ...actual,
    stockPollos,
    stockPiernas,
    precioBaseKg: precioBaseKg ?? actual.precioBaseKg,
    stockPechos: stockPechos ?? actual.stockPechos,
  });
}

/**
 * El último precio base que puso, para sugerirlo por defecto: casi siempre es
 * el mismo del día anterior, y así no lo teclea cada mañana.
 */
export async function sugerirPrecioBase(fecha: DiaISO): Promise<Centimos> {
  const previas = await db.jornadas.where("fecha").below(fecha).toArray();
  const conBase = previas
    .filter((j) => (j.precioBaseKg ?? 0) > 0)
    .sort((a, b) => (a.fecha < b.fecha ? 1 : -1));
  return conBase[0]?.precioBaseKg ?? 0;
}

/**
 * Cuánto salió, cuánto queda, cuánto cobró y cuánto falta cobrar: las cuatro
 * cifras del encabezado de Hoy.
 */
export interface ResumenDia {
  stockPollos: number;
  stockPiernas: number;
  stockPechos: number;
  repartidoPollos: number;
  repartidoPiernas: number;
  /** Pechos entregados, sin importar si salieron de partir un pollo o de los comprados sueltos. */
  repartidoPechos: number;
  restantePollos: number;
  restantePiernas: number;
  /** Piernas sueltas por vender, para no repetir la cuenta en cada pantalla que lo necesita. */
  piernasDisponibles: number;
  /**
   * Pechos sueltos por vender: los comprados que aún no entregó, más el
   * reverso del despiece. Si entregó más piernas de las que tenía sueltas,
   * esa diferencia solo pudo salir de partir pollos enteros por la pierna, y
   * cada uno dejó un pecho sin dueño todavía.
   */
  pechosLibres: number;
  /** Comprado hoy a otros repartidores — ya está sumado dentro de "restante". */
  compraPollos: number;
  compraPiernas: number;
  compraPechos: number;
  /** Vendido hoy a otros repartidores — ya está restado dentro de "restante". */
  ventaPollos: number;
  ventaPiernas: number;
  ventaPechos: number;
  /** Lo pagado hoy por comprarle a un pollero: sale de la caja igual que un gasto. */
  pagadoPolleros: Centimos;
  /** Lo cobrado hoy por venderle a un pollero: entra a la caja igual que un cobro. */
  cobradoPolleros: Centimos;
  /** Lo cobrado por las entregas de este día — sin deudas viejas ni polleros. */
  cobrado: Centimos;
  /** Lo cobrado este día por deudas de días anteriores (pagos `deudaAnterior`). */
  cobradoDeuda: Centimos;
  /**
   * La plata que debería haber en el bolsillo al final de este día: todo lo
   * que entró (entregas de hoy, deudas viejas cobradas hoy, ventas a
   * polleros) menos todo lo que salió (gastos, compras a polleros pagadas).
   *
   * Antes el Cierre enseñaba `cobrado - gastos` y nada más: lo que le pagaban
   * de vuelta por deudas viejas —el pan de cada día en Cobranza— y el dinero
   * de los polleros no entraban, así que la app le decía tener menos de lo
   * que de verdad contaba y el cuadre «no cuadraba» sin que nadie hubiera
   * perdido nada. Se lee de los pagos **fechados** (`pagos.fecha`,
   * `pagosPollero.fecha`), no de campos acumulados: un abono de hoy a una
   * deuda de la semana pasada cuenta hoy, que es cuando la plata entró.
   */
  caja: Centimos;
  /** Lo del día que falta, **sin** las deudas viejas. */
  porCobrarDelDia: Centimos;
  descuentos: Centimos;
  /** Lo que gastó hoy y salió de la misma caja. */
  gastos: Centimos;
  tiendas: number;
  entregas: number;
}

export async function resumenDe(fecha: DiaISO): Promise<ResumenDia> {
  const [jornada, entregas, gastos, polleros, pagos] = await Promise.all([
    leerJornada(fecha),
    db.entregas.where("fecha").equals(fecha).toArray(),
    db.gastos.where("fecha").equals(fecha).toArray(),
    resumenPollerosDe(fecha),
    db.pagos.where("fecha").equals(fecha).toArray(),
  ]);
  const cobrado = entregas.reduce((a, e) => a + e.totalCobrado, 0);
  const cobradoDeuda = pagos
    .filter((p) => p.tipo === "deudaAnterior")
    .reduce((a, p) => a + p.monto, 0);
  const totalGastos = gastos.reduce((a, g) => a + g.monto, 0);

  const repartidoPollos = entregas.reduce((a, e) => a + e.pollos, 0);
  const repartidoPiernas = entregas.reduce((a, e) => a + e.piernas, 0);
  const repartidoPechos = entregas.reduce((a, e) => a + (e.pechos ?? 0), 0);

  /*
   * El despiece va en las dos direcciones, y hay una tercera fuente que no
   * rompe nada: los pechos que compró ya sueltos (`stockPechos`), aparte del
   * pollo entero — típico cuando le faltó mercadería y le compró a otro
   * repartidor. Esos se entregan sin tocar el stock de pollos ni sumar una
   * pierna suelta.
   *
   * Solo cuando entrega más pechos de los que compró sueltos, el resto **sí**
   * sale de romper un pollo entero: se descuenta del stock de pollos, y la
   * pierna que sobró entra al montón de piernas por vender — las que compró
   * aparte más las que va sacando en ruta.
   *
   * Si aun así entrega más piernas de las que tiene sueltas, esas de más
   * solo pudieron salir de partir pollos enteros por la pierna: cada una
   * gasta un pollo más y deja un pecho suelto, todavía sin vender.
   *
   * Comprarle a un pollero (db/polleros.ts) engorda el stock exactamente
   * como si hubiera salido con eso de más por la mañana; vendérselo lo
   * adelgaza exactamente como si lo hubiera repartido. Por eso entran a la
   * misma cuenta — `stockXEf`/`repartidoXTotal` — **antes** de que corra la
   * matemática de arriba, y esa matemática no tiene que saber que existen.
   * Los `repartidoX` que devuelve esta función se quedan significando **solo**
   * entregas a clientes — es lo que ya leen Hoy («Has repartido») e
   * informes.ts, y mezclar ahí una venta al por mayor a un colega los haría
   * mentir sobre cuántas entregas hubo.
   */
  const stockPollosEf = jornada.stockPollos + polleros.compraPollos;
  const stockPiernasEf = jornada.stockPiernas + polleros.compraPiernas;
  const stockPechosEf = jornada.stockPechos + polleros.compraPechos;
  const repartidoPollosTotal = repartidoPollos + polleros.ventaPollos;
  const repartidoPiernasTotal = repartidoPiernas + polleros.ventaPiernas;
  const repartidoPechosTotal = repartidoPechos + polleros.ventaPechos;

  const pechosDeRotura = Math.max(0, repartidoPechosTotal - stockPechosEf);
  const piernasDisponibles = stockPiernasEf + pechosDeRotura;
  const roturasPorPierna = Math.max(0, repartidoPiernasTotal - piernasDisponibles);

  return {
    stockPollos: jornada.stockPollos,
    stockPiernas: jornada.stockPiernas,
    stockPechos: jornada.stockPechos,
    repartidoPollos,
    repartidoPiernas,
    repartidoPechos,
    restantePollos: stockPollosEf - repartidoPollosTotal - pechosDeRotura - roturasPorPierna,
    restantePiernas: Math.max(0, piernasDisponibles - repartidoPiernasTotal),
    piernasDisponibles,
    pechosLibres: Math.max(0, stockPechosEf - repartidoPechosTotal) + roturasPorPierna,
    compraPollos: polleros.compraPollos,
    compraPiernas: polleros.compraPiernas,
    compraPechos: polleros.compraPechos,
    ventaPollos: polleros.ventaPollos,
    ventaPiernas: polleros.ventaPiernas,
    ventaPechos: polleros.ventaPechos,
    pagadoPolleros: polleros.pagadoHoy,
    cobradoPolleros: polleros.cobradoHoy,
    cobrado,
    cobradoDeuda,
    caja: cobrado + cobradoDeuda + polleros.cobradoHoy - polleros.pagadoHoy - totalGastos,
    // Solo mientras el día está abierto. Al cerrarlo, lo que faltaba se
    // convirtió en deuda de la tienda; seguir contándolo aquí lo sumaría dos
    // veces y le enseñaría un «por cobrar» inflado.
    porCobrarDelDia:
      jornada.estado === "cerrada"
        ? 0
        : entregas.reduce(
            (a, e) => a + Math.max(0, e.totalCalculado - e.totalCobrado - e.descuentoRedondeo),
            0,
          ),
    descuentos: entregas.reduce((a, e) => a + e.descuentoRedondeo, 0),
    gastos: totalGastos,
    tiendas: new Set(entregas.map((e) => e.tiendaId)).size,
    entregas: entregas.length,
  };
}

/**
 * Cierra el día. Lo que quedó sin cobrar **pasa a deuda de cada tienda**, que
 * es lo que hace que al día siguiente aparezca en Cobranza junto a lo nuevo.
 *
 * Es la única operación que no se puede deshacer desde la interfaz, así que la
 * pantalla pregunta antes.
 */
export async function cerrarDia(
  fecha: DiaISO,
  cajaContada: Centimos | null,
  cuadro: boolean | null,
): Promise<void> {
  await db.transaction("rw", db.jornadas, db.entregas, db.deudas, async () => {
    // Puede que no exista todavía: se cierra igual, con el stock en cero.
    const jornada = (await db.jornadas.get(fecha)) ?? jornadaVacia(fecha);
    // Cerrar dos veces duplicaría todas las deudas del día, y el repartidor
    // vería a sus clientes debiendo el doble sin haber hecho nada.
    if (jornada.estado === "cerrada") return;

    const entregas = await db.entregas.where("fecha").equals(fecha).toArray();
    const ahora = Date.now();

    for (const e of entregas) {
      const saldo = e.totalCalculado - e.totalCobrado - e.descuentoRedondeo;
      if (saldo <= 0) continue;

      /*
       * Un resto por debajo de la moneda más chica no es una deuda: **no hay
       * con qué pagarlo**. Dejarlo como deuda lo volvía una migaja perpetua
       * —«Debe S/ 0.05», y en Cobranza «A cobrar S/ 0.00»— que reaparecía
       * cada día y no había forma de saldar por más que cobrara. Es el
       * redondeo a favor del cliente que el modelo ya da por perdonado
       * (§7), así que se registra como descuento, que es lo que de hecho es.
       */
      if (aCobrar(saldo) === 0) {
        const perdonado = e.descuentoRedondeo + saldo;
        await db.entregas.update(e.id!, {
          descuentoRedondeo: perdonado,
          estadoPago: estadoDe(e.totalCalculado, e.totalCobrado + perdonado),
        });
        continue;
      }

      await db.deudas.add({
        tiendaId: e.tiendaId,
        entregaId: e.id ?? null,
        fechaOrigen: fecha,
        monto: saldo,
        saldado: 0,
        cerrada: 0,
        creada: ahora,
      });
    }

    await db.jornadas.put({
      ...jornada,
      estado: "cerrada",
      cajaContada,
      cuadro: cuadro === null ? null : cuadro ? 1 : 0,
      cerradaEn: ahora,
    });
  });
}

/**
 * Cierra solos los días que quedaron abiertos.
 *
 * Si él no cierra la jornada —y en la calle se olvida—, lo que quedó sin cobrar
 * nunca pasa a deuda y al día siguiente no aparece en Cobranza: la plata se
 * vuelve invisible. Esto se ejecuta al abrir la app y cierra todo día anterior
 * a hoy que siga abierto, incluidos los que ni siquiera tienen fila de jornada
 * porque ese día no llegó a cargar stock.
 *
 * No toca el día de hoy: ese lo cierra él cuando cuadra la caja.
 */
export async function cerrarDiasPasados(hoy: DiaISO = hoyISO()): Promise<number> {
  // Solo las fechas, por índice: corre cada vez que se abre la app, y leer
  // todas las entregas de la historia para eso era lo más caro del arranque.
  const [jornadas, fechasConEntregas] = await Promise.all([
    db.jornadas.toArray(),
    db.entregas.where("fecha").below(hoy).uniqueKeys(),
  ]);

  const pendientes = new Set<DiaISO>();
  for (const j of jornadas) if (j.fecha < hoy && j.estado === "abierta") pendientes.add(j.fecha);
  // Días con entregas pero sin jornada: también hay que cerrarlos.
  const cerradas = new Set(jornadas.filter((j) => j.estado === "cerrada").map((j) => j.fecha));
  for (const f of fechasConEntregas as DiaISO[]) if (!cerradas.has(f)) pendientes.add(f);

  for (const fecha of pendientes) {
    // Sin caja contada: no la contó, y apuntar un número inventado sería peor.
    await cerrarDia(fecha, null, null);
  }
  return pendientes.size;
}

/**
 * Cierra las deudas que ya no se pueden cobrar con monedas.
 *
 * `cerrarDia()` ya no las crea, pero las que nacieron antes del arreglo se
 * quedaron colgadas: «Debe S/ 0.05 del jueves» con un «Cobrar aquí» que no
 * hace nada, porque `aCobrar(5)` es 0 y cobrar cero no mueve nada. Se
 * barren al abrir la app, junto con los días que quedaron sin cerrar.
 *
 * El umbral mira el **saldo entero de la tienda**, no cada deuda suelta:
 * tres migajas de 4 céntimos sí suman una moneda, y esa sí se cobra — así que
 * esas se dejan en paz.
 */
export async function limpiarMigajas(): Promise<number> {
  const abiertas = await db.deudas.where("cerrada").equals(0).toArray();

  const porTienda = new Map<number, typeof abiertas>();
  for (const d of abiertas) {
    const suyas = porTienda.get(d.tiendaId) ?? [];
    suyas.push(d);
    porTienda.set(d.tiendaId, suyas);
  }

  let cerradas = 0;
  for (const suyas of porTienda.values()) {
    const saldo = suyas.reduce((a, d) => a + (d.monto - d.saldado), 0);
    if (aCobrar(Math.max(0, saldo)) > 0) continue;
    for (const d of suyas) {
      await db.deudas.update(d.id!, { cerrada: 1 });
      cerradas += 1;
    }
  }
  return cerradas;
}

/**
 * Cuánto suele cargar un día como este. Es una recomendación, no una orden:
 * promedia lo repartido los mismos días de semana y avisa de lo que sobró.
 */
export interface Sugerencia {
  pollos: number;
  piernas: number;
  /** El texto que se muestra bajo los contadores. "" si no hay historia. */
  texto: string;
}

export async function sugerirStock(fecha: DiaISO): Promise<Sugerencia> {
  const dow = diaSemana(fecha);
  const cerradas = await db.jornadas.where("estado").equals("cerrada").toArray();
  const mismos = cerradas
    .filter((j) => diaSemana(j.fecha) === dow && j.fecha < fecha)
    .sort((a, b) => (a.fecha < b.fecha ? 1 : -1))
    .slice(0, 4);

  if (mismos.length === 0) return { pollos: 0, piernas: 0, texto: "" };

  const repartos = await Promise.all(mismos.map((j) => resumenDe(j.fecha)));
  const media = (xs: number[]) => Math.round(xs.reduce((a, b) => a + b, 0) / xs.length);

  const pollos = media(repartos.map((r) => r.repartidoPollos));
  const piernas = media(repartos.map((r) => r.repartidoPiernas));
  const sobraron = repartos[0].restantePollos;

  const nombreDia = ["domingos", "lunes", "martes", "miércoles", "jueves", "viernes", "sábados"][
    dow
  ];
  const cola =
    sobraron > 0
      ? ` El ${nombreDia.replace(/s$/, "")} pasado te sobraron ${sobraron}.`
      : sobraron < 0
        ? ` El ${nombreDia.replace(/s$/, "")} pasado te faltaron ${-sobraron}.`
        : "";

  return {
    pollos,
    piernas,
    texto: `Los ${nombreDia} repartes ~${pollos} pollos.${cola}`,
  };
}

/** Reexporta lo que las pantallas necesitan sin importar de dos sitios. */
export { estadoDe };
