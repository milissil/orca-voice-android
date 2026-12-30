// Bare expo-notifications defaults to sandbox entitlements while non-dev push-token.ts reports production, silently losing TestFlight/App Store pushes.
// Derive APNs mode from release workflow env; Expo still supplies app.json, including Fastlane version/buildNumber rewrites, for everything else.
const APS_ENVIRONMENT =
  process.env.ORCA_IOS_APS_ENVIRONMENT === 'production' ? 'production' : 'development'

const ANDROID_PACKAGE_OVERRIDE = process.env.ORCA_ANDROID_PACKAGE?.trim() || ''
const ANDROID_APP_NAME_OVERRIDE = process.env.ORCA_ANDROID_APP_NAME?.trim() || ''
const ANDROID_VERSION_NAME_OVERRIDE = process.env.ORCA_ANDROID_VERSION_NAME?.trim() || ''
const ANDROID_VERSION_CODE_RAW = process.env.ORCA_ANDROID_VERSION_CODE?.trim() || ''
const ANDROID_VERSION_CODE_OVERRIDE = /^\d+$/.test(ANDROID_VERSION_CODE_RAW)
  ? Number.parseInt(ANDROID_VERSION_CODE_RAW, 10)
  : undefined

module.exports = ({ config }) => {
  const androidPackage = ANDROID_PACKAGE_OVERRIDE || config.android?.package
  const usesAlternatePackage =
    Boolean(ANDROID_PACKAGE_OVERRIDE) && ANDROID_PACKAGE_OVERRIDE !== config.android?.package
  const androidConfig = {
    ...config.android,
    package: androidPackage,
    ...(ANDROID_VERSION_CODE_OVERRIDE !== undefined
      ? { versionCode: ANDROID_VERSION_CODE_OVERRIDE }
      : {})
  }
  // google-services.json only declares official package IDs; omit when building a coexisting package.
  if (usesAlternatePackage) {
    delete androidConfig.googleServicesFile
  }

  return {
    ...config,
    name: ANDROID_APP_NAME_OVERRIDE || config.name,
    version: ANDROID_VERSION_NAME_OVERRIDE || config.version,
    // `expo run` installs a dev-client build cached for the current native fingerprint instead of
    // rebuilding; scripts/native-client.mjs populates the cache.
    buildCacheProvider: { plugin: './scripts/native-build-cache.cjs' },
    android: androidConfig,
    ios: {
      ...config.ios,
      entitlements: { ...config.ios?.entitlements, 'aps-environment': APS_ENVIRONMENT }
    },
    plugins: (config.plugins ?? []).map((plugin) =>
      plugin === 'expo-notifications'
        ? [
            'expo-notifications',
            {
              enableBackgroundRemoteNotifications: true,
              mode: APS_ENVIRONMENT,
              icon: './assets/notification-icon.png'
            }
          ]
        : plugin
    )
  }
}
