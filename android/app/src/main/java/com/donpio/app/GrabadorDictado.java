package com.donpio.app;

import android.content.ContentResolver;
import android.content.ContentUris;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaFormat;
import android.media.MediaMuxer;
import android.media.MediaRecorder;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.MediaStore;
import android.system.ErrnoException;
import android.system.Os;
import android.system.OsConstants;

import java.io.IOException;
import java.io.OutputStream;
import java.nio.ByteBuffer;

/**
 * Graba el audio de un dictado entero y se lo va pasando al reconocedor.
 *
 * Por qué así y no de otra forma: el micrófono lo puede tener uno solo. Si
 * la app grabara por su cuenta mientras el servicio de voz de Google escucha,
 * en muchos teléfonos uno de los dos recibe silencio — y el que pierde suele
 * ser el reconocedor, o sea, el dictado. Desde Android 13 el reconocedor
 * acepta que le den el audio ya abierto (EXTRA_AUDIO_SOURCE): aquí se abre el
 * micrófono **una vez por dictado**, cada fragmento va al archivo y, por una
 * tubería, al tramo de escucha que esté abierto en ese momento.
 *
 * De paso, el archivo guarda también lo que se dice **entre** tramos, cuando
 * el reconocedor se cerró por una pausa y todavía no se reabrió: justo las
 * palabras que se perdían.
 *
 * El audio se comprime a AAC mono de 16 kHz (~3 KB por segundo: un dictado
 * de 8 s pesa unos 25 KB) y se guarda en Documentos/DonPio/Audios, una
 * carpeta pública que se ve desde el gestor de archivos y desde el PC, y que
 * no se borra si se desinstala la app.
 */
class GrabadorDictado {

    static final int FRECUENCIA = 16000;
    static final String CARPETA = "Documents/DonPio/Audios";

    /** Por debajo de esto (en amplitud de 16 bits) es ruido de fondo, no voz. */
    private static final double UMBRAL_VOZ = 900;
    private static final int BITRATE = 24000;

    private final Context contexto;
    private final String nombre;

    private AudioRecord microfono;
    private MediaCodec codificador;
    private MediaMuxer muxer;
    private ParcelFileDescriptor archivoFd;
    private Uri uri;
    private int pista = -1;
    private boolean muxerIniciado = false;

    private Thread hiloGrabar;
    private volatile boolean grabando = false;

    /**
     * El extremo de escritura de la tubería del tramo abierto. Se escribe en
     * modo **no bloqueante**: si el reconocedor ya cerró el tramo o lee más
     * lento, ese fragmento se le descarta a él, pero el hilo de grabar nunca
     * se queda esperando — un hilo de grabar bloqueado sería un hueco en el
     * archivo, y de paso en el dictado.
     */
    private final Object candado = new Object();
    private ParcelFileDescriptor tuberia;

    private long inicioMs;
    private long muestrasConVoz = 0;
    private long muestrasTotales = 0;

    GrabadorDictado(Context contexto, String nombre) {
        this.contexto = contexto;
        this.nombre = nombre;
    }

    /** Abre micrófono, codificador y archivo. Lanza si algo falla: no queda nada a medias. */
    void iniciar() throws IOException {
        int minimo = AudioRecord.getMinBufferSize(
            FRECUENCIA, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT
        );
        try {
            microfono = new AudioRecord(
                MediaRecorder.AudioSource.VOICE_RECOGNITION,
                FRECUENCIA,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
                Math.max(minimo, FRECUENCIA) * 2
            );
        } catch (SecurityException e) {
            throw new IOException("sin-permiso");
        }
        if (microfono.getState() != AudioRecord.STATE_INITIALIZED) {
            liberar(true);
            throw new IOException("microfono-no-disponible");
        }

        MediaFormat formato = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_AAC, FRECUENCIA, 1);
        formato.setInteger(MediaFormat.KEY_AAC_PROFILE, MediaCodecInfo.CodecProfileLevel.AACObjectLC);
        formato.setInteger(MediaFormat.KEY_BIT_RATE, BITRATE);
        formato.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 8192);
        codificador = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_AAC);
        codificador.configure(formato, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);

        ContentValues valores = new ContentValues();
        valores.put(MediaStore.MediaColumns.DISPLAY_NAME, nombre);
        valores.put(MediaStore.MediaColumns.MIME_TYPE, "audio/mp4");
        valores.put(MediaStore.MediaColumns.RELATIVE_PATH, CARPETA);
        valores.put(MediaStore.MediaColumns.IS_PENDING, 1);
        ContentResolver cr = contexto.getContentResolver();
        uri = cr.insert(MediaStore.Files.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY), valores);
        if (uri == null) {
            liberar(true);
            throw new IOException("no-se-pudo-crear-el-archivo");
        }
        archivoFd = cr.openFileDescriptor(uri, "rw");
        if (archivoFd == null) {
            liberar(true);
            throw new IOException("no-se-pudo-abrir-el-archivo");
        }
        muxer = new MediaMuxer(archivoFd.getFileDescriptor(), MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4);

        codificador.start();
        microfono.startRecording();
        inicioMs = System.currentTimeMillis();
        grabando = true;

        hiloGrabar = new Thread(this::bucleGrabar, "DonPio-grabar");
        hiloGrabar.setDaemon(true);
        hiloGrabar.start();
    }

    /**
     * Una tubería nueva para el tramo de escucha que está por abrirse. La
     * anterior se cierra: ese tramo ya terminó. El extremo de lectura es el
     * que va en el Intent del reconocedor.
     */
    ParcelFileDescriptor nuevaTuberia() throws IOException {
        ParcelFileDescriptor[] par = ParcelFileDescriptor.createPipe();
        try {
            Os.fcntlInt(par[1].getFileDescriptor(), OsConstants.F_SETFL, OsConstants.O_NONBLOCK);
        } catch (ErrnoException e) {
            par[0].close();
            par[1].close();
            throw new IOException("tuberia");
        }
        synchronized (candado) {
            cerrarTuberia();
            tuberia = par[1];
        }
        return par[0];
    }

    /** El tramo terminó: que nadie siga escribiendo en una tubería sin lector. */
    void soltarTuberia() {
        synchronized (candado) {
            cerrarTuberia();
        }
    }

    private void cerrarTuberia() {
        if (tuberia != null) {
            try {
                tuberia.close();
            } catch (IOException ignorada) {}
            tuberia = null;
        }
    }

    private void alReconocedor(byte[] pcm, int largo) {
        synchronized (candado) {
            if (tuberia == null) return;
            int hecho = 0;
            try {
                while (hecho < largo) {
                    hecho += Os.write(tuberia.getFileDescriptor(), pcm, hecho, largo - hecho);
                }
            } catch (ErrnoException e) {
                // EAGAIN: la tubería está llena (el reconocedor no lee) → se
                // descarta este fragmento para él. Cualquier otro (EPIPE: cerró
                // su lado) → el tramo terminó, se suelta la tubería.
                if (e.errno != OsConstants.EAGAIN) cerrarTuberia();
            } catch (Exception e) {
                cerrarTuberia();
            }
        }
    }

    private void bucleGrabar() {
        byte[] trozo = new byte[2048];
        MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
        long muestras = 0;
        while (grabando) {
            int leidos = microfono.read(trozo, 0, trozo.length);
            if (leidos <= 0) continue;
            medirVoz(trozo, leidos);
            alReconocedor(trozo, leidos);
            meterEnCodificador(trozo, leidos, muestras, info);
            muestras += leidos / 2;
            sacarDelCodificador(info, false);
        }
        enviarFin(muestras, info);
        sacarDelCodificador(info, true);
    }

    private long aMicrosegundos(long muestras) {
        return muestras * 1_000_000L / FRECUENCIA;
    }

    private void medirVoz(byte[] pcm, int largo) {
        for (int i = 0; i + 1 < largo; i += 2) {
            int muestra = (short) ((pcm[i] & 0xff) | (pcm[i + 1] << 8));
            if (Math.abs(muestra) > UMBRAL_VOZ) muestrasConVoz++;
        }
        muestrasTotales += largo / 2;
    }

    private void meterEnCodificador(byte[] pcm, int largo, long muestraInicial, MediaCodec.BufferInfo info) {
        int desplazamiento = 0;
        int intentos = 0;
        while (desplazamiento < largo) {
            int indice = codificador.dequeueInputBuffer(10_000);
            if (indice < 0) {
                // Sin sitio en la entrada: vaciar la salida y reintentar un
                // poco. Si el codificador no responde, se pierde este trozo
                // antes que colgar la grabación.
                sacarDelCodificador(info, false);
                if (++intentos > 20) return;
                continue;
            }
            ByteBuffer entrada = codificador.getInputBuffer(indice);
            if (entrada == null) return;
            entrada.clear();
            int cuanto = Math.min(entrada.remaining(), largo - desplazamiento);
            entrada.put(pcm, desplazamiento, cuanto);
            long tiempoUs = aMicrosegundos(muestraInicial + desplazamiento / 2);
            codificador.queueInputBuffer(indice, 0, cuanto, tiempoUs, 0);
            desplazamiento += cuanto;
        }
    }

    private void enviarFin(long muestras, MediaCodec.BufferInfo info) {
        for (int intento = 0; intento < 50; intento++) {
            int indice = codificador.dequeueInputBuffer(10_000);
            if (indice >= 0) {
                codificador.queueInputBuffer(
                    indice, 0, 0, aMicrosegundos(muestras), MediaCodec.BUFFER_FLAG_END_OF_STREAM
                );
                return;
            }
            sacarDelCodificador(info, false);
        }
    }

    private void sacarDelCodificador(MediaCodec.BufferInfo info, boolean hastaElFinal) {
        int esperas = 0;
        while (true) {
            int indice = codificador.dequeueOutputBuffer(info, hastaElFinal ? 10_000 : 0);
            if (indice == MediaCodec.INFO_TRY_AGAIN_LATER) {
                // Al cerrar se espera el fin de flujo, pero nunca para siempre.
                if (!hastaElFinal || ++esperas > 100) return;
                continue;
            }
            if (indice == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                if (!muxerIniciado) {
                    pista = muxer.addTrack(codificador.getOutputFormat());
                    muxer.start();
                    muxerIniciado = true;
                }
                continue;
            }
            if (indice < 0) continue;
            ByteBuffer salida = codificador.getOutputBuffer(indice);
            boolean esConfig = (info.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0;
            if (salida != null && info.size > 0 && muxerIniciado && !esConfig) {
                salida.position(info.offset);
                salida.limit(info.offset + info.size);
                muxer.writeSampleData(pista, salida, info);
            }
            codificador.releaseOutputBuffer(indice, false);
            if ((info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) return;
        }
    }

    /** Cuánto lleva grabado, en milisegundos. */
    long duracionMs() {
        return System.currentTimeMillis() - inicioMs;
    }

    /** Milisegundos en los que el micrófono oyó algo más fuerte que el ruido de fondo. */
    long msConVoz() {
        return muestrasConVoz * 1000L / FRECUENCIA;
    }

    /**
     * Cierra el archivo y lo deja visible. Devuelve falso si no llegó a
     * grabarse nada útil (el archivo vacío se borra).
     */
    boolean terminar() {
        detenerHilos();
        boolean util = muxerIniciado && muestrasTotales > FRECUENCIA / 4;
        liberar(!util);
        if (util && uri != null) {
            ContentValues listo = new ContentValues();
            listo.put(MediaStore.MediaColumns.IS_PENDING, 0);
            try {
                contexto.getContentResolver().update(uri, listo, null, null);
            } catch (Exception ignorada) {}
        }
        return util;
    }

    /** Para todo y borra el archivo: el dictado se abandonó. */
    void cancelar() {
        detenerHilos();
        liberar(true);
    }

    private void detenerHilos() {
        grabando = false;
        try {
            if (microfono != null) microfono.stop();
        } catch (Exception ignorada) {}
        unirse(hiloGrabar);
        soltarTuberia();
    }

    private static void unirse(Thread hilo) {
        if (hilo == null) return;
        try {
            hilo.join(2000);
        } catch (InterruptedException ignorada) {}
    }

    private void liberar(boolean borrarArchivo) {
        try {
            if (codificador != null) {
                codificador.stop();
            }
        } catch (Exception ignorada) {}
        try {
            if (codificador != null) codificador.release();
        } catch (Exception ignorada) {}
        codificador = null;
        try {
            if (muxer != null && muxerIniciado) muxer.stop();
        } catch (Exception ignorada) {}
        try {
            if (muxer != null) muxer.release();
        } catch (Exception ignorada) {}
        muxer = null;
        try {
            if (microfono != null) microfono.release();
        } catch (Exception ignorada) {}
        microfono = null;
        try {
            if (archivoFd != null) archivoFd.close();
        } catch (IOException ignorada) {}
        archivoFd = null;
        if (borrarArchivo && uri != null) {
            try {
                contexto.getContentResolver().delete(uri, null, null);
            } catch (Exception ignorada) {}
            uri = null;
        }
    }

    /**
     * Borra los audios de la carpeta más viejos que `dias`. Solo puede tocar
     * los que creó esta instalación de la app (MediaStore no deja borrar los
     * de otra): tras reinstalar, los de antes se quedan, que es lo seguro.
     */
    static int borrarViejos(Context contexto, int dias) {
        if (dias <= 0) return 0;
        long limiteSeg = System.currentTimeMillis() / 1000L - dias * 86_400L;
        Uri coleccion = MediaStore.Files.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY);
        String[] columnas = { MediaStore.MediaColumns._ID };
        String filtro = MediaStore.MediaColumns.RELATIVE_PATH + "=? AND "
            + MediaStore.MediaColumns.DATE_ADDED + "<?";
        String[] args = { CARPETA + "/", String.valueOf(limiteSeg) };
        int borrados = 0;
        ContentResolver cr = contexto.getContentResolver();
        try (Cursor c = cr.query(coleccion, columnas, filtro, args, null)) {
            if (c == null) return 0;
            while (c.moveToNext()) {
                Uri u = ContentUris.withAppendedId(coleccion, c.getLong(0));
                try {
                    borrados += cr.delete(u, null, null);
                } catch (Exception ignorada) {}
            }
        } catch (Exception ignorada) {}
        return borrados;
    }

    /**
     * Escribe un archivo de texto en Documentos/DonPio (el registro de
     * dictados para estudiar). Si ya existe uno con ese nombre creado por esta
     * instalación, se reemplaza.
     */
    static String escribirDocumento(Context contexto, String subcarpeta, String nombreArchivo, String texto)
        throws IOException {
        ContentResolver cr = contexto.getContentResolver();
        Uri coleccion = MediaStore.Files.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY);
        String carpeta = "Documents/DonPio/" + (subcarpeta.isEmpty() ? "" : subcarpeta + "/");
        try (Cursor c = cr.query(
            coleccion,
            new String[] { MediaStore.MediaColumns._ID },
            MediaStore.MediaColumns.RELATIVE_PATH + "=? AND " + MediaStore.MediaColumns.DISPLAY_NAME + "=?",
            new String[] { carpeta, nombreArchivo },
            null
        )) {
            if (c != null) {
                while (c.moveToNext()) {
                    try {
                        cr.delete(ContentUris.withAppendedId(coleccion, c.getLong(0)), null, null);
                    } catch (Exception ignorada) {}
                }
            }
        }
        ContentValues valores = new ContentValues();
        valores.put(MediaStore.MediaColumns.DISPLAY_NAME, nombreArchivo);
        valores.put(MediaStore.MediaColumns.MIME_TYPE, "text/plain");
        valores.put(MediaStore.MediaColumns.RELATIVE_PATH, carpeta);
        Uri u = cr.insert(coleccion, valores);
        if (u == null) throw new IOException("no-se-pudo-crear-el-archivo");
        try (OutputStream out = cr.openOutputStream(u, "w")) {
            if (out == null) throw new IOException("no-se-pudo-abrir-el-archivo");
            out.write(texto.getBytes(java.nio.charset.StandardCharsets.UTF_8));
        }
        return carpeta + nombreArchivo;
    }
}
