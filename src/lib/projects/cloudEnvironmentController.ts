/*
 * Codex cloud environments are removed in lite. The Viewer's startup still
 * loads this module, so starting and stopping the controller do nothing.
 */

export function startCloudEnvironmentController(): void {}
export function stopCloudEnvironmentController(): void {}
