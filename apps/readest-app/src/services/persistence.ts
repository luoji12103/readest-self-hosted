import { FileSystem, BaseDir } from '@/types/system';

async function loadJSONFile(
  fs: FileSystem,
  path: string,
  base: BaseDir,
): Promise<{ success: boolean; data?: unknown; error?: unknown }> {
  try {
    const txt = await fs.readFile(path, base, 'text');
    if (!txt || typeof txt !== 'string' || txt.trim().length === 0) {
      return { success: false, error: 'File is empty or invalid' };
    }
    try {
      const data = JSON.parse(txt as string);
      return { success: true, data };
    } catch (parseError) {
      return { success: false, error: `JSON parse error: ${parseError}` };
    }
  } catch (error) {
    return { success: false, error };
  }
}

/**
 * Safely loads a JSON file with automatic backup fallback.
 * If the main file is corrupted, attempts to load from backup.
 */
export async function safeLoadJSON<T>(
  fs: FileSystem,
  filename: string,
  base: BaseDir,
  defaultValue: T,
  assertCurrent?: () => void,
): Promise<T> {
  const backupFilename = `${filename}.bak`;

  const mainResult = await loadJSONFile(fs, filename, base);
  if (mainResult.success) {
    return mainResult.data as T;
  }

  const backupResult = await loadJSONFile(fs, backupFilename, base);
  if (backupResult.success) {
    assertCurrent?.();
    try {
      const backupData = JSON.stringify(backupResult.data, null, 2);
      await fs.writeFile(filename, base, backupData);
    } catch (error) {
      console.info(`Failed to restore ${filename} from backup:`, error);
    }
    return backupResult.data as T;
  }

  return defaultValue;
}

/**
 * A cancellable save must never expose a proposed value through backup
 * recovery. Keep the last committed value there until the main write succeeds.
 */
export async function safeSaveJSON(
  fs: FileSystem,
  filename: string,
  base: BaseDir,
  data: unknown,
  guard?: { assertCurrent: () => void; previous: unknown },
): Promise<void> {
  const backupFilename = `${filename}.bak`;
  const jsonData = JSON.stringify(data);

  for (const path of [backupFilename, filename]) {
    guard?.assertCurrent();
    try {
      const content = guard && path === backupFilename ? JSON.stringify(guard.previous) : jsonData;
      await fs.writeFile(path, base, content);
    } catch (error) {
      console.error(`Failed to save ${filename}:`, error);
      throw new Error(`Failed to save ${filename}: ${error}`);
    }
  }

  if (guard) {
    // The main file is committed. A failed refresh cannot undo it or turn
    // this into a failed import after other windows can see the new shelf.
    try {
      guard.assertCurrent();
      await fs.writeFile(backupFilename, base, jsonData);
    } catch (error) {
      console.warn(`Could not refresh committed backup for ${filename}:`, error);
    }
  }
}
