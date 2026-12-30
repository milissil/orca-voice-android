import type { TtsAudioAsset, TtsProvider, TtsSynthesizeRequest } from '../types'

export class SystemTtsProvider implements TtsProvider {
  readonly id = 'system'
  readonly displayName = 'Android 系统语音'
  readonly requiresNetwork = false

  constructor(private readonly isModuleAvailable: () => boolean = () => true) {}

  async synthesize(request: TtsSynthesizeRequest): Promise<TtsAudioAsset> {
    if (!this.isModuleAvailable()) {
      throw new Error('native_voice_module_unavailable')
    }
    return {
      kind: 'system-tts',
      text: request.text,
      locale: request.locale,
      rate: request.rate,
      providerId: this.id
    }
  }
}
