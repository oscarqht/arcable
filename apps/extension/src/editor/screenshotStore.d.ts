export function pruneExpiredScreenshots(): Promise<void>;
export function saveScreenshot(blob: Blob): Promise<string>;
export function readScreenshot(id: string): Promise<Blob | null>;
export function removeScreenshot(id: string): Promise<void>;
