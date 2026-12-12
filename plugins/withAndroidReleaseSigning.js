const { withAppBuildGradle } = require('@expo/config-plugins');

const RELEASE_SIGNING_CONFIG = `        release {
            def pfosStoreFile = findProperty('PFOS_RELEASE_STORE_FILE') ?: System.getenv('PFOS_RELEASE_STORE_FILE')
            def pfosStorePassword = findProperty('PFOS_RELEASE_STORE_PASSWORD') ?: System.getenv('PFOS_RELEASE_STORE_PASSWORD')
            def pfosKeyAlias = findProperty('PFOS_RELEASE_KEY_ALIAS') ?: System.getenv('PFOS_RELEASE_KEY_ALIAS')
            def pfosKeyPassword = findProperty('PFOS_RELEASE_KEY_PASSWORD') ?: System.getenv('PFOS_RELEASE_KEY_PASSWORD')
            if (pfosStoreFile && pfosStorePassword && pfosKeyAlias && pfosKeyPassword) {
                storeFile file(pfosStoreFile)
                storePassword pfosStorePassword
                keyAlias pfosKeyAlias
                keyPassword pfosKeyPassword
            }
        }`;

function applyReleaseSigningToBuildGradle(contents) {
  let next = contents;

  if (!next.includes('PFOS_RELEASE_STORE_FILE')) {
    next = next.replace(
      /(signingConfigs\s*\{\s*\n\s*debug\s*\{[\s\S]*?\n\s*\})/,
      `$1\n${RELEASE_SIGNING_CONFIG}`,
    );
  }

  next = next.replace(
    /(release\s*\{[\s\S]*?\n\s*)signingConfig\s+signingConfigs\.debug/,
    '$1signingConfig (signingConfigs.release.storeFile != null ? signingConfigs.release : signingConfigs.debug)',
  );

  return next;
}

module.exports = function withAndroidReleaseSigning(config) {
  return withAppBuildGradle(config, (cfg) => {
    if (cfg.modResults.language === 'groovy') {
      cfg.modResults.contents = applyReleaseSigningToBuildGradle(cfg.modResults.contents);
    }
    return cfg;
  });
};
