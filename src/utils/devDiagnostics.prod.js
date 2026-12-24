/** @fileoverview Production no-op implementation for development diagnostics.
 * @module devDiagnosticsProduction */
export const DEV_DIAGNOSTICS_CONFIG_KEY = 'promptPaulDevDiagnosticsConfigV1';
export const DEV_DIAGNOSTICS_STORAGE_KEY = 'promptPaulDevDiagnosticsV1';
export const initializeDevDiagnostics = async () => false;
export const enableDevDiagnostics = async () => false;
export const isDevDiagnosticsEnabled = () => false;
export const getDevDiagnosticsStatus = () => ({ enabled: false, expiresAt: 0 });
export const disableDevDiagnostics = async () => false;
export const sanitizeDevDiagnostic = (value) => value;
export const recordDevDiagnostic = () => null;
export const recordRemoteDevDiagnostic = () => false;
export const installDevErrorHandlers = () => {};
export const getDevDiagnostics = async () => ({ schemaVersion: 1, entries: [] });
export const clearDevDiagnostics = async () => false;
