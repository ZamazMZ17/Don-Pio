import { useCallback, useEffect, useRef, useState } from "react";
import { SpeechRecognition } from "@capacitor-community/speech-recognition";
import { esNativo } from "../lib/plataforma";
import { esPluginAusente, ReconocedorNativo, type CorteNativo } from "./reconocedorNativo";
import type { AudioDictado } from "./registroDictados";

/**
 * Voz a texto.
 *
 * En el APK manda el **reconocedor propio** (`Reconocedor.java` + su puente
 * `reconocedorNativo.ts`): el mismo servicio de voz de Google del teléfono,
 * pero pedido con lo que este dictado necesita — silencios largos, preferir
 * el reconocimiento en el teléfono (sin esperar a la red) y el texto final
 * repasado de cada tramo. Si el APK es viejo y no trae ese plugin, se cae al
 * de la comunidad, que era el motor de antes. En el navegador de desarrollo
 * se usa la Web Speech API.
 *
 * **El problema que resuelve este archivo:** Android corta la escucha al poco
 * silencio. Él dicta con pausas — «para don Julio… ocho pollos… siete kilos
 * doscientos» — así que el reconocedor se cerraba a mitad de frase. Aquí,
 * cuando el servicio corta por su cuenta, **se vuelve a abrir solo y se sigue
 * acumulando**: la escucha termina cuando él pulsa el botón, no cuando el
 * teléfono se cansa. Con el motor propio además el corte llega mucho más
 * tarde (se le piden ~4 s de tolerancia) y cada tramo cerrado entrega su
 * versión final repasada, que es mejor que el último parcial.
 */

export type EstadoEscucha = "inactivo" | "pidiendo" | "escuchando" | "error";

const IDIOMA = "es-PE";

/** Tope de seguridad: si se queda abierto, no escucha para siempre. */
const MAXIMO_MS = 120_000;
/** Tantos reinicios seguidos sin oír nada = ya no está hablando. */
const SILENCIOS_SEGUIDOS = 3;
/** Cuánto silencio se le pide aguantar al motor propio antes de cortar. */
const SILENCIO_MS = 4000;
/**
 * Con tramos de ~4 s, dos vacíos seguidos ya son ~8 s callado: suficiente
 * para dar la escucha por terminada sin que una pausa larga la mate.
 */
const SILENCIOS_SEGUIDOS_PROPIO = 2;
/** Errores duros seguidos (red, servicio caído) antes de rendirse. */
const ERRORES_SEGUIDOS = 3;

/** La Web Speech API no está tipada en TS y solo se usa en desarrollo. */
interface ReconocedorWeb {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((e: unknown) => void) | null;
  onerror: ((e: unknown) => void) | null;
  onend: (() => void) | null;
}

function crearWeb(): ReconocedorWeb | null {
  const w = window as unknown as {
    SpeechRecognition?: new () => ReconocedorWeb;
    webkitSpeechRecognition?: new () => ReconocedorWeb;
  };
  const Ctor = w.SpeechRecognition ?? w.webkitSpeechRecognition;
  return Ctor ? new Ctor() : null;
}

/** Qué motor está sirviendo la escucha en curso. */
type Motor = "propio" | "plugin" | "web";

/** Guardar el audio de cada dictado (ver GrabadorDictado.java). */
export interface OpcionesAudio {
  guardar: boolean;
  /** Los audios más viejos que esto se borran solos. */
  dias: number;
  /** Un dictado que acabó sin texto pero con audio: para guardarlo igual. */
  alFallar?: (audio: AudioDictado, motivo: string) => void;
}

/**
 * @param alTerminar recibe todo lo dictado cuando él pulsa para parar (o
 *   cuando salta el tope de seguridad). Cadena vacía = no se agarró nada.
 */
export function useReconocedor(
  alTerminar: (texto: string, audio?: AudioDictado) => void,
  frasesFavorecidas: string[] = [],
  priorizarSinConexion = false,
  opcionesAudio?: OpcionesAudio,
) {
  const [estado, setEstado] = useState<EstadoEscucha>("inactivo");
  const [parcial, setParcial] = useState("");
  const [error, setError] = useState<string | null>(null);

  const motor = useRef<Motor>("plugin");
  const web = useRef<ReconocedorWeb | null>(null);
  /** Lo de los tramos ya cerrados por las pausas. */
  const base = useRef("");
  /** El tramo que está diciendo ahora mismo. */
  const tramo = useRef("");
  const activo = useRef(false);
  const pidioParar = useRef(false);
  const inicio = useRef(0);
  const silencios = useRef(0);
  const erroresDuros = useRef(0);
  /** El cierre manual espera el resultado final, pero nunca se queda colgado. */
  const cierreManual = useRef<number | null>(null);
  /**
   * El motor propio arranca prefiriendo el reconocimiento en el teléfono.
   * Si el servicio contesta que no tiene el idioma descargado, se baja esta
   * bandera y el siguiente tramo va a la red — mejor lento que mudo.
   */
  const preferirOffline = useRef(true);
  /** Sube en cada apertura y cierre; los reinicios viejos se descartan solos. */
  const generacion = useRef(0);
  const frasesFavorecidasRef = useRef<string[]>([]);
  const priorizarSinConexionRef = useRef(priorizarSinConexion);

  frasesFavorecidasRef.current = [...new Set(frasesFavorecidas.map((f) => f.trim()).filter(Boolean))].slice(
    0,
    120,
  );
  priorizarSinConexionRef.current = priorizarSinConexion;

  const alTerminarRef = useRef(alTerminar);
  alTerminarRef.current = alTerminar;
  const opcionesAudioRef = useRef(opcionesAudio);
  opcionesAudioRef.current = opcionesAudio;
  /** Si este dictado se está grabando en el teléfono. */
  const grabandoAudio = useRef(false);

  /**
   * Cierra el audio del dictado. `guardar` falso lo borra (dictado
   * abandonado). La bandera se baja antes de esperar, así que dos cierres
   * seguidos no pueden cerrar el mismo archivo dos veces.
   */
  const cerrarGrabacion = useCallback(async (guardar: boolean): Promise<AudioDictado | undefined> => {
    if (!grabandoAudio.current) return undefined;
    grabandoAudio.current = false;
    try {
      if (!guardar) {
        await ReconocedorNativo.grabacionCancelar();
        return undefined;
      }
      return await ReconocedorNativo.grabacionTerminar();
    } catch {
      return undefined;
    }
  }, []);

  const todo = () => `${base.current} ${tramo.current}`.replace(/\s+/g, " ").trim();

  const soltar = useCallback(() => {
    activo.current = false;
    if (cierreManual.current !== null) {
      clearTimeout(cierreManual.current);
      cierreManual.current = null;
    }
    // Cambiar de generación invalida cualquier reinicio que estuviera en cola:
    // si no, un temporizador pendiente podía resucitar la escucha ya cerrada.
    generacion.current += 1;
    if (motor.current === "propio") {
      // Primero los oyentes y después parar de verdad, igual que abajo.
      void ReconocedorNativo.removeAllListeners().catch(() => {});
      void ReconocedorNativo.cancelar().catch(() => {});
    } else if (esNativo) {
      // Primero los oyentes, para que el aviso de parada no reabra nada, y
      // **después parar de verdad**: sin este `stop` el reconocedor de Android
      // se quedaba grabando aunque la app ya no lo escuchara.
      void SpeechRecognition.removeAllListeners();
      void SpeechRecognition.stop().catch(() => {});
    }
    if (web.current) {
      web.current.onend = null;
      web.current.onresult = null;
      web.current.onerror = null;
      web.current.abort();
      web.current = null;
    }
  }, []);

  useEffect(
    () => () => {
      soltar();
      void cerrarGrabacion(false);
    },
    [soltar, cerrarGrabacion],
  );

  /** Cierra la sesión y entrega el texto. El guardia evita entregarlo dos veces. */
  const finalizar = useCallback(() => {
    if (!activo.current) return;
    const texto = todo();
    base.current = "";
    tramo.current = "";
    soltar();
    setEstado("inactivo");
    setParcial("");
    void cerrarGrabacion(true).then((audio) => alTerminarRef.current(texto, audio));
  }, [soltar, cerrarGrabacion]);

  /** Termina mostrando por qué falló, en vez de parecer un dictado vacío. */
  const fallar = useCallback(
    (mensaje: string) => {
      if (!activo.current) return;
      // Si ya se recogieron frases completas, es preferible enseñarlas para
      // confirmación antes que perder todo por un problema del último tramo.
      if (todo()) return finalizar();
      soltar();
      setEstado("error");
      setParcial("");
      setError(mensaje);
      // El audio de un dictado que falló es justo el que más sirve estudiar.
      void cerrarGrabacion(true).then((audio) => {
        if (audio?.archivo) opcionesAudioRef.current?.alFallar?.(audio, mensaje);
      });
    },
    [finalizar, soltar, cerrarGrabacion],
  );

  /** Reabre la escucha del motor propio para el siguiente tramo. */
  const reabrirPropio = useCallback(
    (esperaMs: number) => {
      const mia = generacion.current;
      setTimeout(() => {
        if (!activo.current || pidioParar.current || generacion.current !== mia) return;
        void ReconocedorNativo.iniciar({
          idioma: IDIOMA,
          preferirOffline: preferirOffline.current,
          silencioMs: SILENCIO_MS,
          frasesFavorecidas: frasesFavorecidasRef.current,
        }).catch(() => finalizar());
      }, esperaMs);
    },
    [finalizar],
  );

  /** El motor propio cerró un tramo. ¿Fue él, un silencio o un fallo? */
  const alCortePropio = useCallback(
    (d: CorteNativo) => {
      if (!activo.current) return;

      // El texto final del tramo viene repasado por el servicio: pisa al
      // último parcial, que es un borrador.
      if (d.texto.trim()) tramo.current = d.texto;

      if (pidioParar.current) return finalizar();
      if (Date.now() - inicio.current > MAXIMO_MS) return finalizar();

      if (d.motivo === "permiso") {
        return fallar("Se perdió el permiso del micrófono. Actívalo en Ajustes de Android → Don Pio → Permisos.");
      }

      if (d.motivo === "idioma") {
        // No tiene el paquete de español en el teléfono: que el siguiente
        // tramo vaya a la red en vez de quedarse mudo.
        if (!preferirOffline.current) {
          return fallar("El teléfono no tiene disponible el reconocimiento en español de Perú.");
        }
        preferirOffline.current = false;
        return reabrirPropio(0);
      }

      if (d.motivo === "red" || d.motivo === "error") {
        // Cuando se está usando el modelo mejorado por red y esta se cae,
        // intenta el paquete descargado antes de abandonar el dictado.
        if (d.motivo === "red" && !preferirOffline.current) {
          preferirOffline.current = true;
          return reabrirPropio(0);
        }
        erroresDuros.current += 1;
        if (erroresDuros.current >= ERRORES_SEGUIDOS) {
          return fallar(
            d.motivo === "red"
              ? "No se pudo conectar al reconocimiento de voz. Activa “Priorizar dictado sin conexión” si no tienes señal."
              : "El reconocimiento de voz dejó de responder. Inténtalo nuevamente o usa el teclado.",
          );
        }
        return reabrirPropio(300);
      }

      erroresDuros.current = 0;
      if (tramo.current.trim()) {
        silencios.current = 0;
        base.current = todo();
        tramo.current = "";
      } else {
        // Tramo vacío: va callado. A la segunda (~8 s) se cierra sola.
        silencios.current += 1;
        if (silencios.current >= SILENCIOS_SEGUIDOS_PROPIO) return finalizar();
      }
      reabrirPropio(0);
    },
    [fallar, finalizar, reabrirPropio],
  );

  /** Arranca el motor propio. Lanza para que `iniciar` pruebe el siguiente. */
  const iniciarPropio = useCallback(async () => {
    const { disponible } = await ReconocedorNativo.disponible();
    if (!disponible) throw new Error("sin-reconocedor");

    await ReconocedorNativo.removeAllListeners();
    await ReconocedorNativo.addListener("parcial", (d) => {
      if (!d.texto) return;
      tramo.current = d.texto;
      setParcial(todo());
    });
    await ReconocedorNativo.addListener("corte", alCortePropio);

    motor.current = "propio";
    preferirOffline.current = priorizarSinConexionRef.current;

    // El audio se abre antes del primer tramo: el reconocedor lo lee de ahí
    // en vez de abrir el micrófono él (ver GrabadorDictado.java). Un APK
    // viejo o un Android anterior al 13 contestan que no, y se sigue sin audio.
    const audio = opcionesAudioRef.current;
    if (audio?.guardar) {
      const r = await ReconocedorNativo.grabacionIniciar({ dias: audio.dias }).catch(() => ({
        activa: false,
      }));
      grabandoAudio.current = r.activa;
    }

    activo.current = true;
    try {
      // La primera llamada puede pedir el permiso del micrófono.
      await ReconocedorNativo.iniciar({
        idioma: IDIOMA,
        preferirOffline: preferirOffline.current,
        silencioMs: SILENCIO_MS,
        frasesFavorecidas: frasesFavorecidasRef.current,
      });
    } catch (e) {
      activo.current = false;
      void cerrarGrabacion(false);
      if (e instanceof Error && /sin-permiso/.test(e.message)) throw new Error("sin-permiso");
      throw e;
    }
    setEstado("escuchando");
  }, [alCortePropio, cerrarGrabacion]);

  /** El plugin de la comunidad dejó de escuchar. ¿Fue él, o solo una pausa? */
  const alCortar = useCallback(() => {
    if (!activo.current) return;

    if (pidioParar.current) return finalizar();
    if (Date.now() - inicio.current > MAXIMO_MS) return finalizar();

    // Si en este tramo no dijo nada, va callado; a la tercera se cierra.
    if (!tramo.current.trim()) {
      silencios.current += 1;
      if (silencios.current >= SILENCIOS_SEGUIDOS) return finalizar();
    } else {
      silencios.current = 0;
      base.current = todo();
      tramo.current = "";
    }

    // Fuera del manejador: reabrir desde dentro del propio evento no gusta.
    const mia = generacion.current;
    setTimeout(() => {
      if (!activo.current || pidioParar.current || generacion.current !== mia) return;
      void SpeechRecognition.start({
        language: IDIOMA,
        partialResults: true,
        popup: false,
        maxResults: 1,
      }).catch(() => finalizar());
    }, 0);
  }, [finalizar]);

  /** El motor de antes, por si el APK todavía no trae el plugin propio. */
  const iniciarPlugin = useCallback(async () => {
    const { available } = await SpeechRecognition.available();
    if (!available) throw new Error("sin-reconocedor");

    const permiso = await SpeechRecognition.checkPermissions();
    if (permiso.speechRecognition !== "granted") {
      const pedido = await SpeechRecognition.requestPermissions();
      if (pedido.speechRecognition !== "granted") throw new Error("sin-permiso");
    }

    await SpeechRecognition.removeAllListeners();
    await SpeechRecognition.addListener("partialResults", (datos) => {
      const t = datos.matches?.[0] ?? "";
      if (!t) return;
      tramo.current = t;
      setParcial(todo());
    });
    await SpeechRecognition.addListener("listeningState", (d) => {
      if (d.status === "stopped") alCortar();
    });

    motor.current = "plugin";
    activo.current = true;
    await SpeechRecognition.start({
      language: IDIOMA,
      partialResults: true,
      popup: false,
      maxResults: 1,
    });
    setEstado("escuchando");
  }, [alCortar]);

  const iniciar = useCallback(async () => {
    if (activo.current) return;
    setError(null);
    setParcial("");
    base.current = "";
    tramo.current = "";
    pidioParar.current = false;
    silencios.current = 0;
    erroresDuros.current = 0;
    inicio.current = Date.now();
    setEstado("pidiendo");

    try {
      if (esNativo) {
        try {
          await iniciarPropio();
        } catch (e) {
          // Un APK viejo no trae el plugin propio: el motor de siempre.
          if (!esPluginAusente(e)) throw e;
          await iniciarPlugin();
        }
        return;
      }

      const r = crearWeb();
      if (!r) throw new Error("sin-reconocedor");
      r.lang = IDIOMA;
      r.continuous = true;
      r.interimResults = true;
      r.onresult = (e) => {
        const ev = e as { results: ArrayLike<ArrayLike<{ transcript: string }>> };
        let t = "";
        for (let i = 0; i < ev.results.length; i++) t += ev.results[i][0].transcript;
        tramo.current = t;
        setParcial(todo());
      };
      r.onerror = () => finalizar();
      r.onend = () => finalizar();
      motor.current = "web";
      web.current = r;
      activo.current = true;
      r.start();
      setEstado("escuchando");
    } catch (e) {
      soltar();
      setEstado("error");
      const causa = e instanceof Error ? e.message : "";
      setError(
        causa === "sin-permiso"
          ? "Falta el permiso del micrófono. Actívalo en Ajustes de Android → Don Pio → Permisos."
          : causa === "sin-reconocedor"
            ? esNativo
              ? "Este teléfono no tiene reconocimiento de voz. Puedes escribirlo con el botón del teclado."
              : "Este navegador no reconoce voz. En el teléfono sí funciona."
            : "No se pudo abrir el micrófono. Puedes escribirlo con el botón del teclado.",
      );
    }
  }, [finalizar, iniciarPlugin, iniciarPropio, soltar]);

  /**
   * Pulsó «Ya terminé»: pide que el motor cierre el tramo para recibir
   * `onResults`, que suele ser más correcto que el último parcial. No se
   * espera su promesa: si el servicio se cuelga, el temporizador conserva el
   * texto parcial y termina igual.
   */
  const detener = useCallback(() => {
    if (!activo.current) return;
    pidioParar.current = true;
    if (motor.current === "propio") {
      void ReconocedorNativo.detener().catch(() => {});
    } else if (motor.current === "plugin" && esNativo) {
      void SpeechRecognition.stop().catch(() => {});
    } else if (motor.current === "web") {
      web.current?.stop();
    }
    cierreManual.current = window.setTimeout(finalizar, 1300);
  }, [finalizar]);

  /** Salir sin usar lo dictado (cambió de pantalla, por ejemplo). */
  const cancelar = useCallback(() => {
    if (!activo.current) return;
    pidioParar.current = true;
    base.current = "";
    tramo.current = "";
    if (motor.current === "plugin" && esNativo) void SpeechRecognition.stop().catch(() => {});
    soltar();
    void cerrarGrabacion(false);
    setEstado("inactivo");
    setParcial("");
  }, [soltar, cerrarGrabacion]);

  return { estado, parcial, error, iniciar, detener, cancelar };
}
