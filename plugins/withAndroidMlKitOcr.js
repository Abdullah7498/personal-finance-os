const { withAndroidManifest } = require('expo/config-plugins');

/**
 * Configures Google Play Services ML Kit to pre-fetch the free on-device OCR model
 * on Android install so receipt scanning works offline (ADR-0023).
 */
function withAndroidMlKitOcr(config) {
  return withAndroidManifest(config, (modConfig) => {
    const manifest = modConfig.modResults.manifest;
    manifest.$ = manifest.$ || {};
    if (!manifest.$['xmlns:tools']) {
      manifest.$['xmlns:tools'] = 'http://schemas.android.com/tools';
    }

    const app = manifest.application?.[0];
    if (!app) {
      return modConfig;
    }

    const metaData = app['meta-data'] ?? [];
    const key = 'com.google.mlkit.vision.DEPENDENCIES';
    const existing = metaData.find((item) => item.$?.['android:name'] === key);
    if (existing) {
      const currentVal = String(existing.$['android:value'] ?? '');
      const parts = currentVal
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      for (const required of ['ocr', 'barcode_ui']) {
        if (!parts.includes(required)) {
          parts.push(required);
        }
      }
      existing.$['android:value'] = parts.join(',');
      existing.$['tools:replace'] = 'android:value';
    } else {
      metaData.push({
        $: {
          'android:name': key,
          'android:value': 'ocr,barcode_ui',
          'tools:replace': 'android:value',
        },
      });
    }
    app['meta-data'] = metaData;

    return modConfig;
  });
}

module.exports = withAndroidMlKitOcr;
