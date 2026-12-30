package expo.modules.orcavoicechat

import java.io.BufferedInputStream
import java.io.File
import java.io.FileInputStream
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.log10
import kotlin.math.min
import kotlin.math.sqrt

internal data class VoiceFrameFeatures(
  val rawRmsDb: Double,
  val voiceBandDb: Double,
  val voiceBandRatio: Double,
  val zcr: Double,
  val crestFactor: Double,
  val peakNorm: Double,
  val allZero: Boolean
)

/** Reusable mutable scratch object avoiding per-frame allocations in the 20ms audio hot loop. */
internal class MutableVoiceFrameFeatures(
  var rawRmsDb: Double = -60.0,
  var voiceBandDb: Double = -60.0,
  var voiceBandRatio: Double = 0.0,
  var zcr: Double = 0.0,
  var crestFactor: Double = 1.0,
  var peakNorm: Double = 0.0,
  var allZero: Boolean = true
)

internal data class PcmSpeechAnalysis(
  val voicedMs: Int,
  val maxContiguousVoicedMs: Int,
  val avgVoicedDb: Double,
  val avgVoiceBandRatio: Double
)

/**
 * Lightweight 1st-order speech-band DSP (250 Hz HPF + 3400 Hz LPF) with zero-crossing rate and
 * crest-factor extraction to separate human speech from low-frequency knocks, handling bumps,
 * fan/street noise, and high-frequency friction without heavy ML models.
 */
internal class VoiceFrameFeatureExtractor(sampleRate: Int) {
  companion object {
    // 175 Hz preserves deep male speech fundamentals while still rejecting sub-bass handling thumps.
    private const val HP_CUTOFF_HZ = 175.0
    private const val LP_CUTOFF_HZ = 3400.0
    private const val MIN_DB = -60.0
  }

  private val hpAlpha: Double
  private val lpAlpha: Double

  private var prevRaw = 0.0
  private var prevHp = 0.0
  private var prevLp = 0.0
  private var prevHpSign = 0

  private var rawSumSq = 0.0
  private var hpSumSq = 0.0
  private var bpSumSq = 0.0
  private var rawPeak = 0.0
  private var hpPeak = 0.0
  private var zeroCrossings = 0
  private var sampleCount = 0

  init {
    val fs = sampleRate.coerceAtLeast(8_000).toDouble()
    val hpRatio = (2.0 * PI * HP_CUTOFF_HZ) / fs
    hpAlpha = 1.0 / (1.0 + hpRatio)
    val lpRatio = (2.0 * PI * LP_CUTOFF_HZ) / fs
    lpAlpha = lpRatio / (1.0 + lpRatio)
  }

  fun feedSample(sample: Int) {
    val x = sample.toDouble()
    val hp = hpAlpha * (prevHp + x - prevRaw)
    val bp = prevLp + lpAlpha * (hp - prevLp)

    prevRaw = x
    prevHp = hp
    prevLp = bp

    rawSumSq += x * x
    hpSumSq += hp * hp
    bpSumSq += bp * bp

    val absRaw = abs(x)
    if (absRaw > rawPeak) rawPeak = absRaw
    val absHp = abs(hp)
    if (absHp > hpPeak) hpPeak = absHp

    val sign = if (hp > 0.0) 1 else if (hp < 0.0) -1 else 0
    if (sign != 0) {
      if (prevHpSign != 0 && sign != prevHpSign) {
        zeroCrossings += 1
      }
      prevHpSign = sign
    }
    sampleCount += 1
  }

  fun flushWindowInto(out: MutableVoiceFrameFeatures) {
    val n = sampleCount
    if (n <= 0) {
      out.rawRmsDb = MIN_DB
      out.voiceBandDb = MIN_DB
      out.voiceBandRatio = 0.0
      out.zcr = 0.0
      out.crestFactor = 1.0
      out.peakNorm = 0.0
      out.allZero = true
      return
    }

    val rawRms = sqrt(rawSumSq / n.toDouble())
    val hpRms = sqrt(hpSumSq / n.toDouble())
    val bpRms = sqrt(bpSumSq / n.toDouble())

    out.rawRmsDb = rmsToDb(rawRms)
    out.voiceBandDb = rmsToDb(bpRms)
    out.voiceBandRatio = if (rawSumSq <= 1e-6) {
      0.0
    } else {
      (bpSumSq / rawSumSq).coerceIn(0.0, 1.0)
    }
    out.zcr = if (n <= 1) {
      0.0
    } else {
      (zeroCrossings.toDouble() / (n - 1).toDouble()).coerceIn(0.0, 1.0)
    }
    out.crestFactor = if (hpRms <= 1e-6) {
      1.0
    } else {
      (hpPeak / hpRms).coerceIn(1.0, 30.0)
    }
    out.peakNorm = (rawPeak / 32768.0).coerceIn(0.0, 1.0)
    out.allZero = rawPeak <= 0.0

    rawSumSq = 0.0
    hpSumSq = 0.0
    bpSumSq = 0.0
    rawPeak = 0.0
    hpPeak = 0.0
    zeroCrossings = 0
    sampleCount = 0
  }

  fun flushWindow(): VoiceFrameFeatures {
    val scratch = MutableVoiceFrameFeatures()
    flushWindowInto(scratch)
    return VoiceFrameFeatures(
      rawRmsDb = scratch.rawRmsDb,
      voiceBandDb = scratch.voiceBandDb,
      voiceBandRatio = scratch.voiceBandRatio,
      zcr = scratch.zcr,
      crestFactor = scratch.crestFactor,
      peakNorm = scratch.peakNorm,
      allZero = scratch.allZero
    )
  }

  private fun rmsToDb(rms: Double): Double {
    if (rms <= 1e-6) return MIN_DB
    return (20.0 * log10(rms / 32768.0)).coerceIn(MIN_DB, 0.0)
  }
}

internal object VoicePcmAnalyzer {
  private const val ANALYSIS_FRAME_MS = 20
  private const val MIN_SPEECH_ZCR = 0.012

  fun analyzePcmFile(
    pcmFile: File,
    pcmByteLimit: Long,
    sampleRate: Int,
    minVoiceBandDb: Double,
    minVoiceBandRatio: Double,
    maxCrestFactor: Double,
    maxZcr: Double
  ): PcmSpeechAnalysis {
    val frameSamples = ((sampleRate * ANALYSIS_FRAME_MS) / 1000).coerceAtLeast(160)
    val frameBytes = frameSamples * 2
    val buf = ByteArray(frameBytes)
    val extractor = VoiceFrameFeatureExtractor(sampleRate)
    val features = MutableVoiceFrameFeatures()

    var voicedFrames = 0
    var currentClusterFrames = 0
    var maxClusterFrames = 0
    var dipFrames = 0
    var voicedDbSum = 0.0
    var voicedRatioSum = 0.0
    var remaining = pcmByteLimit and -2L

    BufferedInputStream(FileInputStream(pcmFile), 16_384).use { input ->
      while (remaining >= frameBytes.toLong()) {
        val read = readFully(input, buf, frameBytes)
        if (read < frameBytes) break
        remaining -= read.toLong()

        var idx = 0
        while (idx + 1 < read) {
          val lo = buf[idx].toInt() and 0xff
          val hi = buf[idx + 1].toInt()
          val sample = (hi shl 8) or lo
          extractor.feedSample(sample)
          idx += 2
        }

        extractor.flushWindowInto(features)
        val isVoiced =
          features.voiceBandDb >= minVoiceBandDb &&
            features.voiceBandRatio >= minVoiceBandRatio &&
            features.crestFactor <= maxCrestFactor &&
            features.zcr >= MIN_SPEECH_ZCR &&
            features.zcr <= maxZcr

        if (isVoiced) {
          voicedFrames += 1
          voicedDbSum += features.voiceBandDb
          voicedRatioSum += features.voiceBandRatio
          currentClusterFrames += 1
          dipFrames = 0
          if (currentClusterFrames > maxClusterFrames) {
            maxClusterFrames = currentClusterFrames
          }
        } else if (currentClusterFrames > 0) {
          // Allow a single 20ms consonant dip without splitting a continuous word cluster.
          dipFrames += 1
          if (dipFrames > 1) {
            currentClusterFrames = 0
            dipFrames = 0
          }
        }
      }
    }

    val voicedMs = voicedFrames * ANALYSIS_FRAME_MS
    val maxContiguousVoicedMs = maxClusterFrames * ANALYSIS_FRAME_MS
    val avgVoicedDb = if (voicedFrames > 0) voicedDbSum / voicedFrames else -60.0
    val avgVoiceBandRatio = if (voicedFrames > 0) voicedRatioSum / voicedFrames else 0.0
    return PcmSpeechAnalysis(
      voicedMs = voicedMs,
      maxContiguousVoicedMs = maxContiguousVoicedMs,
      avgVoicedDb = avgVoicedDb,
      avgVoiceBandRatio = avgVoiceBandRatio
    )
  }

  private fun readFully(input: BufferedInputStream, buf: ByteArray, targetLen: Int): Int {
    var total = 0
    while (total < targetLen) {
      val n = input.read(buf, total, min(targetLen - total, buf.size - total))
      if (n <= 0) break
      total += n
    }
    return total
  }
}
