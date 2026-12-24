import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { LayoutList, MoreHorizontal, Store, Undo2 } from "lucide-react";

import { db, type Tienda } from "./db/db";
import { cerrarDiasPasados, leerJornada, limpiarMigajas } from "./db/jornada";
import { respaldoAutomatico } from "./db/respaldoAutomatico";
import { registrarEntrega } from "./db/entregas";
import { registrarCobro } from "./db/entregas";
import { contextoDeRuta, crearTienda, identificar, precioEfectivoKg } from "./db/tiendas";
import { aCentimos, aCobrar, aGramos } from "./lib/dinero";
import { hoyISO, minutoDelDia, type DiaISO } from "./lib/fecha";
import { avisoAtencion, avisoEntendido, avisoEscuchando, avisoGuardado, configurarAviso } from "./lib/aviso";
import { useAjuste, useAjusteBool, useTema } from "./lib/ganchos";
import { useBotonAtras } from "./lib/atras";
import {
  CLAVE_MODO_HOY,
  CLAVE_MODO_TECLADO,
  CLAVE_SONIDO,
  CLAVE_STOCK_OFRECIDO,
  CLAVE_VER_AGENDA,
  CLAVE_VOZ_SIN_CONEXION,
  CLAVE_GUARDAR_AUDIO,
  CLAVE_DIAS_AUDIO,
  CLAVE_AUDIO_FALLOS,
  CLAVE_AUDIO_AUTO_APAGADO,
  HORA_TOPE_STOCK,
  guardarAjuste,
  leerAjuste,
  modoHoyEfectivo,
} from "./voz/ajustes";
import {
  descartarDictado,
  interpretarYa,
  ligarAEntrega,
  limpiarAudiosViejos,
  type Interpretacion,
} from "./voz/interpretar";
import {
  camposCorregidos,
  guardarDictadoFallido,
  guardarResultadoDictado,
  type AudioDictado,
} from "./voz/registroDictados";
import { useReconocedor } from "./voz/reconocimiento";
import type { Candidata, Contexto } from "./tiendas/emparejar";
import { intencionVacia, type Intencion } from "./voz/intencion";

import { Hoy } from "./pantallas/Hoy";
import { Detalle } from "./pantallas/Detalle";
import { Cobranza } from "./pantallas/Cobranza";
import { Stock, type StockInicial } from "./pantallas/Stock";
import { Tiendas } from "./pantallas/Tiendas";
import { Menu } from "./pantallas/Menu";
import {
  BotonMas,
  BotonMic,
  HojaEscribir,
  HojaEscuchando,
  TarjetaConfirmacion,
  type Propuesta,
} from "./ui/Dictado";
import { HojaNovedades, useNovedades } from "./ui/Novedades";
import { atrasDesde, type OrigenDetalle, type OrigenFicha, type Pantalla } from "./lib/navegacion";

/*
 * Las pantallas de uso ocasional se cargan la primera vez que se abren, no
 * al arrancar: el arranque solo interpreta lo de todos los días (Hoy,
 * Cobranza, Detalle, Tiendas). Siguen dentro del APK, así que abrirlas no
 * necesita señal.
 */
const Cierre = lazy(() => import("./pantallas/Cierre").then((m) => ({ default: m.Cierre })));
const Historial = lazy(() => import("./pantallas/Historial").then((m) => ({ default: m.Historial })));
const Dia = lazy(() => import("./pantallas/Dia").then((m) => ({ default: m.Dia })));
const Ajustes = lazy(() => import("./pantallas/Ajustes").then((m) => ({ default: m.Ajustes })));
const FichaTienda = lazy(() => import("./pantallas/FichaTienda").then((m) => ({ default: m.FichaTienda })));
const Tutorial = lazy(() => import("./pantallas/Tutorial").then((m) => ({ default: m.Tutorial })));
const Gastos = lazy(() => import("./pantallas/Gastos").then((m) => ({ default: m.Gastos })));
const Polleros = lazy(() => import("./pantallas/Polleros").then((m) => ({ default: m.Polleros })));
const Tour = lazy(() => import("./ui/Tour").then((m) => ({ default: m.Tour })));

export default function App() {
  const [pantalla, setPantalla] = useState<Pantalla>("hoy");
  const [entregaSel, setEntregaSel] = useState<number | null>(null);
  /**
   * De qué lista se abrió el Detalle, para que el «volver» y el atrás de
   * Android regresen ahí. Corregir una entrega desde Cobranza y aparecer en
   * Hoy es perder el sitio en plena vuelta cobrando.
   */
  const [origenDetalle, setOrigenDetalle] = useState<OrigenDetalle>("hoy");
  const [diaSel, setDiaSel] = useState<DiaISO>(hoyISO());
  /** Qué cliente tiene la ficha abierta, y desde dónde se abrió. */
  const [tiendaSel, setTiendaSel] = useState<number | null>(null);
  const [origenFicha, setOrigenFicha] = useState<OrigenFicha>("tiendas");
  const [propuesta, setPropuesta] = useState<Propuesta | null>(null);
  const [pensando, setPensando] = useState(false);
  const [escribiendo, setEscribiendo] = useState(false);
  /** «Agrégale 2 piernas», «bájale medio kilo»… ver aviso en `proponer()`. */
  const [avisoAjuste, setAvisoAjuste] = useState<string | null>(null);
  /** El stock que entendió por voz se revisa en la pantalla antes de guardarse. */
  const [stockDictado, setStockDictado] = useState<StockInicial | null>(null);
  /** Hay un cobro abierto con su teclado: los flotantes estorban. */
  const [cobroAbierto, setCobroAbierto] = useState(false);
  /** Qué cambió desde la última vez que abrió la app, tras una actualización. */
  const { nuevas: novedades, cerrar: cerrarNovedades } = useNovedades();
  /** Cómo cerrarlo desde el botón atrás. Lo rellena la propia Cobranza. */
  const cerrarCobro = useRef<(() => void) | null>(null);
  /** El tour guiado corriendo por encima de la app. */
  const [tourAbierto, setTourAbierto] = useState(false);

  const fecha = hoyISO();
  // Ya no hay cola de dictados que repasar: el dictado se resuelve entero en
  // el teléfono, así que nada queda esperando señal.
  useTema();
  const sonido = useAjusteBool(CLAVE_SONIDO, true);
  /**
   * "agenda" (lo ya hecho) o "ruta" (todos los clientes para ir tocando). Sale
   * de `modoHoyEfectivo`, el mismo que usa Hoy: si aquí se dedujera aparte,
   * App podría poner el micrófono de la Agenda encima de una lista de Ruta.
   */
  const modoHoy = modoHoyEfectivo(
    useAjuste(CLAVE_MODO_HOY, "agenda"),
    useAjusteBool(CLAVE_VER_AGENDA),
  );

  // Las dos juntas en una consulta para que resuelvan a la vez: si el ajuste
  // llegara después, la pantalla de stock alcanzaría a saltar igualmente.
  const inicio = useLiveQuery(
    async () => ({
      jornada: await leerJornada(fecha),
      ofrecido: await leerAjuste(CLAVE_STOCK_OFRECIDO),
    }),
    [fecha],
  );
  const jornada = inicio?.jornada;
  /** Nombres reales y alias aprendidos: ayudan al motor a oír el directorio. */
  const frasesFavorecidas =
    useLiveQuery(async () => {
      const tiendas = await db.tiendas.toArray();
      return tiendas.flatMap((t) => [t.nombre, ...t.alias]);
    }, []) ?? [];

  useEffect(() => configurarAviso(sonido), [sonido]);

  /*
   * Al abrir, cerrar los días que quedaron abiertos: lo que no se cobró pasa a
   * deuda de cada tienda y así aparece hoy en Cobranza. Si esperáramos a que él
   * cierre la jornada a mano, un olvido escondería esa plata para siempre.
   */
  useEffect(() => {
    // Cerrar primero y barrer después: al cerrar puede quedar alguna deuda
    // vieja por debajo de la moneda, y así se limpia en la misma pasada.
    // La copia automática va después de cerrar los días atrasados: así la del
    // día ya trae sus deudas.
    // y espera a que la app esté quieta: con un año de datos son ~8 MB de
    // texto, y armarlo al abrir competía con la primera pantalla.
    void cerrarDiasPasados(fecha)
      .then(() => limpiarMigajas())
      .then(() => new Promise((r) => setTimeout(r, 20_000)))
      .then(() => respaldoAutomatico());
    void limpiarAudiosViejos();
  }, [fecha]);

  /**
   * Preguntar con cuánto sale, pero **sin obligar**.
   *
   * Solo salta por la mañana, solo si el día está en cero y solo una vez: el
   * resto del tiempo se llega por el menú o tocando el encabezado. Saber el
   * stock hace útil el «me quedan», pero no es requisito para repartir, y una
   * pantalla que te bloquea a las 5 a.m. es una pantalla que estorba.
   */
  useEffect(() => {
    if (!inicio) return;
    const { jornada: j, ofrecido } = inicio;
    if (j.estado !== "abierta" || j.stockPollos > 0) return;
    if (ofrecido === fecha) return;
    if (new Date().getHours() >= HORA_TOPE_STOCK) return;
    setPantalla((p) => (p === "hoy" ? "stock" : p));
  }, [inicio, fecha]);

  /** Deja constancia de que ya se preguntó hoy, se responda o no. */
  const stockAtendido = useCallback(
    () => guardarAjuste(CLAVE_STOCK_OFRECIDO, fecha),
    [fecha],
  );

  /* ── El circuito de voz ─────────────────────────────────────────────── */

  /** De una interpretación ya hecha a la tarjeta de confirmación. */
  const proponer = useCallback(
    async (r: Interpretacion) => {
      const { intencion, dictadoId, transcripcion } = r;
      setAvisoAjuste(null);

      // El stock también se puede oír mal: se prellena para que él lo confirme
      // en su propia pantalla, igual que una entrega.
      if (intencion.intencion === "cargar_stock") {
        setStockDictado({
          pollos: intencion.stockPollos,
          piernas: intencion.stockPiernas,
          pechos: intencion.stockPechos,
        });
        setPantalla("stock");
        return;
      }

      /*
       * «Agrégale 2 piernas», «bájale medio kilo por merma»… el parser las
       * reconoce como corrección a una entrega YA registrada (parserLocal.ts),
       * no como una entrega nueva: los números que trae son una diferencia a
       * sumar o restar, no un total. No hay todavía forma de saber con
       * certeza a cuál entrega corregir ni si sumar o restar, así que dejarla
       * caer al camino de siempre la registraba como si fuera una entrega
       * nueva con esos números como total — una entrega fantasma pegada a la
       * tienda que le tocara por contexto de ruta. Mejor avisar y que la
       * corrija tocando la entrega (Detalle), que es lo que ya funciona bien.
       */
      if (intencion.intencion === "ajuste_entrega") {
        avisoAtencion();
        await descartarDictado(dictadoId);
        setAvisoAjuste(
          "Ese tipo de corrección por voz todavía no se aplica sola. Abre la entrega y corrígela ahí.",
        );
        return;
      }

      if (intencion.intencion === "consulta" || intencion.intencion === "desconocida") {
        avisoAtencion();
        await descartarDictado(dictadoId);
        setAvisoAjuste(
          intencion.intencion === "consulta"
            ? "Las consultas por voz todavía no están listas. Busca la tienda en el directorio."
            : "No se entendió el dictado. Inténtalo de nuevo o escríbelo a mano.",
        );
        return;
      }

      const { resultado } = await identificar(intencion.cliente, fecha);
      if (resultado.decision === "ambiguo" || resultado.decision === "nueva") avisoAtencion();
      setPropuesta({
        intencion,
        emparejamiento: resultado,
        transcripcion,
        dictadoId,
        // Lo que entendió el parser y a quién propuso: al confirmar se compara
        // con lo que él dejó para saber qué hubo que corregir.
        original: intencion,
        tiendaPropuesta: resultado.mejor?.tienda.id ?? null,
      });
    },
    [fecha, jornada],
  );

  /**
   * De un texto escrito a la tarjeta. **Todo local, sin red.**
   *
   * El dictado ya no pasa por Gemini: lo interpreta el parser de reglas y la
   * tarjeta sale al instante. Gemini queda reservado para los informes (cierre
   * del día y resumen semanal), que es donde de verdad aporta y donde tardar
   * unos segundos no estorba — repartiendo, esperar a la nube sí.
   */
  const procesar = useCallback(
    async (texto: string, entrada: "voz" | "teclado", audio?: AudioDictado) => {
      setEscribiendo(false);
      setPensando(true);
      try {
        await proponer(await interpretarYa(texto, audio, entrada));
      } finally {
        setPensando(false);
      }
    },
    [proponer],
  );

  /**
   * El reconocedor entrega el texto cuando él pulsa el botón **o cuando
   * Android deja de escuchar solo** tras una pausa. Los dos caminos acaban
   * aquí, así que una pausa a mitad de frase ya no pierde el dictado.
   */
  const priorizarSinConexion = useAjusteBool(CLAVE_VOZ_SIN_CONEXION, false);
  const guardarAudio = useAjusteBool(CLAVE_GUARDAR_AUDIO, true);
  const diasAudio = Number(useAjuste(CLAVE_DIAS_AUDIO, "60")) || 60;

  /**
   * ¿Este teléfono deja grabar y reconocer a la vez? Si un dictado grabado
   * sale sin texto aunque el micrófono oyó voz, puede ser ruido — o que el
   * reconocedor no acepta el audio que le pasa la app y se queda sordo. A los
   * dos seguidos se apaga la grabación sola y se avisa: el dictado vuelve a
   * funcionar como antes, y en Ajustes se explica qué pasó.
   */
  const vigilarAudio = useCallback(async (texto: string, audio?: AudioDictado) => {
    if (!audio?.archivo) return;
    const fallos = Number((await leerAjuste(CLAVE_AUDIO_FALLOS)) ?? "0") || 0;
    const sordo = !texto && (audio.msConVoz ?? 0) > 700;
    if (!sordo) {
      if (fallos) await guardarAjuste(CLAVE_AUDIO_FALLOS, "0");
      return;
    }
    if (fallos + 1 < 2) {
      await guardarAjuste(CLAVE_AUDIO_FALLOS, String(fallos + 1));
      return;
    }
    await guardarAjuste(CLAVE_AUDIO_FALLOS, "0");
    await guardarAjuste(CLAVE_GUARDAR_AUDIO, "0");
    await guardarAjuste(CLAVE_AUDIO_AUTO_APAGADO, "1");
    setAvisoAjuste(
      "Este teléfono no reconoce la voz mientras graba el audio, así que se apagó la grabación. El dictado vuelve a funcionar como antes.",
    );
  }, []);

  const rec = useReconocedor(
    useCallback(
      (texto: string, audio?: AudioDictado) => {
        void vigilarAudio(texto, audio);
        if (!texto) {
          avisoAtencion();
          // Sin texto pero con audio: se guarda igual, es justo lo que más
          // sirve para estudiar por qué no entendió.
          if (audio?.archivo) {
            void guardarDictadoFallido(audio, "no se reconoció nada", hoyISO(), minutoDelDia());
          }
          return;
        }
        avisoEntendido();
        void procesar(texto, "voz", audio);
      },
      [procesar, vigilarAudio],
    ),
    frasesFavorecidas,
    priorizarSinConexion,
    {
      guardar: guardarAudio,
      dias: diasAudio,
      alFallar: (audio, motivo) => {
        void vigilarAudio("", audio);
        void guardarDictadoFallido(audio, motivo, hoyISO(), minutoDelDia());
      },
    },
  );

  /**
   * Por defecto se dicta con el teclado: el micrófono de Gboard transcribe
   * igual de bien, **sin gastar datos ni cuota**. Se puede cambiar en Ajustes
   * para usar el reconocedor de Android, que también funciona sin señal.
   */
  const modoTeclado = useAjusteBool(CLAVE_MODO_TECLADO, false);
  const escuchando = rec.estado === "escuchando" || rec.estado === "pidiendo";
  const dictando = escuchando;

  /**
   * Dictar.
   *
   * Ya no se manda audio a ningún lado: lo que se dicta lo transcribe el
   * teclado o el reconocedor del teléfono, y lo interpreta el parser de reglas
   * aquí mismo. Todo el circuito es local, así que funciona igual sin señal y
   * la tarjeta sale al instante.
   */
  const dictar = useCallback(async () => {
    if (escuchando) {
      rec.detener();
      return;
    }

    setPropuesta(null);
    setAvisoAjuste(null);
    // Modo teclado: se abre el cuadro de escribir y él usa el micrófono de su
    // teclado. Un toque más, pero con mejor transcripción.
    if (modoTeclado) {
      setEscribiendo(true);
      return;
    }
    setEscribiendo(false);
    avisoEscuchando();
    await rec.iniciar();
  }, [rec, escuchando, modoTeclado]);

  /** Confirma la propuesta. Aquí es donde por fin se escribe en la base. */
  const confirmarYa = async (tiendaId: number | null, nombreEscrito?: string) => {
    if (!propuesta) return;
    const { intencion: i } = propuesta;

    const ctx: Contexto = await contextoDeRuta(fecha);
    const id =
      tiendaId ??
      (await crearTienda(nombreEscrito || i.cliente || "Cliente nuevo", {
        pesa: i.sinPesar ? 0 : 1,
      })).id!;

    // Qué tuvo que corregir de lo que entendió el dictado: la señal para
    // mejorarlo (ver registroDictados.ts y Ajustes → Audios del dictado).
    if (propuesta.dictadoId !== undefined && propuesta.original) {
      const tiendaCambio = (tiendaId ?? null) !== (propuesta.tiendaPropuesta ?? null);
      void guardarResultadoDictado(
        propuesta.dictadoId,
        i,
        camposCorregidos(propuesta.original, i, tiendaCambio),
      );
    }

    if (i.intencion === "registrar_pago" || i.intencion === "abono_deuda") {
      // «Pagó todo» sin monto: se cobra la cuenta entera que tenga abierta,
      // redondeada a la moneda mínima (10 céntimos) y con el resto perdonado
      // como descuento — igual que el botón «Me pagó todo» de Cobranza.
      const monto = i.pagoTodo
        ? aCobrar(await cuentaTotalDe(id, fecha))
        : aCentimos(i.monto ?? 0);
      await registrarCobro(id, monto, { fecha, aceptarRedondeo: i.pagoTodo });
    } else {
      const tienda = await db.tiendas.get(id);
      const entregaId = await registrarEntrega(
        {
          tiendaId: id,
          pollos: i.pollos,
          piernas: i.piernas,
          pechos: i.pechos,
          sinPesar: i.sinPesar,
          tandas: i.tandasKg.map(aGramos),
          peso: i.pesoTotalKg ? aGramos(i.pesoTotalKg) : undefined,
          // Sin precio dictado se usa el que le toca hoy: el base del día más
          // la diferencia de la tienda, o su precio de siempre. Es lo que hace
          // que «lo de siempre» funcione y que el base mueva a todos a la vez.
          precioKg: i.precioPorKg
            ? aCentimos(i.precioPorKg)
            : precioEfectivoKg(tienda, jornada?.precioBaseKg ?? 0),
          precioPollo: tienda?.precioPolloDefecto,
          totalDictado: i.totalDictado ? aCentimos(i.totalDictado) : undefined,
          notas: i.notas,
        },
        ctx,
        { fecha, dictado: i.cliente },
      );
      // Solo si vino de un dictado: en la vista de ruta se registra tocando
      // la tienda, sin dictado que ligar.
      if (propuesta.dictadoId !== undefined) await ligarAEntrega(propuesta.dictadoId, entregaId);
    }

    avisoGuardado();
    setPropuesta(null);
  };

  /**
   * «Confirmar» con doble toque creaba dos entregas: el segundo toque llegaba
   * antes de que el primero terminara de guardar y de cerrar la tarjeta.
   */
  const confirmando = useRef(false);
  const confirmar = useCallback(
    async (tiendaId: number | null, nombreEscrito?: string) => {
      if (!propuesta || confirmando.current) return;
      confirmando.current = true;
      try {
        await confirmarYa(tiendaId, nombreEscrito);
      } finally {
        confirmando.current = false;
      }
    },
    [propuesta, fecha, jornada],
  );

  /**
   * Abrir la tarjeta de entrega **tocando una tienda** en la vista de ruta, sin
   * dictar. Se arma una propuesta «manual» ya apuntada a esa tienda: la misma
   * tarjeta de confirmación de siempre, pero sin transcripción ni «¿es esta?».
   */
  const registrarEnTienda = useCallback((tienda: Tienda) => {
    const candidata: Candidata = {
      tienda,
      yaHoy: false,
      puntaje: 1,
      nombre: 1,
      hora: 0,
      secuencia: 0,
      distintivo: "",
    };
    setEscribiendo(false);
    setPropuesta({
      manual: true,
      transcripcion: "",
      intencion: {
        ...intencionVacia(),
        intencion: "nueva_entrega",
        cliente: tienda.nombre,
        sinPesar: tienda.pesa === 0,
      },
      emparejamiento: {
        decision: "encontrada",
        mejor: candidata,
        candidatas: [candidata],
        buscado: tienda.nombreNorm,
      },
    });
  }, []);

  /**
   * El botón «+» de la vista de ruta: registrar a alguien que todavía no está
   * en el directorio. Abre la misma tarjeta en blanco; al confirmar con el
   * nombre escrito, `confirmar` crea la tienda y registra la entrega de una vez.
   */
  const abrirNuevaEnRuta = useCallback(() => {
    setEscribiendo(false);
    setPropuesta({
      manual: true,
      transcripcion: "",
      intencion: { ...intencionVacia(), intencion: "nueva_entrega" },
      emparejamiento: { decision: "nueva", candidatas: [], buscado: "" },
    });
  }, []);

  const elegirOtra = useCallback(
    (candidata: Candidata) => {
      if (!propuesta) return;
      // La candidata puede venir de la búsqueda en vivo del nombre escrito a
      // mano (§«escribe el nombre»), no solo de las que ya traía la
      // propuesta — por eso se recibe entera, no un id a buscar en la lista
      // vieja.
      const yaEstaba = propuesta.emparejamiento.candidatas.some(
        (c) => c.tienda.id === candidata.tienda.id,
      );
      setPropuesta({
        ...propuesta,
        emparejamiento: {
          ...propuesta.emparejamiento,
          decision: "encontrada",
          mejor: candidata,
          candidatas: yaEstaba
            ? propuesta.emparejamiento.candidatas
            : [candidata, ...propuesta.emparejamiento.candidatas],
        },
      });
    },
    [propuesta],
  );

  /**
   * Sugerencias en vivo mientras escribe un nombre a mano — el «+» de Ruta o
   * corrigiendo lo mal oído. Mismo emparejador que ya usa el dictado: sin
   * esto, escribir «Olga» ahí nunca encontraba a la Olga que ya existe y
   * dejaba crear un duplicado en silencio.
   */
  const buscarCandidatas = useCallback(
    async (nombre: string) => (await identificar(nombre, fecha)).resultado.candidatas,
    [fecha],
  );

  const descartar = useCallback(() => {
    if (propuesta?.dictadoId !== undefined) void descartarDictado(propuesta.dictadoId);
    setPropuesta(null);
  }, [propuesta]);

  /** Corrige a mano un dato que se entendió mal, antes de confirmar. */
  const editarPropuesta = useCallback(
    (cambios: Partial<Intencion>) => {
      setPropuesta((actual) =>
        actual ? { ...actual, intencion: { ...actual.intencion, ...cambios } } : actual,
      );
    },
    [],
  );

  /* ── Navegación ─────────────────────────────────────────────────────── */

  /** Deja la pantalla limpia al cambiar: sin tarjeta, sin teclado, sin escucha. */
  const limpiar = useCallback(() => {
    setPropuesta(null);
    setEscribiendo(false);
    rec.cancelar();
  }, [rec]);

  /** Entra a una pantalla. */
  const ir = useCallback(
    (p: Pantalla) => {
      setPantalla(p);
      limpiar();
    },
    [limpiar],
  );

  /**
   * Sale de la pantalla actual hacia la de arriba (`PADRE`). Es lo que hace el
   * botón «volver» de cada pantalla, y tiene que ser lo mismo que hace el atrás
   * de Android — por eso los dos leen la misma tabla en vez de que cada uno
   * lleve su destino escrito a mano.
   */
  const salir = useCallback(() => {
    setPantalla((actual) => atrasDesde(actual, { detalle: origenDetalle, ficha: origenFicha }) ?? actual);
    limpiar();
  }, [limpiar, origenDetalle, origenFicha]);

  /**
   * El botón atrás de Android. Cierra lo que haya abierto, de fuera hacia
   * dentro, y solo manda la app a segundo plano cuando ya no queda nada.
   *
   * Antes cerraba la app entera de un toque, en mitad de la ruta.
   */
  useBotonAtras(() => {
    if (tourAbierto) {
      setTourAbierto(false);
      return true;
    }
    if (novedades.length > 0) {
      cerrarNovedades();
      return true;
    }
    if (dictando) {
      rec.cancelar();
      return true;
    }
    if (propuesta) {
      descartar();
      return true;
    }
    if (escribiendo) {
      setEscribiendo(false);
      return true;
    }
    if (cobroAbierto) {
      // Lo cierra la propia Cobranza, que es quien sabe cuál está abierto.
      cerrarCobro.current?.();
      return true;
    }
    // Ya sin hojas abiertas, el atrás es el de la propia pantalla: sube por
    // la tabla de `navegacion.ts`, la misma que usa su botón «volver», para
    // que los dos no puedan discrepar. `null` = ya está en Hoy, no queda nada
    // que cerrar y la app pasa a segundo plano.
    const destino = atrasDesde(pantalla, { detalle: origenDetalle, ficha: origenFicha });
    if (destino === null) return false;
    setPantalla(destino);
    return true;
  });

  /**
   * Las cuatro pestañas siempre enseñan la barra: una pestaña que la esconde
   * es una trampa — se entra a Menú y ya no hay forma de salir.
   * El micrófono, en cambio, solo tiene sentido repartiendo o cobrando.
   */
  const conPestanas =
    pantalla === "hoy" ||
    pantalla === "cobranza" ||
    pantalla === "tiendas" ||
    pantalla === "menu";
  /**
   * El micrófono vive solo en Hoy. En Cobranza estorbaba: ahí no se dicta
   * nada —se cobra tocando las tarjetas— y encima tapaba el último botón.
   */
  const conMic = pantalla === "hoy";
  /**
   * Mientras escucha, el micrófono flotante se quita: tapaba la mitad de lo
   * que se está transcribiendo. Para parar está el botón «Ya terminé» dentro
   * de la propia tarjeta, que es donde él está mirando.
   */
  const flotantes =
    conMic && !propuesta && !escribiendo && !cobroAbierto && novedades.length === 0;

  return (
    <div
      style={{
        width: "100%",
        height: "100%",
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
        position: "relative",
        // Debajo de la hora y la batería, no encima.
        paddingTop: "var(--seguro-arriba)",
      }}
    >

      <Suspense fallback={null}>
      {pantalla === "hoy" && (
        <Hoy
          fecha={fecha}
          abrir={(id) => {
            setEntregaSel(id);
            setOrigenDetalle("hoy");
            setPantalla("detalle");
          }}
          abrirStock={() => setPantalla("stock")}
          registrarEnTienda={registrarEnTienda}
        />
      )}
      {pantalla === "cobranza" && (
        <Cobranza
          fecha={fecha}
          onEditando={setCobroAbierto}
          registrarCierre={cerrarCobro}
          // Corregir cantidades o precio sin salir de la vuelta: la misma
          // pantalla de siempre, y al terminar vuelve aquí, no a Hoy.
          abrir={(id) => {
            setEntregaSel(id);
            setOrigenDetalle("cobranza");
            setPantalla("detalle");
          }}
        />
      )}
      {pantalla === "detalle" && entregaSel !== null && (
        <Detalle
          entregaId={entregaSel}
          volver={salir}
          // «¿A cómo le vengo cobrando?» se pregunta justo aquí, corrigiendo
          // un precio — no dando un rodeo por el directorio.
          verFicha={(id) => {
            setTiendaSel(id);
            setOrigenFicha("detalle");
            setPantalla("ficha");
          }}
        />
      )}
      {pantalla === "cierre" && <Cierre fecha={fecha} volver={salir} />}
      {pantalla === "stock" && (
        <Stock
          fecha={fecha}
          inicial={stockDictado}
          listo={() => {
            setStockDictado(null);
            void stockAtendido();
            salir();
          }}
          ahoraNo={() => {
            setStockDictado(null);
            void stockAtendido();
            salir();
          }}
        />
      )}
      {pantalla === "tiendas" && (
        <Tiendas
          abrirFicha={(id) => {
            setTiendaSel(id);
            setOrigenFicha("tiendas");
            setPantalla("ficha");
          }}
        />
      )}
      {pantalla === "ficha" && tiendaSel !== null && (
        <FichaTienda tiendaId={tiendaSel} volver={salir} />
      )}
      {pantalla === "historial" && (
        <Historial
          volver={salir}
          abrirDia={(d) => {
            setDiaSel(d);
            setPantalla("dia");
          }}
        />
      )}
      {pantalla === "dia" && (
        <Dia
          fecha={diaSel}
          volver={salir}
          abrir={(id) => {
            setEntregaSel(id);
            setOrigenDetalle("dia");
            setPantalla("detalle");
          }}
        />
      )}
      {pantalla === "ajustes" && <Ajustes volver={salir} />}
      {pantalla === "gastos" && <Gastos fecha={fecha} volver={salir} />}
      {pantalla === "polleros" && <Polleros volver={salir} />}
      {pantalla === "tutorial" && (
        <Tutorial volver={salir} empezarTour={() => setTourAbierto(true)} />
      )}
      {pantalla === "menu" && <Menu ir={ir} />}
      </Suspense>

      {/* Capa de voz: micrófono, escucha y confirmación */}
      {conPestanas && (
        <div
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            bottom: 0,
            pointerEvents: "none",
            display: "flex",
            flexDirection: "column",
            zIndex: 20,
          }}
        >
          {novedades.length > 0 && (
            <HojaNovedades cambios={novedades} onCerrar={cerrarNovedades} />
          )}
          {escuchando && <HojaEscuchando texto={rec.parcial} onTerminar={rec.detener} />}
          {escribiendo && (
            <HojaEscribir
              onEnviar={(t) => void procesar(t, "teclado")}
              onCerrar={() => setEscribiendo(false)}
            />
          )}
          {rec.error && (
            <div
              style={{
                pointerEvents: "auto",
                margin: "0 18px 14px",
                background: "var(--superficie)",
                borderRadius: "var(--radio-lg)",
                padding: 16,
                fontSize: 15,
                color: "var(--ambar)",
                boxShadow: "var(--sombra-md)",
                animation: "dphoja .2s var(--resorte)",
              }}
            >
              {rec.error}
            </div>
          )}
          {avisoAjuste && (
            <div
              style={{
                pointerEvents: "auto",
                margin: "0 18px 14px",
                background: "var(--superficie)",
                borderRadius: "var(--radio-lg)",
                padding: 16,
                fontSize: 15,
                color: "var(--ambar)",
                boxShadow: "var(--sombra-md)",
                animation: "dphoja .2s var(--resorte)",
              }}
            >
              {avisoAjuste}
            </div>
          )}
          {propuesta && (
            <TarjetaConfirmacion
              propuesta={propuesta}
              // Lo que le toca hoy: base del día + la diferencia de la tienda.
              precioDefectoKg={precioEfectivoKg(
                propuesta.emparejamiento.mejor?.tienda,
                jornada?.precioBaseKg ?? 0,
              )}
              onConfirmar={(id) => void confirmar(id)}
              onElegirOtra={elegirOtra}
              onCrearNueva={(nombre) => void confirmar(null, nombre)}
              onCorregir={descartar}
              onEditar={editarPropuesta}
              onBuscar={buscarCandidatas}
            />
          )}

          {/*
            Cobrando, las pestañas sobran y encima tapaban las teclas de abajo
            del teclado. Mientras hay un cobro abierto se quitan: él está en
            una sola cosa y tiene su botón de cancelar.
          */}
          {!cobroAbierto && <BarraPestanas actual={pantalla} ir={ir} />}
          {/*
            Los flotantes se esconden en cuanto hay algo abierto encima: la
            tarjeta de confirmación, el cuadro de escribir o el teclado de un
            cobro. Antes tapaban el botón «Confirmar» y las teclas 3-6-9, y un
            toque sin querer en el micrófono borraba lo que estaba revisando.
          */}
          {/*
            Un solo botón. Antes había micrófono y teclado, pero en modo teclado
            los dos abrían lo mismo: dos botones para una acción solo hacen
            dudar cuál tocar.
          */}
          {/*
            En la vista de ruta no se dicta: se registra tocando cada tienda,
            así que el micrófono deja su sitio al «+» para agregar a alguien que
            todavía no está en el directorio. En Cobranza o en la agenda de Hoy,
            el micrófono de siempre.
          */}
          {flotantes &&
            (pantalla === "hoy" && modoHoy === "ruta" ? (
              <BotonMas onClick={abrirNuevaEnRuta} />
            ) : (
              <BotonMic escuchando={dictando} procesando={pensando} onClick={() => void dictar()} />
            ))}
        </div>
      )}

      {/*
        El tour va al final y por encima de todo: oscurece la app entera y
        recorta el botón del que habla, así que tiene que pintarse después de
        las pestañas y de los flotantes — si no, quedarían por delante del
        oscurecido y parecería que se pueden tocar.
      */}
      {tourAbierto && (
        <Suspense fallback={null}>
          <Tour pantalla={pantalla} irA={ir} cerrar={() => setTourAbierto(false)} />
        </Suspense>
      )}
    </div>
  );
}

/** Cuánto debe en total una tienda: lo de hoy más lo que arrastra. */
async function cuentaTotalDe(tiendaId: number, fecha: DiaISO): Promise<number> {
  const [entregas, deudas] = await Promise.all([
    db.entregas.where("[fecha+tiendaId]").equals([fecha, tiendaId]).toArray(),
    db.deudas.where("tiendaId").equals(tiendaId).toArray(),
  ]);
  return (
    entregas.reduce(
      (a, e) => a + Math.max(0, e.totalCalculado - e.totalCobrado - e.descuentoRedondeo),
      0,
    ) + deudas.filter((d) => !d.cerrada).reduce((a, d) => a + (d.monto - d.saldado), 0)
  );
}

function BarraPestanas({ actual, ir }: { actual: Pantalla; ir: (p: Pantalla) => void }) {
  const pestanas = [
    { icono: LayoutList, label: "Hoy", destino: "hoy" as const },
    { icono: Undo2, label: "Cobranza", destino: "cobranza" as const },
    { icono: Store, label: "Tiendas", destino: "tiendas" as const },
    { icono: MoreHorizontal, label: "Más", destino: "menu" as const },
  ];

  return (
    <div
      className="vidrio"
      style={{
        pointerEvents: "auto",
        position: "relative",
        // El material translúcido de iOS: un eco de lo que hay detrás,
        // difuminado — ver --superficie-vidrio en estilos.css. Cae de vuelta
        // a un color sólido si el WebView no soporta backdrop-filter.
        background: "var(--superficie-vidrio)",
        borderTop: "1px solid var(--linea)",
        display: "flex",
        alignItems: "flex-start",
        // Por encima de la barra de gestos de Android.
        padding: "8px 8px calc(14px + var(--seguro-abajo))",
      }}
    >
      {pestanas.map(({ icono: Icono, label, destino }) => {
        const activa = actual === destino;
        return (
          <button
            key={destino}
            data-tour={`tab-${destino === "menu" ? "mas" : destino}`}
            onClick={() => ir(destino)}
            className="toque"
            style={{
              flex: 1,
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              gap: 4,
              padding: "4px 0",
              color: activa ? "var(--acento-claro)" : "var(--texto-4)",
            }}
          >
            <Icono size={21} strokeWidth={activa ? 2.4 : 2} />
            <div style={{ fontSize: 11, fontWeight: activa ? 700 : 500 }}>{label}</div>
          </button>
        );
      })}
    </div>
  );
}
