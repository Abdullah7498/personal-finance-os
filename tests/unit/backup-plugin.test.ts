import withAndroidBackupExclusion, {
  BACKUP_RULES_XML,
  DATA_EXTRACTION_RULES_XML,
} from '../../plugins/withAndroidBackupExclusion';

describe('withAndroidBackupExclusion Expo config plugin', () => {
  it('defines strict API <31 and API 31+ XML exclusion rules for DBs, prefs, and files', () => {
    for (const domain of ['root', 'database', 'sharedpref', 'file', 'external']) {
      expect(BACKUP_RULES_XML).toContain(`<exclude domain="${domain}" path="." />`);
      expect(DATA_EXTRACTION_RULES_XML).toContain(`<exclude domain="${domain}" path="." />`);
    }
    expect(DATA_EXTRACTION_RULES_XML).toContain('disableIfNoEncryptionCapabilities="true"');
    expect(DATA_EXTRACTION_RULES_XML).toContain('<cloud-backup');
    expect(DATA_EXTRACTION_RULES_XML).toContain('<device-transfer>');
  });

  it('attaches manifest and dangerous mods without mutating config shape', () => {
    const result = withAndroidBackupExclusion({
      name: 'Personal Finance OS',
      slug: 'personal-finance-os',
    });
    expect(result.mods?.android?.manifest).toBeDefined();
    expect(result.mods?.android?.dangerous).toBeDefined();
  });
});
