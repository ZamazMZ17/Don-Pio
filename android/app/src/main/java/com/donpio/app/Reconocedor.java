package com.donpio.app;

import android.Manifest;
import android.content.Intent;
import android.media.AudioFormat;
import android.os.Bundle;
import android.os.Build;
import android.os.ParcelFileDescriptor;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;

import com.getcapacitor.JSObject;
import com.getcapacitor.JSArray;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.io.IOException;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.Locale;

/**
 * Reconocedor de voz propio, con el control fino que el plugin de la
 * comunidad no expone.
 *
 * Lo que arregla, y por qué existe:
 *
 * - Los tiempos de silencio se piden largos (EXTRA_SPEECH_INPUT_*): el
 *   repartidor dicta con pausas y el reconocedor por defecto corta a los ~2
 *   segundos. Cada corte obliga a reabrir la escucha, y en ese hueco se
 *   pierden palabras — de ahí los dictados que llegaban a medias.
 *
 * - EXTRA_PREFER_OFFLINE: con el paquete de voz en español descargado, el
 *   reconocimiento corre en el teléfono. Sin esto, con señal débil el
 *   servicio intenta ir a la red y se queda pensando varios segundos — la
 *   demora que se siente al dictar. Si el teléfono no tiene el paquete, el
 *   lado JS reintenta sin esta bandera.
 *
 * - Se emite también el resultado FINAL de cada tramo (onResults), no solo
 *   los parciales: el servicio corrige la frase completa al cerrarla y esa
 *   versión es mejor que el último parcial.
 *
 * - Cada arranque crea un SpeechRecognizer nuevo: reutilizar la instancia
 *   tras un error deja al servicio "ocupado" (ERROR_RECOGNIZER_BUSY) y es la
 *   causa clásica de "le hablo y no pasa nada".
 */
@CapacitorPlugin(
    name = "Reconocedor",
    permissions = @Permission(strings = { Manifest.permission.RECORD_AUDIO }, alias = "microfono")
)
public class Reconocedor extends Plugin {

    private SpeechRecognizer reconocedor;

    /**
     * El audio del dictado en curso (ver GrabadorDictado). Vive de una punta a
     * la otra del dictado, a través de todos sus tramos de escucha: cada tramo
     * recibe su tubería con el mismo sonido que va al archivo.
     */
    private volatile GrabadorDictado grabador;
    private volatile String archivoGrabando;
    /** El extremo de lectura que se le dio al tramo abierto. */
    private ParcelFileDescriptor lecturaTramo;

    /** Desde Android 13 el reconocedor acepta que le den el audio ya abierto. */
    private static boolean puedeGrabar() {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU;
    }

    @PluginMethod
    public void disponible(PluginCall call) {
        JSObject r = new JSObject();
        r.put("disponible", SpeechRecognizer.isRecognitionAvailable(getContext()));
        call.resolve(r);
    }

    @PluginMethod
    public void iniciar(PluginCall call) {
        if (getPermissionState("microfono") != PermissionState.GRANTED) {
            requestPermissionForAlias("microfono", call, "alPermiso");
            return;
        }
        arrancar(call);
    }

    @PermissionCallback
    private void alPermiso(PluginCall call) {
        if (getPermissionState("microfono") == PermissionState.GRANTED) {
            arrancar(call);
        } else {
            call.reject("sin-permiso");
        }
    }

    private void arrancar(PluginCall call) {
        String idioma = call.getString("idioma", "es-PE");
        boolean preferirOffline = Boolean.TRUE.equals(call.getBoolean("preferirOffline", false));
        int silencioMs = call.getInt("silencioMs", 4000);

        Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
        intent.putExtra(
            RecognizerIntent.EXTRA_LANGUAGE_MODEL,
            RecognizerIntent.LANGUAGE_MODEL_FREE_FORM
        );
        intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, idioma);
        intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_PREFERENCE, idioma);
        intent.putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, getContext().getPackageName());
        intent.putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true);
        intent.putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1);
        intent.putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, preferirOffline);
        // Son sugerencias — el servicio puede ignorarlas — pero donde se
        // respetan, la escucha aguanta las pausas del dictado real.
        intent.putExtra(
            RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS,
            silencioMs
        );
        intent.putExtra(
            RecognizerIntent.EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS,
            silencioMs
        );
        intent.putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_MINIMUM_LENGTH_MILLIS, 2000);

        /*
         * Los nombres de las tiendas viven solo en IndexedDB y se mandan al
         * reconocedor como contexto, no a una IA de la app. Android 13+ puede
         * usar estas frases para distinguir «Ayde» de «aire» o «Oxxa» de
         * «oxa». En versiones anteriores simplemente se ignoran.
         */
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            JSArray recibidas = call.getArray("frasesFavorecidas", new JSArray());
            ArrayList<String> frases = new ArrayList<>();
            for (int i = 0; i < recibidas.length() && frases.size() < 120; i++) {
                String frase = recibidas.optString(i, "").trim();
                if (!frase.isEmpty()) frases.add(frase);
            }
            if (!frases.isEmpty()) {
                intent.putStringArrayListExtra(RecognizerIntent.EXTRA_BIASING_STRINGS, frases);
                intent.putExtra(RecognizerIntent.EXTRA_ENABLE_BIASING_DEVICE_CONTEXT, true);
            }
        }

        /*
         * Con el dictado grabándose, el reconocedor no abre el micrófono: lee
         * el mismo sonido que va al archivo, por una tubería nueva para este
         * tramo. Si algo falla al crearla, el tramo sigue sin ella — mejor un
         * dictado sin audio guardado que un dictado que no oye.
         */
        if (grabador != null && puedeGrabar()) {
            try {
                cerrarLecturaTramo();
                lecturaTramo = grabador.nuevaTuberia();
                intent.putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE, lecturaTramo);
                intent.putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_CHANNEL_COUNT, 1);
                intent.putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_ENCODING, AudioFormat.ENCODING_PCM_16BIT);
                intent.putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_SAMPLING_RATE, GrabadorDictado.FRECUENCIA);
            } catch (IOException e) {
                cerrarLecturaTramo();
            }
        }

        // SpeechRecognizer exige el hilo principal, para crear y para todo.
        getActivity().runOnUiThread(() -> {
            try {
                soltarReconocedor();
                reconocedor = SpeechRecognizer.createSpeechRecognizer(getContext());
                reconocedor.setRecognitionListener(new Oyente());
                reconocedor.startListening(intent);
                call.resolve();
            } catch (Exception e) {
                call.reject("no-se-pudo-abrir");
            }
        });
    }

    @PluginMethod
    public void detener(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            if (reconocedor != null) {
                try {
                    reconocedor.stopListening();
                } catch (Exception ignorada) {}
            }
            call.resolve();
        });
    }

    @PluginMethod
    public void cancelar(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            soltarReconocedor();
            call.resolve();
        });
    }

    /* ── Grabación del audio del dictado ─────────────────────────────── */

    @PluginMethod
    public void grabacionDisponible(PluginCall call) {
        JSObject r = new JSObject();
        r.put("disponible", puedeGrabar());
        r.put("sdk", Build.VERSION.SDK_INT);
        call.resolve(r);
    }

    /**
     * Empieza a grabar un dictado. Se llama antes del primer tramo de
     * escucha. Nunca rechaza: si no se puede grabar, responde `activa: false`
     * con el motivo, y el dictado sigue como siempre, sin audio.
     */
    @PluginMethod
    public void grabacionIniciar(PluginCall call) {
        JSObject r = new JSObject();
        if (!puedeGrabar()) {
            r.put("activa", false);
            r.put("motivo", "version");
            call.resolve(r);
            return;
        }
        if (getPermissionState("microfono") != PermissionState.GRANTED) {
            r.put("activa", false);
            r.put("motivo", "permiso");
            call.resolve(r);
            return;
        }
        detenerGrabacion(false);

        int dias = call.getInt("dias", 60);
        new Thread(() -> GrabadorDictado.borrarViejos(getContext(), dias), "DonPio-limpiar").start();

        String nombre = "dictado-"
            + new SimpleDateFormat("yyyy-MM-dd_HH-mm-ss", Locale.US).format(new Date())
            + ".m4a";
        GrabadorDictado g = new GrabadorDictado(getContext(), nombre);
        try {
            g.iniciar();
            grabador = g;
            archivoGrabando = nombre;
            r.put("activa", true);
            r.put("archivo", nombre);
        } catch (IOException e) {
            r.put("activa", false);
            r.put("motivo", e.getMessage() == null ? "error" : e.getMessage());
        }
        call.resolve(r);
    }

    /** Cierra el archivo del dictado y dice cómo quedó. */
    @PluginMethod
    public void grabacionTerminar(PluginCall call) {
        call.resolve(detenerGrabacion(true));
    }

    /** El dictado se abandonó: se para y se borra el archivo. */
    @PluginMethod
    public void grabacionCancelar(PluginCall call) {
        detenerGrabacion(false);
        call.resolve();
    }

    private JSObject detenerGrabacion(boolean guardar) {
        JSObject r = new JSObject();
        GrabadorDictado g = grabador;
        String nombre = archivoGrabando;
        grabador = null;
        archivoGrabando = null;
        cerrarLecturaTramo();
        if (g == null) return r;
        r.put("duracionMs", g.duracionMs());
        r.put("msConVoz", g.msConVoz());
        if (guardar) {
            if (g.terminar()) r.put("archivo", nombre);
        } else {
            g.cancelar();
        }
        return r;
    }

    private void cerrarLecturaTramo() {
        if (lecturaTramo != null) {
            try {
                lecturaTramo.close();
            } catch (IOException ignorada) {}
            lecturaTramo = null;
        }
    }

    /**
     * Fin del tramo: deja de alimentar al reconocedor hasta el siguiente. Corre
     * en el hilo principal; la tubería de lectura la cierra el próximo
     * `arrancar` o el fin del dictado, desde el hilo del plugin.
     */
    private void finDeTramo() {
        GrabadorDictado g = grabador;
        if (g != null) g.soltarTuberia();
    }

    /**
     * Escribe un texto en Documentos/DonPio — el registro de dictados para
     * estudiarlos junto con sus audios.
     */
    @PluginMethod
    public void escribirDocumento(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            call.reject("version");
            return;
        }
        String nombre = call.getString("nombre", "dictados.jsonl");
        String texto = call.getString("texto", "");
        String subcarpeta = call.getString("carpeta", "");
        // Solo un nombre de carpeta suelto, nunca una ruta: que nadie escriba
        // fuera de Documentos/DonPio.
        if (!subcarpeta.matches("[A-Za-z0-9_-]{0,40}") || !nombre.matches("[A-Za-z0-9_.-]{1,80}")) {
            call.reject("nombre-invalido");
            return;
        }
        try {
            JSObject r = new JSObject();
            r.put("ruta", GrabadorDictado.escribirDocumento(getContext(), subcarpeta, nombre, texto));
            call.resolve(r);
        } catch (Exception e) {
            call.reject("no-se-pudo-escribir");
        }
    }

    private void soltarReconocedor() {
        if (reconocedor != null) {
            try {
                reconocedor.cancel();
                reconocedor.destroy();
            } catch (Exception ignorada) {}
            reconocedor = null;
        }
    }

    @Override
    protected void handleOnDestroy() {
        soltarReconocedor();
        detenerGrabacion(false);
    }

    private String primerTexto(Bundle resultados) {
        if (resultados == null) return "";
        ArrayList<String> lista = resultados.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
        if (lista == null || lista.isEmpty()) return "";
        String t = lista.get(0);
        return t == null ? "" : t;
    }

    private class Oyente implements RecognitionListener {
        @Override
        public void onPartialResults(Bundle parciales) {
            String texto = primerTexto(parciales);
            if (texto.isEmpty()) return;
            JSObject datos = new JSObject();
            datos.put("texto", texto);
            notifyListeners("parcial", datos);
        }

        @Override
        public void onResults(Bundle resultados) {
            finDeTramo();
            // El final del tramo, ya repasado por el servicio: suele venir
            // mejor puntuado que el último parcial. El lado JS lo acumula y
            // decide si reabrir la escucha.
            JSObject datos = new JSObject();
            datos.put("texto", primerTexto(resultados));
            datos.put("motivo", "resultado");
            notifyListeners("corte", datos);
        }

        @Override
        public void onError(int codigo) {
            finDeTramo();
            String motivo;
            switch (codigo) {
                case SpeechRecognizer.ERROR_NO_MATCH:
                case SpeechRecognizer.ERROR_SPEECH_TIMEOUT:
                    // Silencio normal entre frases, no un fallo.
                    motivo = "silencio";
                    break;
                case SpeechRecognizer.ERROR_NETWORK:
                case SpeechRecognizer.ERROR_NETWORK_TIMEOUT:
                case SpeechRecognizer.ERROR_SERVER:
                case SpeechRecognizer.ERROR_SERVER_DISCONNECTED:
                    motivo = "red";
                    break;
                case SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED:
                case SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE:
                    motivo = "idioma";
                    break;
                case SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS:
                    motivo = "permiso";
                    break;
                default:
                    motivo = "error";
            }
            JSObject datos = new JSObject();
            datos.put("texto", "");
            datos.put("motivo", motivo);
            datos.put("codigo", codigo);
            notifyListeners("corte", datos);
        }

        @Override public void onReadyForSpeech(Bundle params) {}
        @Override public void onBeginningOfSpeech() {}
        @Override public void onRmsChanged(float rmsdB) {}
        @Override public void onBufferReceived(byte[] buffer) {}
        @Override public void onEndOfSpeech() {}
        @Override public void onEvent(int eventType, Bundle params) {}
    }
}
