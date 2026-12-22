import AsyncStorage from '@react-native-async-storage/async-storage';

/**
 * Android cannot read back an entry larger than about 2MB.
 * Using at most 1MB of UTF-8 per chunk provides a safety margin.
 */
const MAX_CHUNK_BYTES = 1_000_000;

/**
 * Splits a text into chunks of at most {@link MAX_CHUNK_BYTES} in UTF-8,
 * the encoding used by the native side. A surrogate pair is never cut in two:
 * each half alone would be lost in the conversion.
 */
function splitIntoChunks(text: string): string[] {
  const chunks: string[] = [];
  let start = 0;
  let bytes = 0;

  for (let i = 0; i < text.length; ) {
    const codePoint = text.codePointAt(i)!;
    const size =
      codePoint < 0x80
        ? 1
        : codePoint < 0x800
        ? 2
        : codePoint < 0x10000
        ? 3
        : 4;

    if (bytes + size > MAX_CHUNK_BYTES) {
      chunks.push(text.slice(start, i));
      start = i;
      bytes = 0;
    }
    bytes += size;
    i += codePoint < 0x10000 ? 1 : 2;
  }

  chunks.push(text.slice(start));
  return chunks;
}

/** Last operation of each key that has one running. */
const running = new Map<string, Promise<unknown>>();

/**
 * Runs the operations on a key one after the other, in the order of the calls.
 * Each makes several calls to AsyncStorage: two stores at once would mix their
 * chunks, and a read during a store would see half of it.
 */
function inTurn<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const former = running.get(key);
  const result = former ? former.then(operation, operation) : operation();
  const forget = () => {
    if (running.get(key) === result) {
      running.delete(key);
    }
  };

  running.set(key, result);
  result.then(forget, forget);
  return result;
}

/** Number of chunks that the key already has, 0 when unknown. */
async function getStoredChunkCount(key: string): Promise<number> {
  const count = parseInt((await AsyncStorage.getItem(key)) ?? '', 10);
  return count > 0 ? count : 0;
}

/** Removes entries one by one, whatever fails on the way. */
async function removeQuietly(keys: string[]): Promise<void> {
  for (const key of keys) {
    try {
      await AsyncStorage.removeItem(key);
    } catch {
      // Ignore cleanup errors
    }
  }
}

/** Reads an entry, null when it is missing or unreadable. */
async function readQuietly(key: string): Promise<string | null> {
  try {
    return await AsyncStorage.getItem(key);
  } catch {
    return null;
  }
}

/** Writes former chunks again, from the first one. Tells whether all could be. */
async function putBack(
  key: string,
  chunks: (string | null)[],
): Promise<boolean> {
  try {
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      if (chunk === null) {
        return false;
      }
      await AsyncStorage.setItem(`${key}${i}`, chunk);
    }
    return true;
  } catch {
    return false;
  }
}

/** Storage keys of the chunks from one index to another, excluded. */
function chunkKeys(key: string, from: number, to: number): string[] {
  return Array.from({length: Math.max(0, to - from)}, (_, i) => {
    return `${key}${from + i}`;
  });
}

/**
 * Validates that a key is not empty or whitespace-only.
 * @throws {Error} If key is invalid.
 */
function validateKey(key: string): void {
  if (!key || key.trim().length === 0) {
    throw new Error('Storage key cannot be empty or whitespace-only');
  }
}

/**
 * Stores large data by splitting it into chunks, in place of any former data.
 * If the storage fails midway, for example because it is full, the former data
 * is put back. Nothing is left under the key when there was none, or when the
 * storage refuses that too.
 * @param key - The storage key to use.
 * @param data - The data to store (will be JSON serialized).
 * @throws {Error} If key is invalid, data cannot be serialized, or storage fails.
 *
 * @example
 * await storeAsync('user', { name: 'John', items: Array(1000000).fill('data') });
 */
export async function storeAsync<T>(key: string, data: T): Promise<void> {
  validateKey(key);

  // undefined, a function or a symbol has no JSON form
  const serialized: string | undefined = JSON.stringify(data);

  if (serialized === undefined) {
    throw new Error(`Cannot store empty data for key "${key}"`);
  }

  // Before waiting for its turn: the caller may change the data in the meantime
  const chunks = splitIntoChunks(serialized);
  return inTurn(key, () => writeChunks(key, chunks));
}

async function writeChunks(key: string, chunks: string[]): Promise<void> {
  const formerCount = await getStoredChunkCount(key);

  // Track written chunks and what they replace, to undo them on failure
  let writtenChunks = 0;
  const replaced: (string | null)[] = [];

  try {
    // Store chunks sequentially to ensure order and prevent race conditions
    for (let i = 0; i < chunks.length; i++) {
      if (i < formerCount) {
        replaced.push(await readQuietly(`${key}${i}`));
      }
      await AsyncStorage.setItem(`${key}${i}`, chunks[i]);
      writtenChunks++;
    }
    // Store the chunk count as the last operation
    await AsyncStorage.setItem(key, String(chunks.length));
  } catch (error) {
    // First the chunks that replace nothing: it makes room for the former ones
    await removeQuietly(chunkKeys(key, formerCount, writtenChunks));
    const restored = await putBack(key, replaced.slice(0, writtenChunks));
    if (!restored || (formerCount === 0 && writtenChunks > 0)) {
      await removeQuietly([...chunkKeys(key, 0, formerCount), key]);
    }
    throw error;
  }

  // Chunks of longer former data would otherwise stay in the storage forever
  await removeQuietly(chunkKeys(key, chunks.length, formerCount));
}

/**
 * Retrieves data that was stored using {@link storeAsync}.
 * @param key - The storage key to retrieve.
 * @returns The parsed data of type T.
 * @throws {Error} If key is invalid, data not found, chunks are missing, or JSON parsing fails.
 *
 * @example
 * const user = await getAsync<{ name: string }>('user');
 */
export async function getAsync<T>(key: string): Promise<T> {
  validateKey(key);

  return inTurn(key, () => readChunks<T>(key));
}

async function readChunks<T>(key: string): Promise<T> {
  const numberOfParts = await AsyncStorage.getItem(key);

  if (numberOfParts === null) {
    throw new Error(`No data found for key "${key}"`);
  }

  const count = parseInt(numberOfParts, 10);

  if (isNaN(count) || count < 0) {
    throw new Error(`Invalid chunk count for key "${key}": ${numberOfParts}`);
  }

  if (count === 0) {
    throw new Error(`No data found for key "${key}" (zero chunks)`);
  }

  // Collect chunks into an array for better performance
  const chunks: string[] = [];

  for (let i = 0; i < count; i++) {
    const part = await AsyncStorage.getItem(`${key}${i}`);
    if (part === null) {
      throw new Error(
        `Storage corruption: chunk ${i} of ${count} missing for key "${key}"`,
      );
    }
    chunks.push(part);
  }

  const serialized = chunks.join('');

  if (serialized.length === 0) {
    throw new Error(`No data found for key "${key}" (empty data)`);
  }

  try {
    return JSON.parse(serialized) as T;
  } catch (error) {
    throw new Error(
      `Failed to parse data for key "${key}": ${
        error instanceof Error ? error.message : 'Unknown error'
      }`,
    );
  }
}

/**
 * Tells whether data is stored under a key, without reading it.
 * @param key - The storage key to look for.
 * @returns Whether {@link getAsync} has something to read.
 * @throws {Error} If key is invalid.
 *
 * @example
 * const user = (await hasAsync('user')) ? await getAsync('user') : null;
 */
export async function hasAsync(key: string): Promise<boolean> {
  validateKey(key);

  return (await inTurn(key, () => getStoredChunkCount(key))) > 0;
}

/**
 * Removes data that was stored using {@link storeAsync}.
 * If the key doesn't exist, the function succeeds (idempotent operation).
 * @param key - The storage key to remove.
 * @throws {Error} If key is invalid or removal fails.
 *
 * @example
 * await removeAsync('user');
 */
export async function removeAsync(key: string): Promise<void> {
  validateKey(key);

  return inTurn(key, () => removeChunks(key));
}

async function removeChunks(key: string): Promise<void> {
  const numberOfParts = await AsyncStorage.getItem(key);

  // If key doesn't exist, we're already done (idempotent)
  if (numberOfParts !== null) {
    const count = parseInt(numberOfParts, 10);

    if (isNaN(count) || count < 0) {
      throw new Error(`Invalid chunk count for key "${key}": ${numberOfParts}`);
    }

    // Remove all chunks
    for (let i = 0; i < count; i++) {
      await AsyncStorage.removeItem(`${key}${i}`);
    }
    // Remove the metadata key
    await AsyncStorage.removeItem(key);
  }
  // If key doesn't exist, silently succeed (desired end state achieved)
}
