import { useEffect, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { History, Pencil, Trash2 } from "lucide-react";
import { db } from "../db/db";
import {
  agregarTanda as agregarTandaDB,
  borrarEntrega,
  cobrarDeudas,
  cobrarEntrega,
  cobrosDe,
  deshacerCobro,
  editarEntrega,
  fijarPeso,
  fijarTotal,
} from "../db/entregas";
import { actualizarTienda, deudaDetalle } from "../db/tiendas";
import { aCentimos, aCobrar, aGramos, kg, money } from "../lib/dinero";
import { diaCorto, hoyISO } from "../lib/fecha";
import { avisoGuardado } from "../lib/aviso";
import { BotonPrincipal, Cabecera, Contador, Fila, S } from "../ui/base";

/** Un número que se escribe y se guarda al salir del campo. */
function CampoNumero({
  valor,
  sufijo,
  onGuardar,
}: {
  valor: string;
  sufijo: string;
  onGuardar: (n: number) => void;
}) {
  return (
    <span style={{ display: "flex", alignItems: "baseline", gap: 6, flex: "none" }}>
      <input
        // `key` para que el campo se refresque cuando el valor cambia por otro
        // camino (al agregar una tanda, por ejemplo).
        key={valor}
        defaultValue={valor}
        inputMode="decimal"
        placeholder="0.00"
        onFocus={(ev) => ev.currentTarget.select()}
        onBlur={(ev) => {
          const n = Number(ev.target.value.replace(",", "."));
          if (Number.isFinite(n) && n >= 0) onGuardar(n);
        }}
        style={{
          width: 108,
          height: 46,
          textAlign: "right",
          borderRadius: "var(--radio-sm)",
          border: "none",
          background: "var(--hundido)",
          padding: "0 10px",
          fontSize: 22,
          fontWeight: 700,
        }}
      />
      <span style={{ fontSize: 16, color: "var(--texto-3)" }}>{sufijo}</span>
    </span>
  );
}

/**
 * El detalle de una entrega. Todo editable, que es para lo que existe: cuando
 * piden más, cuando hay merma, o cuando el peso se dictó mal.
 */
export function Detalle({
  entregaId,
  volver,
  verFicha,
}: {
  entregaId: number;
  volver: () => void;
  /**
   * Abre la ficha del cliente. Se pregunta «¿a cómo le vengo cobrando?»
   * justo aquí, corrigiendo un precio — no dando un rodeo por el directorio.
   */
  verFicha: (tiendaId: number) => void;
}) {
  const [nuevaTanda, setNuevaTanda] = useState("");
  const [renombrando, setRenombrando] = useState(false);
  const [nombreEdit, setNombreEdit] = useState("");
  /** Un solo toque no puede borrar una entrega — a veces ya tiene plata cobrada. */
  const [borrando, setBorrando] = useState(false);
  /** Qué cobro está esperando confirmación para deshacerse. */
  const [deshaciendo, setDeshaciendo] = useState<number | null>(null);

  useEffect(() => {
    if (!borrando) return;
    const id = setTimeout(() => setBorrando(false), 8000);
    return () => clearTimeout(id);
  }, [borrando]);

  // Si lo dejó a medias, la confirmación no se queda armada esperando un
  // toque suelto — igual que en Cobranza.
  useEffect(() => {
    if (deshaciendo === null) return;
    const id = setTimeout(() => setDeshaciendo(null), 8000);
    return () => clearTimeout(id);
  }, [deshaciendo]);

  const datos = useLiveQuery(async () => {
    const entrega = await db.entregas.get(entregaId);
    if (!entrega) return null;
    const hoy = hoyISO();
    const [tienda, deuda, cobrosDelDia, cobrosDeHoy, jornada] = await Promise.all([
      db.tiendas.get(entrega.tiendaId),
      deudaDetalle(entrega.tiendaId),
      // Lo que le cobró ese día, para poder deshacer uno mal tecleado.
      cobrosDe(entrega.tiendaId, entrega.fecha),
      // Abierta desde un día viejo del Historial: lo que se le cobró **hoy** a
      // la deuda que nació de esta entrega va fechado hoy (cuando entró la
      // plata), así que no sale en «ese día» — sin esto no habría desde dónde
      // deshacerlo.
      entrega.fecha === hoy ? Promise.resolve([]) : cobrosDe(entrega.tiendaId, hoy),
      db.jornadas.get(entrega.fecha),
    ]);
    const cobros = [
      ...cobrosDelDia,
      ...cobrosDeHoy.filter((c) => c.pagos.some((p) => p.entregaId === entrega.id)),
    ].sort((a, b) => b.creada - a.creada);
    return { entrega, tienda, deuda, cobros, cerrada: jornada?.estado === "cerrada" };
  }, [entregaId]);

  if (datos === undefined) return null;
  if (datos === null) {
    volver();
    return null;
  }

  const { entrega: e, tienda, deuda, cobros, cerrada } = datos;
  const cobrado = e.totalCobrado + e.descuentoRedondeo;
  const saldo = Math.max(0, e.totalCalculado - cobrado);

  const cambiarTandas = (tandas: number[]) => void editarEntrega(entregaId, { tandas });

  const guardarNombre = () => {
    const nombre = nombreEdit.trim();
    if (!tienda || !nombre || nombre === tienda.nombre) return;
    void actualizarTienda(tienda.id!, { nombre }).then(() => {
      avisoGuardado();
      setRenombrando(false);
    });
  };

  const agregarTanda = () => {
    const n = Number(nuevaTanda.replace(",", "."));
    if (!Number.isFinite(n) || n <= 0) return;
    // La función de la base se encarga de que, si había un peso de una sola
    // pesada, ese peso quede como primera tanda en vez de perderse.
    void agregarTandaDB(entregaId, aGramos(n));
    setNuevaTanda("");
  };

  return (
    <div style={{ flex: 1, display: "flex", flexDirection: "column", minHeight: 0 }}>
      <Cabecera
        titulo={tienda?.nombre ?? "Entrega"}
        volver={volver}
        derecha={
          tienda && (
            <div style={{ display: "flex", gap: 2, flex: "none", margin: "0 -6px" }}>
              {/*
                Su historial, a un toque desde aquí: «¿a cómo le vengo
                cobrando?» y «¿cuántas veces me ha quedado debiendo?» se
                preguntan justo mientras se corrige su cuenta, no dando un
                rodeo por el directorio.
              */}
              <button
                aria-label="Ver su historial"
                onClick={() => verFicha(tienda.id!)}
                style={{ ...S.iconoCabecera, color: "var(--acento-claro)" }}
              >
                <History size={22} />
              </button>
              <button
                aria-label="Editar nombre"
                onClick={() => {
                  setNombreEdit(tienda.nombre);
                  setRenombrando((v) => !v);
                }}
                style={{ ...S.iconoCabecera, color: "var(--texto-3)" }}
              >
                <Pencil size={20} />
              </button>
            </div>
          )
        }
      />

      <div
        className="scroll"
        style={{
          flex: 1,
          // Sin barra de pestañas (que ya trae su propio --seguro-abajo), una
          // entrega corta que no llega a hacer scroll deja el botón de abajo
          // pegado al borde, donde la barra de gestos de Android puede
          // taparlo o robarle el toque.
          padding: "0 18px calc(40px + var(--seguro-abajo))",
          display: "flex",
          flexDirection: "column",
          gap: 12,
        }}
      >
        {renombrando && tienda && (
          <div
            style={{
              ...S.tarjeta,
              padding: 16,
              display: "flex",
              gap: 8,
              animation: "dppop .2s var(--resorte)",
            }}
          >
            <input
              autoFocus
              value={nombreEdit}
              onChange={(ev) => setNombreEdit(ev.target.value)}
              onKeyDown={(ev) => ev.key === "Enter" && guardarNombre()}
              placeholder="Nombre de la tienda"
              style={{
                flex: 1,
                minWidth: 0,
                height: 54,
                borderRadius: "var(--radio)",
                border: "none",
                background: "var(--hundido)",
                padding: "0 14px",
                fontSize: 17,
              }}
            />
            <button
              onClick={guardarNombre}
              className="toque"
              disabled={!nombreEdit.trim() || nombreEdit.trim() === tienda.nombre}
              style={{
                flex: "none",
                width: 96,
                height: 54,
                borderRadius: "var(--radio-pill)",
                background: "var(--acento-solido)",
                color: "var(--sobre-solido)",
                fontSize: 16,
                fontWeight: 600,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                opacity: nombreEdit.trim() && nombreEdit.trim() !== tienda.nombre ? 1 : 0.45,
              }}
            >
              Guardar
            </button>
          </div>
        )}

        {/*
          Lo que se enseña —y se ofrece cobrar— es lo que de verdad se puede
          cobrar con monedas. Una deuda que redondea a 0 no se lista: tocar
          «Cobrar aquí» con S/ 0.05 no hacía nada (cobrar cero no mueve nada)
          y la migaja se quedaba ahí para siempre. `limpiarMigajas()` las
          cierra al abrir la app; esto es la otra mitad del mismo arreglo.
        */}
        {aCobrar(deuda.monto) > 0 && (
          <button
            className="toque"
            onClick={() => {
              // Solo la deuda, fechada hoy, perdonando solo los céntimos que
              // ninguna moneda cubre (ver `cobrarDeudas`). Con `registrarCobro`
              // + redondeo se perdonaba de paso lo de hoy sin cobrar.
              void cobrarDeudas(e.tiendaId, aCobrar(deuda.monto)).then(() => avisoGuardado());
            }}
            style={{
              background: "var(--acento-900)",
              borderRadius: "var(--radio)",
              padding: "14px 16px",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              width: "100%",
              gap: 12,
            }}
          >
            <div style={{ fontSize: 16, color: "var(--ambar)" }}>
              Debe {money(aCobrar(deuda.monto))}
              {deuda.desde && ` del ${diaCorto(deuda.desde).toLowerCase()}`}
            </div>
            <div style={{ fontSize: 15, fontWeight: 600, color: "var(--acento-300)", flex: "none" }}>
              Cobrar aquí
            </div>
          </button>
        )}

        {/* Cantidad */}
        <div style={{ ...S.tarjeta, padding: 16 }}>
          <div style={{ ...S.rotulo, marginBottom: 12 }}>Cantidad</div>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              marginBottom: 12,
            }}
          >
            <div style={{ fontSize: 18 }}>Pollos</div>
            <Contador
              valor={e.pollos}
              onCambio={(pollos) => void editarEntrega(entregaId, { pollos })}
            />
          </div>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              marginBottom: 12,
            }}
          >
            <div style={{ fontSize: 18, color: "var(--texto-2)" }}>Piernas</div>
            <Contador
              valor={e.piernas}
              onCambio={(piernas) => void editarEntrega(entregaId, { piernas })}
              apagado={e.piernas === 0}
            />
          </div>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 18, color: "var(--texto-2)" }}>Pechos</div>
              <div style={{ fontSize: 13, color: "var(--texto-4)", marginTop: 2 }}>
                De pollos partidos
              </div>
            </div>
            <Contador
              valor={e.pechos ?? 0}
              onCambio={(pechos) => void editarEntrega(entregaId, { pechos })}
              apagado={!e.pechos}
            />
          </div>
        </div>

        {/* Tandas de peso */}
        {!e.sinPesar && (
          <div style={{ ...S.tarjeta, padding: 16 }}>
            <div style={{ ...S.rotulo, marginBottom: 12 }}>Tandas de peso</div>

            {e.tandas.map((t, i) => (
              <div
                key={i}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  padding: "11px 0",
                  borderBottom: "1px solid var(--linea)",
                }}
              >
                <span style={{ fontSize: 16, color: "var(--texto-2)" }}>
                  {["Primera", "Segunda", "Tercera", "Cuarta"][i] ?? `Tanda ${i + 1}`} tanda
                </span>
                <span style={{ display: "flex", alignItems: "center", gap: 14 }}>
                  <span style={{ fontSize: 20, fontWeight: 600 }}>{kg(t)}</span>
                  <button
                    aria-label="Quitar tanda"
                    onClick={() => cambiarTandas(e.tandas.filter((_, j) => j !== i))}
                    className="toque"
                    style={{
                      color: "var(--texto-4)",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      minWidth: 48,
                      minHeight: 48,
                      margin: "-12px -12px -12px 0",
                    }}
                  >
                    <Trash2 size={18} />
                  </button>
                </span>
              </div>
            ))}

            <div style={{ display: "flex", gap: 10, padding: "12px 0 4px" }}>
              <input
                value={nuevaTanda}
                onChange={(ev) => setNuevaTanda(ev.target.value)}
                onKeyDown={(ev) => ev.key === "Enter" && agregarTanda()}
                inputMode="decimal"
                placeholder="Otra pesada"
                style={{
                  flex: 1,
                  // Sin esto el campo no encoge por debajo de su texto y
                  // empujaba el botón «Agregar» fuera de la pantalla.
                  minWidth: 0,
                  height: 52,
                  borderRadius: "var(--radio)",
                  border: "none",
                  background: "var(--hundido)",
                  padding: "0 14px",
                  fontSize: 17,
                }}
              />
              <button
                onClick={agregarTanda}
                className="toque"
                style={{
                  flex: "none",
                  width: 92,
                  height: 52,
                  borderRadius: "var(--radio-pill)",
                  background: "var(--acento-solido)",
                  color: "var(--sobre-solido)",
                  fontSize: 16,
                  fontWeight: 600,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                Agregar
              </button>
            </div>

            {/*
              Con una sola pesada —que es lo más frecuente— el peso se escribe
              aquí directamente. Obligar a borrar la tanda y crear otra para
              corregir un peso es dar tres vueltas para nada.
            */}
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: 12,
                paddingTop: 13,
              }}
            >
              <span style={{ fontSize: 16, color: "var(--texto-2)" }}>Peso total</span>
              {e.tandas.length > 1 ? (
                <span style={{ fontSize: 24, fontWeight: 700 }}>{kg(e.peso)}</span>
              ) : (
                <CampoNumero
                  valor={e.peso > 0 ? (e.peso / 1000).toFixed(2) : ""}
                  sufijo="kg"
                  onGuardar={(n) => void fijarPeso(entregaId, aGramos(n))}
                />
              )}
            </div>

            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                paddingTop: 12,
                marginTop: 12,
                borderTop: "1px solid var(--borde)",
              }}
            >
              <span style={{ fontSize: 16, color: "var(--texto-2)" }}>Precio por kilo</span>
              <input
                defaultValue={(e.precioKg / 100).toFixed(2)}
                inputMode="decimal"
                onFocus={(ev) => ev.currentTarget.select()}
                onBlur={(ev) => {
                  const n = Number(ev.target.value.replace(",", "."));
                  if (Number.isFinite(n) && n > 0) {
                    void editarEntrega(entregaId, { precioKg: aCentimos(n) });
                  }
                }}
                style={{
                  width: 110,
                  height: 44,
                  textAlign: "right",
                  borderRadius: "var(--radio-sm)",
                  border: "none",
                  background: "var(--hundido)",
                  padding: "0 12px",
                  fontSize: 20,
                  fontWeight: 600,
                }}
              />
            </div>
          </div>
        )}

        {/* Total y pago */}
        <div style={{ ...S.tarjeta, padding: "18px 16px" }}>
          <div
            style={{
              display: "flex",
              alignItems: "baseline",
              justifyContent: "space-between",
              marginBottom: 16,
            }}
          >
            <span style={{ ...S.rotulo, fontSize: 13 }}>Total</span>
            {/* Editable: a veces lo que él sabe es el total, no el precio. */}
            <input
              key={e.totalCalculado}
              defaultValue={(e.totalCalculado / 100).toFixed(2)}
              inputMode="decimal"
              aria-label="Total"
              onFocus={(ev) => ev.currentTarget.select()}
              onBlur={(ev) => {
                const n = Number(ev.target.value.replace(",", "."));
                if (Number.isFinite(n) && n >= 0) void fijarTotal(entregaId, aCentimos(n));
              }}
              style={{
                width: 190,
                textAlign: "right",
                fontSize: 38,
                fontWeight: 700,
                lineHeight: 1.1,
                background: "none",
                border: "none",
                borderBottom: "1.5px dashed var(--borde)",
                padding: "2px 0",
                outline: "none",
              }}
            />
          </div>
          <Fila label="Cobrado" valor={money(e.totalCobrado)} color="var(--verde)" />
          <Fila
            label="Saldo"
            valor={money(saldo)}
            color={saldo > 0 ? "var(--rojo)" : "var(--texto-4)"}
          />
          <Fila
            label="Redondeo a su favor"
            valor={money(e.descuentoRedondeo)}
            color={e.descuentoRedondeo > 0 ? "var(--acento-claro)" : "var(--texto-4)"}
          />

          {/*
            Cobrar esta entrega ahí mismo. Hace falta cuando pasa dos veces
            por la misma tienda el mismo día: la primera ya se cobró y esta
            todavía no, y sin este botón la única forma de cobrarla era
            Cobranza, que junta todo lo del día en una sola cuenta.
          */}
          {/* En un día ya cerrado lo que falta ya no es de la entrega: pasó a
              deuda de la tienda, y se cobra con el «Cobrar aquí» de arriba. */}
          {saldo > 0 && !cerrada && (
            <button
              className="toque"
              onClick={() => {
                void cobrarEntrega(entregaId, saldo).then(() => {
                  avisoGuardado();
                });
              }}
              style={{
                marginTop: 14,
                height: 54,
                width: "100%",
                borderRadius: "var(--radio-pill)",
                background: "var(--acento-solido)",
                boxShadow: "var(--sombra-sm)",
                color: "var(--sobre-solido)",
                fontSize: 16,
                fontWeight: 600,
              }}
            >
              Cobrar {money(saldo)}
            </button>
          )}

          {/*
            Lo que le cobró ese día, para poder deshacer uno mal tecleado —un
            100 donde iban 10—. Antes no había forma: el cliente aparecía al
            día, la caja del cierre no cuadraba, y lo único que quedaba era
            inventarle una deuda a mano para compensar.

            Confirmación de dos toques, como al borrar la entrega: deshacer un
            cobro mueve plata de verdad.
          */}
          {cobros.length > 0 && (
            <div style={{ marginTop: 16, borderTop: "1px solid var(--linea)", paddingTop: 12 }}>
              <div style={{ ...S.rotulo, fontSize: 13, marginBottom: 8 }}>
                Cobros de ese día
              </div>
              {cobros.map((c) => (
                <div
                  key={c.creada}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 10,
                    minHeight: 52,
                  }}
                >
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 20, fontWeight: 700 }}>{money(c.monto)}</div>
                    {c.aDeuda > 0 && (
                      <div style={{ fontSize: 14, color: "var(--ambar)" }}>
                        {money(c.aDeuda)} fue a deuda de antes
                      </div>
                    )}
                  </div>
                  {deshaciendo === c.creada ? (
                    <>
                      <button
                        className="toque"
                        onClick={() => {
                          void deshacerCobro(e.tiendaId, c.creada).then(() => {
                            setDeshaciendo(null);
                            avisoGuardado();
                          });
                        }}
                        style={{
                          minHeight: 44,
                          padding: "0 14px",
                          borderRadius: "var(--radio-pill)",
                          background: "var(--rojo-solido)",
                          color: "var(--sobre-solido)",
                          fontSize: 15,
                          fontWeight: 600,
                          flex: "none",
                        }}
                      >
                        Sí, deshacer
                      </button>
                      <button
                        className="toque"
                        onClick={() => setDeshaciendo(null)}
                        style={{
                          minHeight: 44,
                          padding: "0 12px",
                          borderRadius: "var(--radio-pill)",
                          color: "var(--texto-3)",
                          fontSize: 15,
                          flex: "none",
                        }}
                      >
                        No
                      </button>
                    </>
                  ) : (
                    <button
                      onClick={() => setDeshaciendo(c.creada)}
                      className="toque"
                      style={{
                        minHeight: 44,
                        padding: "0 14px",
                        borderRadius: "var(--radio-pill)",
                        background: "var(--hundido)",
                        color: "var(--texto-3)",
                        fontSize: 15,
                        flex: "none",
                      }}
                    >
                      Deshacer
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        <BotonPrincipal onClick={volver} alto={62}>Listo</BotonPrincipal>

        {borrando ? (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 10,
              padding: "0 4px",
              animation: "dppop .2s var(--resorte)",
            }}
          >
            <div style={{ flex: 1, fontSize: 14, color: "var(--rojo)" }}>
              {e.totalCobrado > 0
                ? `¿Borrar? Se pierde también ${money(e.totalCobrado)} ya cobrado.`
                : "¿Borrar esta entrega? No se puede deshacer."}
            </div>
            <button
              className="toque"
              onClick={() => {
                void borrarEntrega(entregaId);
                volver();
              }}
              style={{
                flex: "none",
                height: 44,
                padding: "0 16px",
                borderRadius: "var(--radio-pill)",
                background: "var(--rojo-solido)",
                color: "var(--sobre-solido)",
                fontSize: 15,
                fontWeight: 600,
              }}
            >
              Sí, borrar
            </button>
          </div>
        ) : (
          <button
            className="toque"
            onClick={() => setBorrando(true)}
            style={{
              // Sin esto la columna con scroll lo aplastaba a ~19 px en una
              // entrega larga (mismo fallo que BotonPrincipal, CLAUDE.md §7 bis).
              flex: "none",
              height: 52,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              gap: 8,
              color: "var(--texto-4)",
              fontSize: 15,
            }}
          >
            <Trash2 size={17} /> Borrar esta entrega
          </button>
        )}
      </div>
    </div>
  );
}
