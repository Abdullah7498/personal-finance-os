const fs = require('node:fs');
const path = require('node:path');
const { withAndroidManifest, withDangerousMod } = require('expo/config-plugins');

const BACKUP_RULES_XML = `<?xml version="1.0" encoding="utf-8"?>
<!-- Personal Finance OS: exclude encrypted SQLite DBs, Keystore prefs, and receipts from Android Auto Backup (ADR-0017 / security-model.md §4.2) -->
<full-backup-content>
    <exclude domain="root" path="." />
    <exclude domain="database" path="." />
    <exclude domain="sharedpref" path="." />
    <exclude domain="file" path="." />
    <exclude domain="external" path="." />
</full-backup-content>
`;

const DATA_EXTRACTION_RULES_XML = `<?xml version="1.0" encoding="utf-8"?>
<!-- Personal Finance OS: exclude all financial DBs, Keystore prefs, and encrypted receipts from cloud backup and D2D transfer (API 31+) -->
<data-extraction-rules>
    <cloud-backup disableIfNoEncryptionCapabilities="true">
        <exclude domain="root" path="." />
        <exclude domain="database" path="." />
        <exclude domain="sharedpref" path="." />
        <exclude domain="file" path="." />
        <exclude domain="external" path="." />
    </cloud-backup>
    <device-transfer>
        <exclude domain="root" path="." />
        <exclude domain="database" path="." />
        <exclude domain="sharedpref" path="." />
        <exclude domain="file" path="." />
        <exclude domain="external" path="." />
    </device-transfer>
</data-extraction-rules>
`;

/**
 * Expo Config Plugin enforcing ADR-0017 / security-model.md §4.2:
 * Disables Android Auto Backup and writes explicit API <31 and API 31+ exclusion XML rules
 * so SQLCipher DB files cannot be restored without their hardware-backed Keystore keys.
 */
function withAndroidBackupExclusion(config) {
  config = withAndroidManifest(config, (modConfig) => {
    const manifest = modConfig.modResults.manifest;
    manifest.$ = manifest.$ || {};
    if (!manifest.$['xmlns:tools']) {
      manifest.$['xmlns:tools'] = 'http://schemas.android.com/tools';
    }

    const app = manifest.application && manifest.application[0];
    if (!app) {
      return modConfig;
    }

    app.$ = app.$ || {};
    app.$['android:allowBackup'] = 'false';
    app.$['android:fullBackupContent'] = '@xml/pfos_backup_rules';
    app.$['android:dataExtractionRules'] = '@xml/pfos_data_extraction_rules';

    const existingReplace = (app.$['tools:replace'] || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const requiredReplace = [
      'android:allowBackup',
      'android:fullBackupContent',
      'android:dataExtractionRules',
    ];
    for (const attr of requiredReplace) {
      if (!existingReplace.includes(attr)) {
        existingReplace.push(attr);
      }
    }
    app.$['tools:replace'] = existingReplace.join(',');

    return modConfig;
  });

  config = withDangerousMod(config, [
    'android',
    async (modConfig) => {
      const xmlDir = path.join(
        modConfig.modRequest.platformProjectRoot,
        'app',
        'src',
        'main',
        'res',
        'xml',
      );
      fs.mkdirSync(xmlDir, { recursive: true });
      fs.writeFileSync(path.join(xmlDir, 'pfos_backup_rules.xml'), BACKUP_RULES_XML, 'utf8');
      fs.writeFileSync(
        path.join(xmlDir, 'pfos_data_extraction_rules.xml'),
        DATA_EXTRACTION_RULES_XML,
        'utf8',
      );
      return modConfig;
    },
  ]);

  return config;
}

module.exports = withAndroidBackupExclusion;
module.exports.BACKUP_RULES_XML = BACKUP_RULES_XML;
module.exports.DATA_EXTRACTION_RULES_XML = DATA_EXTRACTION_RULES_XML;
