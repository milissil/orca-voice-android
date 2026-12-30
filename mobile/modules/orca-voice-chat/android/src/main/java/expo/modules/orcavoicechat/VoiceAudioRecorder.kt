package expo.modules.orcavoicechat

import android.content.Context
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaFormat
import android.media.MediaMuxer
import android.media.MediaRecorder
import android.media.audiofx.AutomaticGainControl
import android.media.audiofx.NoiseSuppressor
import android.net.Uri
import android.os.Process
import android.os.SystemClock
import android.util.Base64
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.min

internal class VoiceAudioRecorder(
  context: Context,
  private val emitEvent: (String, Map<String, Any?>) -> Unit
) {
  companion object {
    private const val DEFAULT_SAMPLE_RATE = 16_000
    private const val FRAME_MS = 20
    private const val MAX_AUDIO_FILE_BYTES = 48L * 1024L * 1024L
    private const val ENCODE_TIMEOUT_MS = 8_000L
    private const val STALE_CACHE_MS = 10L * 60L * 1000L
  }

  private val recCacheDir: File = File(context.cacheDir, "orca-voice-chat-rec").apply { mkdirs() }
  private val ioExecutor = Executors.newSingleThreadExecutor { runnable ->
    Thread(runnable, "OrcaVoiceRecIO").apply { isDaemon = true }
  }

  private val stateLock = Any()
  private val captureLock = Any()
  private val running = AtomicBoolean(false)
  private val monitorGeneration = AtomicLong(0L)
  private val levelEmitIntervalMs = AtomicInteger(60)
  private val emitLevelsEnabled = AtomicBoolean(true)

  private var audioRecord: AudioRecord? = null
  private var noiseSuppressor: NoiseSuppressor? = null
  private var automaticGainControl: AutomaticGainControl? = null
  private var recordThread: Thread? = null

  private var sampleRate = DEFAULT_SAMPLE_RATE
  private var hardMaxCaptureMs = 65_000L
  private var preRollRing = ByteArray(0)
  private var preRollWritePos = 0
  private var preRollCount = 0

  private var capturing = false
  private var maxDurationNotified = false
  private var activePcmFile: File? = null
  private var pcmOut: BufferedOutputStream? = null
  private var capturedPcmBytes = 0L

  fun setLevelEmitProfile(intervalMs: Int, enabled: Boolean) {
    levelEmitIntervalMs.set(intervalMs.coerceIn(40, 1_000))
    emitLevelsEnabled.set(enabled)
  }

  fun startMonitoring(
    requestedSampleRate: Int = DEFAULT_SAMPLE_RATE,
    preRollMs: Int = 500,
    levelIntervalMs: Int = 60,
    maxCaptureMs: Long = 65_000L,
    startImmediatelyCapturing: Boolean = false
  ): Map<String, Any?> {
    stop()
    cleanupStaleFiles()

    val requestedRate = requestedSampleRate.coerceIn(8_000, 48_000)
    val clampedPreRollMs = if (startImmediatelyCapturing) 0 else preRollMs.coerceIn(0, 1500)
    val clampedLevelMs = levelIntervalMs.coerceIn(40, 1_000)
    val clampedHardMaxMs = maxCaptureMs.coerceIn(10_000L, 120_000L)
    levelEmitIntervalMs.set(clampedLevelMs)

    val created = createAudioRecord(requestedRate)
      ?: return mapOf("started" to false, "error" to "recorder_init_failed")
    val (record, audioSourceName, rate) = created

    val suppressor = try {
      if (NoiseSuppressor.isAvailable()) {
        NoiseSuppressor.create(record.audioSessionId)?.apply { enabled = true }
      } else {
        null
      }
    } catch (_: Exception) {
      null
    }

    // Explicitly disable AutomaticGainControl so quiet pauses do not amplify room/fan noise.
    val agc = try {
      if (AutomaticGainControl.isAvailable()) {
        AutomaticGainControl.create(record.audioSessionId)?.apply { enabled = false }
      } else {
        null
      }
    } catch (_: Exception) {
      null
    }

    try {
      record.startRecording()
      if (record.recordingState != AudioRecord.RECORDSTATE_RECORDING) {
        releaseAudioRecord(record, suppressor, agc)
        return mapOf("started" to false, "error" to "recorder_busy")
      }
    } catch (e: Exception) {
      releaseAudioRecord(record, suppressor, agc)
      return mapOf("started" to false, "error" to (e.message ?: "recorder_start_failed"))
    }

    val preRollBytes = if (clampedPreRollMs > 0) ((rate * 2 * clampedPreRollMs) / 1000) and -2 else 0
    var immediateFile: File? = null
    var immediateOut: BufferedOutputStream? = null
    if (startImmediatelyCapturing) {
      recCacheDir.mkdirs()
      val pcmFile = File(recCacheDir, "pcm-${System.currentTimeMillis()}-${System.nanoTime()}.pcm")
      val out = try {
        BufferedOutputStream(FileOutputStream(pcmFile), 16_384)
      } catch (e: Exception) {
        releaseAudioRecord(record, suppressor, agc)
        return mapOf("started" to false, "error" to (e.message ?: "open_pcm_failed"))
      }
      immediateFile = pcmFile
      immediateOut = out
    }

    synchronized(captureLock) {
      sampleRate = rate
      hardMaxCaptureMs = clampedHardMaxMs
      preRollRing = if (preRollBytes > 0) ByteArray(preRollBytes) else ByteArray(0)
      preRollWritePos = 0
      preRollCount = 0
      capturing = startImmediatelyCapturing
      maxDurationNotified = false
      activePcmFile = immediateFile
      pcmOut = immediateOut
      capturedPcmBytes = 0L
    }

    val gen = monitorGeneration.incrementAndGet()
    running.set(true)
    val worker = Thread({
      runRecordLoop(record, suppressor, agc, rate, gen)
    }, "OrcaVoiceRecorder").apply {
      isDaemon = true
    }

    synchronized(stateLock) {
      audioRecord = record
      noiseSuppressor = suppressor
      automaticGainControl = agc
      recordThread = worker
    }

    worker.start()
    return mapOf(
      "started" to true,
      "capturing" to startImmediatelyCapturing,
      "sampleRate" to rate,
      "audioSource" to audioSourceName,
      "nsEnabled" to (suppressor?.enabled == true),
      "agcDisabled" to (agc == null || !agc.enabled)
    )
  }

  fun beginCapture(): Map<String, Any?> {
    if (!running.get()) {
      return mapOf("capturing" to false, "error" to "not_monitoring")
    }
    synchronized(captureLock) {
      if (capturing) {
        return mapOf("capturing" to true)
      }
      recCacheDir.mkdirs()
      val pcmFile = File(recCacheDir, "pcm-${System.currentTimeMillis()}-${System.nanoTime()}.pcm")
      val out = try {
        BufferedOutputStream(FileOutputStream(pcmFile), 16_384)
      } catch (e: Exception) {
        return mapOf("capturing" to false, "error" to (e.message ?: "open_pcm_failed"))
      }

      var written = 0L
      try {
        if (preRollCount > 0 && preRollRing.isNotEmpty()) {
          val size = preRollRing.size
          val start = (preRollWritePos - preRollCount + size) % size
          val firstLen = min(preRollCount, size - start)
          out.write(preRollRing, start, firstLen)
          val remaining = preRollCount - firstLen
          if (remaining > 0) {
            out.write(preRollRing, 0, remaining)
          }
          written = preRollCount.toLong()
        }
      } catch (e: Exception) {
        closeQuietly(out)
        pcmFile.delete()
        return mapOf("capturing" to false, "error" to (e.message ?: "preroll_write_failed"))
      }

      preRollWritePos = 0
      preRollCount = 0
      activePcmFile = pcmFile
      pcmOut = out
      capturedPcmBytes = written
      maxDurationNotified = false
      capturing = true
      return mapOf("capturing" to true)
    }
  }

  fun discardCapture(): Boolean {
    synchronized(captureLock) {
      closeActivePcmLocked(deleteFile = true)
      preRollWritePos = 0
      preRollCount = 0
      capturing = false
      maxDurationNotified = false
      capturedPcmBytes = 0L
    }
    return true
  }

  fun finishCapture(
    trimTrailingSilenceMs: Int,
    validateSpeech: Boolean = false,
    minVoicedMs: Int = 380,
    minVoiceBandDb: Double = -33.0,
    minVoiceBandRatio: Double = 0.38,
    maxCrestFactor: Double = 9.8,
    maxZcr: Double = 0.42,
    onDone: (Map<String, Any?>) -> Unit
  ) {
    // Stop hardware & snapshot active PCM synchronously under generation guard so an async ioExecutor
    // task can never race and kill a newly started AudioRecord session.
    stopRecordHardware()
    var pcmFile: File? = null
    var totalPcmBytes = 0L
    var rate = DEFAULT_SAMPLE_RATE
    synchronized(captureLock) {
      pcmFile = activePcmFile
      totalPcmBytes = capturedPcmBytes
      rate = sampleRate
      closeActivePcmLocked(deleteFile = false)
      capturing = false
      maxDurationNotified = false
      capturedPcmBytes = 0L
      preRollWritePos = 0
      preRollCount = 0
    }

    ioExecutor.execute {
      val sourcePcm = pcmFile
      val bytesPerSecond = rate.toLong() * 2L
      val minUsableBytes = bytesPerSecond / 10L // 100ms hard floor
      if (sourcePcm == null || !sourcePcm.exists() || totalPcmBytes < minUsableBytes) {
        sourcePcm?.delete()
        onDone(mapOf("ok" to false, "error" to "empty_capture"))
        return@execute
      }

      try {
        val actualFileSize = min(totalPcmBytes, sourcePcm.length()) and -2L
        val trimBytes = if (trimTrailingSilenceMs > 0) {
          ((trimTrailingSilenceMs.toLong() * bytesPerSecond) / 1000L) and -2L
        } else {
          0L
        }
        val minKeepBytes = min(actualFileSize, (bytesPerSecond * 400L) / 1000L)
        val effectiveBytes = maxOf(minKeepBytes, actualFileSize - trimBytes)
          .coerceAtMost(actualFileSize) and -2L
        val durationMs = ((effectiveBytes * 1000L) / bytesPerSecond).toInt().coerceAtLeast(1)

        // Secondary buffer check before encoding: drop residual noise/bump captures before upload.
        val analysis = if (validateSpeech) {
          VoicePcmAnalyzer.analyzePcmFile(
            pcmFile = sourcePcm,
            pcmByteLimit = effectiveBytes,
            sampleRate = rate,
            minVoiceBandDb = minVoiceBandDb,
            minVoiceBandRatio = minVoiceBandRatio,
            maxCrestFactor = maxCrestFactor,
            maxZcr = maxZcr
          )
        } else {
          null
        }
        if (analysis != null) {
          val minClusterMs = min(minVoicedMs / 2, 180)
          if (analysis.voicedMs < minVoicedMs || analysis.maxContiguousVoicedMs < minClusterMs) {
            onDone(
              mapOf(
                "ok" to false,
                "error" to "no_speech_detected",
                "voicedMs" to analysis.voicedMs,
                "maxClusterMs" to analysis.maxContiguousVoicedMs,
                "avgVoiceDb" to analysis.avgVoicedDb
              )
            )
            return@execute
          }
        }

        recCacheDir.mkdirs()
        val stamp = System.currentTimeMillis()
        val m4aFile = File(recCacheDir, "voice-$stamp.m4a")
        val encodedM4a = encodePcmToM4a(sourcePcm, effectiveBytes, rate, m4aFile)
        if (encodedM4a && m4aFile.exists() && m4aFile.length() > 512L) {
          onDone(
            mapOf(
              "ok" to true,
              "path" to m4aFile.absolutePath,
              "uri" to Uri.fromFile(m4aFile).toString(),
              "fileName" to m4aFile.name,
              "mimeType" to "audio/mp4",
              "format" to "m4a",
              "bytes" to m4aFile.length(),
              "durationMs" to durationMs,
              "voicedMs" to analysis?.voicedMs,
              "avgVoiceDb" to analysis?.avgVoicedDb
            )
          )
          return@execute
        }

        // Seamless fallback to canonical 16-bit PCM WAV if a device ROM rejects AAC MediaCodec.
        m4aFile.delete()
        val wavFile = File(recCacheDir, "voice-$stamp.wav")
        val wroteWav = writePcmToWav(sourcePcm, effectiveBytes, rate, wavFile)
        if (wroteWav && wavFile.exists() && wavFile.length() > 44L) {
          onDone(
            mapOf(
              "ok" to true,
              "path" to wavFile.absolutePath,
              "uri" to Uri.fromFile(wavFile).toString(),
              "fileName" to wavFile.name,
              "mimeType" to "audio/wav",
              "format" to "wav",
              "bytes" to wavFile.length(),
              "durationMs" to durationMs,
              "voicedMs" to analysis?.voicedMs,
              "avgVoiceDb" to analysis?.avgVoicedDb
            )
          )
        } else {
          wavFile.delete()
          onDone(mapOf("ok" to false, "error" to "encode_failed"))
        }
      } catch (e: Exception) {
        onDone(mapOf("ok" to false, "error" to (e.message ?: "finalize_failed")))
      } finally {
        sourcePcm.delete()
      }
    }
  }

  fun stop() {
    stopRecordHardware()
    synchronized(captureLock) {
      closeActivePcmLocked(deleteFile = true)
      capturing = false
      maxDurationNotified = false
      capturedPcmBytes = 0L
      preRollWritePos = 0
      preRollCount = 0
    }
  }

  fun readFileBase64(pathOrUri: String, onDone: (Map<String, Any?>) -> Unit) {
    ioExecutor.execute {
      try {
        val file = resolveSafeRecorderFile(pathOrUri)
        if (file == null || !file.exists() || !file.isFile) {
          onDone(mapOf("ok" to false, "error" to "audio_file_missing"))
          return@execute
        }
        val size = file.length()
        if (size <= 0L || size > MAX_AUDIO_FILE_BYTES) {
          onDone(mapOf("ok" to false, "error" to "invalid_audio_size"))
          return@execute
        }
        val bytes = file.readBytes()
        val base64 = Base64.encodeToString(bytes, Base64.NO_WRAP)
        onDone(mapOf("ok" to true, "base64" to base64, "bytes" to bytes.size))
      } catch (e: Exception) {
        onDone(mapOf("ok" to false, "error" to (e.message ?: "read_failed")))
      }
    }
  }

  fun deleteCachedFile(pathOrUri: String): Boolean {
    val file = resolveSafeRecorderFile(pathOrUri) ?: return false
    return try {
      file.delete()
    } catch (_: Exception) {
      false
    }
  }

  fun cleanupCache() {
    val keepPath = synchronized(captureLock) { activePcmFile?.absolutePath }
    recCacheDir.listFiles()?.forEach { file ->
      if (file.absolutePath != keepPath) {
        try {
          file.delete()
        } catch (_: Exception) {
        }
      }
    }
  }

  fun destroy() {
    stop()
    cleanupCache()
    ioExecutor.shutdownNow()
  }

  private fun stopRecordHardware() {
    monitorGeneration.incrementAndGet()
    running.set(false)
    val record: AudioRecord?
    val suppressor: NoiseSuppressor?
    val agc: AutomaticGainControl?
    val worker: Thread?
    synchronized(stateLock) {
      record = audioRecord
      suppressor = noiseSuppressor
      agc = automaticGainControl
      worker = recordThread
      audioRecord = null
      noiseSuppressor = null
      automaticGainControl = null
      recordThread = null
    }
    try {
      record?.stop()
    } catch (_: Exception) {
    }
    var workerExited = true
    if (worker != null && worker !== Thread.currentThread()) {
      try {
        worker.join(1200L)
      } catch (_: InterruptedException) {
      }
      workerExited = !worker.isAlive
    }
    // Only release cross-thread once worker has exited; otherwise runRecordLoop's finally releases safely.
    if (workerExited) {
      releaseAudioRecord(record, suppressor, agc)
    }
  }

  private fun runRecordLoop(
    record: AudioRecord,
    suppressor: NoiseSuppressor?,
    agc: AutomaticGainControl?,
    rate: Int,
    gen: Long
  ) {
    try {
      Process.setThreadPriority(Process.THREAD_PRIORITY_AUDIO)
    } catch (_: Exception) {
    }

    val frameSamples = (rate * FRAME_MS) / 1000
    val shortBuf = ShortArray(frameSamples)
    val byteBuf = ByteArray(frameSamples * 2)
    val featureExtractor = VoiceFrameFeatureExtractor(rate)
    val features = MutableVoiceFrameFeatures()
    // Pre-allocated single-thread map reused across emissions (Expo emit converts synchronously to JS).
    val levelPayload = HashMap<String, Any?>(16)

    var framesSinceEmit = 0
    var consecutiveErrors = 0
    var consecutiveZeroReads = 0

    try {
      while (running.get() && monitorGeneration.get() == gen) {
        val read = try {
          record.read(shortBuf, 0, frameSamples)
        } catch (e: Exception) {
          if (running.get() && monitorGeneration.get() == gen) {
            emitEvent("onRecorderError", mapOf("reason" to (e.message ?: "read_exception")))
          }
          break
        }

        if (read < 0) {
          consecutiveErrors += 1
          if (consecutiveErrors >= 5) {
            if (running.get() && monitorGeneration.get() == gen) {
              emitEvent("onRecorderError", mapOf("reason" to "audio_read_error_$read"))
            }
            break
          }
          continue
        }
        if (read == 0) {
          consecutiveZeroReads += 1
          SystemClock.sleep(10L)
          if (consecutiveZeroReads >= 120) {
            if (running.get() && monitorGeneration.get() == gen) {
              emitEvent("onRecorderError", mapOf("reason" to "audio_read_zero_stall"))
            }
            break
          }
          continue
        }
        consecutiveErrors = 0
        consecutiveZeroReads = 0

        val emitNowEnabled = emitLevelsEnabled.get()
        var byteIdx = 0
        if (emitNowEnabled) {
          for (i in 0 until read) {
            val sample = shortBuf[i].toInt()
            byteBuf[byteIdx++] = (sample and 0xff).toByte()
            byteBuf[byteIdx++] = ((sample shr 8) and 0xff).toByte()
            featureExtractor.feedSample(sample)
          }
        } else {
          for (i in 0 until read) {
            val sample = shortBuf[i].toInt()
            byteBuf[byteIdx++] = (sample and 0xff).toByte()
            byteBuf[byteIdx++] = ((sample shr 8) and 0xff).toByte()
          }
        }
        val readBytes = read * 2

        var isCapturingNow = false
        var captureDurationMs = 0L
        var hitHardMax = false

        synchronized(captureLock) {
          if (capturing) {
            val curDurationMs = (capturedPcmBytes * 1000L) / (rate.toLong() * 2L)
            if (curDurationMs < hardMaxCaptureMs) {
              try {
                pcmOut?.write(byteBuf, 0, readBytes)
                capturedPcmBytes += readBytes
              } catch (e: Exception) {
                closeActivePcmLocked(deleteFile = true)
                capturing = false
                emitEvent("onRecorderError", mapOf("reason" to (e.message ?: "pcm_write_failed")))
              }
            } else if (!maxDurationNotified) {
              maxDurationNotified = true
              hitHardMax = true
            }
            isCapturingNow = capturing
            captureDurationMs = (capturedPcmBytes * 1000L) / (rate.toLong() * 2L)
          } else if (preRollRing.isNotEmpty()) {
            appendPreRollLocked(byteBuf, readBytes)
          }
        }

        if (hitHardMax && running.get() && monitorGeneration.get() == gen) {
          emitEvent("onRecorderMaxDuration", mapOf("durationMs" to captureDurationMs))
        }

        if (!emitNowEnabled) {
          framesSinceEmit = 0
          continue
        }

        framesSinceEmit += 1
        val framesPerEmit = (levelEmitIntervalMs.get() / FRAME_MS).coerceAtLeast(1)
        if (framesSinceEmit >= framesPerEmit) {
          featureExtractor.flushWindowInto(features)
          if (running.get() && monitorGeneration.get() == gen) {
            levelPayload["rmsDb"] = features.rawRmsDb
            levelPayload["voiceBandDb"] = features.voiceBandDb
            levelPayload["voiceBandRatio"] = features.voiceBandRatio
            levelPayload["zcr"] = features.zcr
            levelPayload["crestFactor"] = features.crestFactor
            levelPayload["peakNorm"] = features.peakNorm
            levelPayload["allZero"] = features.allZero
            levelPayload["isCapturing"] = isCapturingNow
            levelPayload["captureDurationMs"] = captureDurationMs
            levelPayload["frameMs"] = framesSinceEmit * FRAME_MS
            emitEvent("onRecorderLevel", levelPayload)
          }
          framesSinceEmit = 0
        }
      }
    } finally {
      val stillOwned = synchronized(stateLock) { audioRecord === record }
      if (!stillOwned) {
        releaseAudioRecord(record, suppressor, agc)
      }
    }
  }

  private fun appendPreRollLocked(data: ByteArray, length: Int) {
    val size = preRollRing.size
    if (size == 0 || length <= 0) return
    if (length >= size) {
      System.arraycopy(data, length - size, preRollRing, 0, size)
      preRollWritePos = 0
      preRollCount = size
      return
    }
    val first = min(length, size - preRollWritePos)
    System.arraycopy(data, 0, preRollRing, preRollWritePos, first)
    val rest = length - first
    if (rest > 0) {
      System.arraycopy(data, first, preRollRing, 0, rest)
    }
    preRollWritePos = (preRollWritePos + length) % size
    preRollCount = min(size, preRollCount + length)
  }

  private fun closeActivePcmLocked(deleteFile: Boolean) {
    closeQuietly(pcmOut)
    pcmOut = null
    if (deleteFile) {
      activePcmFile?.delete()
    }
    activePcmFile = null
  }

  private fun createAudioRecord(requestedRate: Int): Triple<AudioRecord, String, Int>? {
    val candidateRates = listOf(requestedRate, 48_000, 44_100, 16_000).distinct()
    // Prefer MIC over VOICE_RECOGNITION: many Chinese Android ROMs attenuate VOICE_RECOGNITION by
    // 10-15 dB while MIC keeps full gain without routing playback away from the main speaker.
    val sources = listOf(
      MediaRecorder.AudioSource.MIC to "mic",
      MediaRecorder.AudioSource.VOICE_RECOGNITION to "voice_recognition"
    )
    for (rate in candidateRates) {
      val minBuf = AudioRecord.getMinBufferSize(
        rate,
        AudioFormat.CHANNEL_IN_MONO,
        AudioFormat.ENCODING_PCM_16BIT
      )
      if (minBuf <= 0) continue
      val bufferSize = maxOf(minBuf * 2, rate) // >= 0.5s PCM buffer
      for ((source, label) in sources) {
        try {
          val candidate = AudioRecord.Builder()
            .setAudioSource(source)
            .setAudioFormat(
              AudioFormat.Builder()
                .setSampleRate(rate)
                .setChannelMask(AudioFormat.CHANNEL_IN_MONO)
                .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                .build()
            )
            .setBufferSizeInBytes(bufferSize)
            .build()
          if (candidate.state == AudioRecord.STATE_INITIALIZED) {
            return Triple(candidate, label, rate)
          }
          candidate.release()
        } catch (_: Exception) {
        }
      }
    }
    return null
  }

  private fun releaseAudioRecord(
    record: AudioRecord?,
    suppressor: NoiseSuppressor?,
    agc: AutomaticGainControl?
  ) {
    try {
      agc?.release()
    } catch (_: Exception) {
    }
    try {
      suppressor?.release()
    } catch (_: Exception) {
    }
    try {
      record?.release()
    } catch (_: Exception) {
    }
  }

  private fun resolveSafeRecorderFile(pathOrUri: String): File? {
    val rawPath = resolveAudioFilePath(pathOrUri) ?: return null
    return try {
      val root = recCacheDir.canonicalPath
      val target = File(rawPath).canonicalFile
      if (target.path.startsWith(root + File.separator)) target else null
    } catch (_: Exception) {
      null
    }
  }

  private fun cleanupStaleFiles() {
    val cutoff = System.currentTimeMillis() - STALE_CACHE_MS
    recCacheDir.listFiles()?.forEach { file ->
      if (file.lastModified() < cutoff) {
        try {
          file.delete()
        } catch (_: Exception) {
        }
      }
    }
  }

  private fun encodePcmToM4a(
    pcmFile: File,
    pcmByteLimit: Long,
    rate: Int,
    outM4aFile: File
  ): Boolean {
    var codec: MediaCodec? = null
    var muxer: MediaMuxer? = null
    var inputStream: BufferedInputStream? = null
    var muxerStarted = false
    var writtenFrames = 0

    try {
      val format = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_AAC, rate, 1).apply {
        setInteger(MediaFormat.KEY_AAC_PROFILE, MediaCodecInfo.CodecProfileLevel.AACObjectLC)
        setInteger(MediaFormat.KEY_BIT_RATE, 48_000)
        setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 16_384)
      }

      codec = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_AAC)
      codec.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
      codec.start()

      muxer = MediaMuxer(outM4aFile.absolutePath, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)
      inputStream = BufferedInputStream(FileInputStream(pcmFile), 16_384)

      val readChunk = ByteArray(4096)
      val bufferInfo = MediaCodec.BufferInfo()
      var trackIndex = -1
      var inputDone = false
      var outputDone = false
      var remainingBytes = pcmByteLimit
      var totalInputSamples = 0L
      var lastPtsUs = 0L
      val startedAt = SystemClock.elapsedRealtime()

      while (!outputDone) {
        if (SystemClock.elapsedRealtime() - startedAt > ENCODE_TIMEOUT_MS) {
          return false
        }

        if (!inputDone) {
          val inIndex = codec.dequeueInputBuffer(10_000L)
          if (inIndex >= 0) {
            val inBuf = codec.getInputBuffer(inIndex)
            if (inBuf == null) {
              codec.queueInputBuffer(inIndex, 0, 0, 0L, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
              inputDone = true
            } else {
              inBuf.clear()
              val want = min(min(inBuf.remaining(), readChunk.size).toLong(), remainingBytes).toInt()
              val read = if (want > 0) inputStream.read(readChunk, 0, want) else -1
              val ptsUs = (totalInputSamples * 1_000_000L) / rate.toLong()
              if (read <= 0) {
                codec.queueInputBuffer(inIndex, 0, 0, ptsUs, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
                inputDone = true
              } else {
                inBuf.put(readChunk, 0, read)
                codec.queueInputBuffer(inIndex, 0, read, ptsUs, 0)
                remainingBytes -= read.toLong()
                totalInputSamples += (read / 2).toLong()
              }
            }
          }
        }

        val outIndex = codec.dequeueOutputBuffer(bufferInfo, 10_000L)
        when {
          outIndex == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> {
            if (!muxerStarted) {
              trackIndex = muxer.addTrack(codec.outputFormat)
              muxer.start()
              muxerStarted = true
            }
          }
          outIndex >= 0 -> {
            val outBuf = codec.getOutputBuffer(outIndex)
            if ((bufferInfo.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0) {
              bufferInfo.size = 0
            }
            if (bufferInfo.size > 0 && muxerStarted && trackIndex >= 0 && outBuf != null) {
              if (bufferInfo.presentationTimeUs < lastPtsUs) {
                bufferInfo.presentationTimeUs = lastPtsUs
              }
              lastPtsUs = bufferInfo.presentationTimeUs
              outBuf.position(bufferInfo.offset)
              outBuf.limit(bufferInfo.offset + bufferInfo.size)
              muxer.writeSampleData(trackIndex, outBuf, bufferInfo)
              writtenFrames += 1
            }
            codec.releaseOutputBuffer(outIndex, false)
            if ((bufferInfo.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) {
              outputDone = true
            }
          }
        }
      }

      if (!muxerStarted || writtenFrames <= 0) {
        return false
      }
      muxer.stop()
      muxerStarted = false
      return true
    } catch (_: Exception) {
      return false
    } finally {
      closeQuietly(inputStream)
      try {
        codec?.stop()
      } catch (_: Exception) {
      }
      try {
        codec?.release()
      } catch (_: Exception) {
      }
      if (muxerStarted && writtenFrames > 0) {
        try {
          muxer?.stop()
        } catch (_: Exception) {
        }
      }
      try {
        muxer?.release()
      } catch (_: Exception) {
      }
    }
  }

  private fun writePcmToWav(
    pcmFile: File,
    pcmByteLimit: Long,
    rate: Int,
    outWavFile: File
  ): Boolean {
    return try {
      val dataSize = pcmByteLimit.coerceAtMost(Int.MAX_VALUE.toLong() - 44L).toInt()
      val header = ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN).apply {
        put("RIFF".toByteArray(Charsets.US_ASCII))
        putInt(36 + dataSize)
        put("WAVE".toByteArray(Charsets.US_ASCII))
        put("fmt ".toByteArray(Charsets.US_ASCII))
        putInt(16) // PCM fmt chunk size
        putShort(1) // PCM format
        putShort(1) // Mono
        putInt(rate)
        putInt(rate * 2) // Byte rate
        putShort(2) // Block align
        putShort(16) // Bits per sample
        put("data".toByteArray(Charsets.US_ASCII))
        putInt(dataSize)
      }.array()

      BufferedInputStream(FileInputStream(pcmFile), 16_384).use { input ->
        BufferedOutputStream(FileOutputStream(outWavFile), 16_384).use { output ->
          output.write(header)
          val buf = ByteArray(8192)
          var remaining = dataSize
          while (remaining > 0) {
            val read = input.read(buf, 0, min(buf.size, remaining))
            if (read <= 0) break
            output.write(buf, 0, read)
            remaining -= read
          }
        }
      }
      true
    } catch (_: Exception) {
      false
    }
  }

  private fun closeQuietly(stream: java.io.Closeable?) {
    try {
      stream?.close()
    } catch (_: Exception) {
    }
  }
}
