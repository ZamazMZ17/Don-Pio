import { useEffect, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { Filesystem, Directory, Encoding } from "@capacitor/filesystem";
import { Share } from "@capacitor/share";
import { hoyISO, sumarDias } from "../lib/fecha";
import { useAjuste, useAjusteBool } from "../lib/ganchos";
import { esNativo } from "../lib/plataforma";
import { avisoAtencion, avisoGuardado } from "../lib/aviso";
import {
  CLAVE_AUDIO_AUTO_APAGADO,
  CLAVE_DIAS_AUDIO,
  CLAVE_GUARDAR_AUDIO,
  guardarAjuste,
} from "../voz/ajustes";
import { ReconocedorNativo } from "../voz/reconocedorNativo";
import { NOMBRE_CAMPO, precisionDictado, registroJsonl } from "../voz/registroDictados";
import { Interruptor, S, Segmentado } from "../ui/base";

/**
 * Ajustes → Audios del dictado.
 *
 * Es la parte de la app que **aprende de sus errores**: cada dictado guarda lo
 * que se oyó, lo que se entendió y lo que él tuvo que corregir, y —si el
 * teléfono lo permite— el audio. Aquí se ve cómo le va al dictado y se saca
 * todo a un archivo para estudiarlo.
 */
export function AjustesDictado() {
  const guardar = useAjusteBool(CLAVE_GUARDAR_AUDIO, true);
  const autoApagado = useAjusteBool(CLAVE_AUDIO_AUTO_APAGADO);
  const dias = useAjuste(CLAVE_DIAS_AUDIO, "60");
  const [sdk, setSdk] = useState<number | null>(null);
  const [exportando, setExportando] = useState(false);
  const [mensaje, setMensaje] = useState<{ texto: string; error: boolean } | null>(null);

  // Qué Android tiene: la grabación necesita el 13 o más nuevo. Un APK viejo
  // sin este método contesta con error y se trata como «no disponible».
  useEffect(() => {
    if (!esNativo) return;
    void ReconocedorNativo.grabacionDisponible()
      .then((r) => setSdk(r.sdk))
      .catch(() => setSdk(0));
  }, []);

  const desde = sumarDias(hoyISO(), -30);
  const precision = useLiveQuery(() => precisionDictado(desde), [desde]);

  const exportar = async () => {
    setExportando(true);
    setMensaje(null);
    try {
      const texto = await registroJsonl();
      const nombre = `dictados-${hoyISO()}.jsonl`;
      if (!esNativo) {
        const url = URL.createObjectURL(new Blob([texto], { type: "application/x-ndjson" }));
        const a = document.createElement("a");
        a.href = url;
        a.download = nombre;
        a.click();
        URL.revokeObjectURL(url);
        setMensaje({ texto: "Descargado.", error: false });
        return;
      }
      try {
        // Al lado de los audios, en Documentos/DonPio.
        const { ruta } = await ReconocedorNativo.escribirDocumento({ nombre, texto });
        avisoGuardado();
        setMensaje({ texto: `Guardado en ${ruta.replace("Documents/", "Documentos/")}.`, error: false });
      } catch {
        // Android viejo o APK sin el método: se comparte como el respaldo.
        const { uri } = await Filesystem.writeFile({
          path: nombre,
          data: texto,
          directory: Directory.Cache,
          encoding: Encoding.UTF8,
        });
        await Share.share({ title: "Dictados de Don Pio", dialogTitle: "Compartir dictados", url: uri });
      }
    } catch {
      avisoAtencion();
      setMensaje({ texto: "No se pudo armar el registro.", error: true });
    } finally {
      setExportando(false);
    }
  };

  const estado = !esNativo
    ? "En el navegador no se graba audio; en el teléfono sí."
    : sdk === null
      ? ""
      : sdk < 33
        ? "Este teléfono tiene una versión de Android anterior a la 13, que no deja grabar y reconocer a la vez: no se guarda el audio. Lo que dictas y lo que corriges sí se sigue registrando."
        : autoApagado && !guardar
          ? "Se apagó sola: en este teléfono el reconocedor dejaba de entender cuando se grababa el audio. Puedes volver a encenderla para probar de nuevo."
          : "";

  const porcentaje =
    precision && precision.confirmados > 0
      ? Math.round((precision.sinCorregir / precision.confirmados) * 100)
      : null;

  return (
    <div style={{ ...S.tarjeta, borderRadius: 12, padding: 16, display: "flex", flexDirection: "column", gap: 12 }}>
      <div>
        <div style={{ ...S.rotulo, marginBottom: 4 }}>Audios del dictado</div>
        <div style={{ fontSize: 14, color: "var(--texto-3)", lineHeight: 1.5 }}>
          Cada dictado con el botón de voz se guarda en el teléfono, en{" "}
          <b style={{ color: "var(--texto-2)" }}>Documentos › DonPio › Audios</b>, junto con lo que la
          app entendió y lo que tuviste que corregir. Sirve para estudiar dónde se equivoca y
          mejorarla. No sale del teléfono.
        </div>
      </div>

      {estado && (
        <div style={{ fontSize: 13, color: "var(--ambar)", lineHeight: 1.5 }}>{estado}</div>
      )}

      <Interruptor
        activo={guardar}
        onCambio={() => {
          void guardarAjuste(CLAVE_GUARDAR_AUDIO, guardar ? "0" : "1");
          if (!guardar) void guardarAjuste(CLAVE_AUDIO_AUTO_APAGADO, "0");
        }}
        etiqueta="Guardar el audio de cada dictado"
      />

      {guardar && (
        <div>
          <div style={{ fontSize: 13, color: "var(--texto-3)", marginBottom: 6 }}>
            Se borran solos después de
          </div>
          <Segmentado
            opciones={[
              { valor: "30", etiqueta: "30 días" },
              { valor: "60", etiqueta: "60 días" },
              { valor: "90", etiqueta: "90 días" },
            ]}
            valor={["30", "60", "90"].includes(dias) ? dias : "60"}
            onCambio={(v) => void guardarAjuste(CLAVE_DIAS_AUDIO, v)}
          />
        </div>
      )}

      {/* Cómo le va al dictado: lo que la app ha aprendido de sus errores. */}
      <div
        style={{
          background: "var(--hundido)",
          borderRadius: "var(--radio)",
          padding: "12px 14px",
          fontSize: 14,
          color: "var(--texto-2)",
          lineHeight: 1.5,
        }}
      >
        {porcentaje === null ? (
          "Todavía no hay dictados confirmados en los últimos 30 días."
        ) : (
          <>
            Últimos 30 días: <b>{precision!.confirmados}</b>{" "}
            {precision!.confirmados === 1 ? "dictado confirmado" : "dictados confirmados"},{" "}
            <b style={{ color: porcentaje >= 70 ? "var(--verde)" : "var(--ambar)" }}>{porcentaje}%</b>{" "}
            sin corregir nada.
            {precision!.campos.length > 0 && (
              <div style={{ marginTop: 4, color: "var(--texto-3)" }}>
                Lo que más corriges:{" "}
                {precision!.campos
                  .slice(0, 3)
                  .map((c) => `${NOMBRE_CAMPO[c.campo] ?? c.campo} (${c.veces})`)
                  .join(", ")}
                .
              </div>
            )}
            {precision!.perdidos > 0 && (
              <div style={{ marginTop: 4, color: "var(--texto-3)" }}>
                {precision!.perdidos} {precision!.perdidos === 1 ? "dictado se perdió" : "dictados se perdieron"}{" "}
                (descartados o sin entender).
              </div>
            )}
          </>
        )}
      </div>

      <button
        onClick={() => void exportar()}
        disabled={exportando}
        className="toque"
        style={{
          height: 52,
          width: "100%",
          borderRadius: "var(--radio-pill)",
          background: "var(--hundido)",
          color: "var(--texto-2)",
          fontSize: 15,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          opacity: exportando ? 0.6 : 1,
        }}
      >
        {exportando ? "Armando…" : "Guardar el registro para estudiar"}
      </button>
      {mensaje && (
        <div
          style={{
            fontSize: 13,
            color: mensaje.error ? "var(--rojo)" : "var(--verde)",
            lineHeight: 1.5,
          }}
        >
          {mensaje.texto}
        </div>
      )}
    </div>
  );
}
