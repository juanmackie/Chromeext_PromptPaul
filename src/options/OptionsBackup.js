/** @fileoverview Full local/sync backup export and restore for the Options page. @module OptionsBackup */
import { MAX_IMPORT_FILE_BYTES } from './OptionsLimits.js';
import {
  BACKUP_LOCAL_KEYS,
  BACKUP_SYNC_KEYS,
  normalizeBackupPayload,
} from '../utils/validation.js';
import * as dom from './OptionsDom.js';
const pickKeys = (snapshot, keys) => {
  const out = {};
  for (const key of keys) if (Object.hasOwn(snapshot, key)) out[key] = snapshot[key];
  return out;
};
export function setupBackupHandlers() {
  const exportAllBtn = document.getElementById('exportAllData');
  const importAllBtn = document.getElementById('importAllDataBtn');
  const importAllFile = document.getElementById('importAllFile');
  exportAllBtn?.addEventListener('click', async () => {
    try {
      dom.showStatus('Preparing full backup...');
      const localSnapshot = await dom.getLocal(null);
      const syncSnapshot = await dom.getChromeStorage(chrome.storage.sync, null);
      const normalized = normalizeBackupPayload({
        local: pickKeys(localSnapshot, BACKUP_LOCAL_KEYS),
        sync: pickKeys(syncSnapshot, BACKUP_SYNC_KEYS),
      });
      if (!normalized.valid) throw new Error(normalized.error);
      const filename = `prompt-paul-backup-${new Date().toISOString().split('T')[0]}.json`;
      dom.downloadJson(filename, { timestamp: new Date().toISOString(), ...normalized.value });
      dom.showStatus('Backup exported. Credentials are not included.');
    } catch (error) {
      console.error('Export error:', error);
      dom.showError('Failed to export backup: ' + error.message);
    }
  });
  importAllBtn?.addEventListener('click', () => importAllFile.click());
  importAllFile?.addEventListener('change', (event) => {
    const file = event.target.files[0];
    if (!file) return;
    if (file.size > MAX_IMPORT_FILE_BYTES) {
      dom.showError('Backup file is too large.');
      importAllFile.value = '';
      return;
    }
    if (
      !confirm(
        'Are you sure you want to restore from this backup? This will overwrite ALL your current settings, profiles, skills, and tools.'
      )
    ) {
      importAllFile.value = '';
      return;
    }
    const reader = new FileReader();
    reader.onload = async (e) => {
      try {
        const normalized = normalizeBackupPayload(JSON.parse(e.target.result));
        if (!normalized.valid) throw new Error(normalized.error);
        dom.showStatus('Restoring data...');
        if (Object.keys(normalized.value.local).length > 0)
          await dom.setLocal(normalized.value.local);
        if (Object.keys(normalized.value.sync).length > 0)
          await dom.setChromeStorage(chrome.storage.sync, normalized.value.sync);
        if (normalized.warnings?.length > 0) {
          dom.showStatus(
            `Restore complete; skipped ${normalized.warnings.length} unsupported field(s).`,
            false,
            true
          );
        }
        dom.showStatus('Restore complete. Reloading...');
        setTimeout(() => window.location.reload(), 1500);
      } catch (err) {
        console.error('Import error:', err);
        dom.showError('Failed to import backup: ' + err.message);
      }
    };
    reader.readAsText(file);
  });
}
