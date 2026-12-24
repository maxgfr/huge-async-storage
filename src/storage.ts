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

/** Last store that runs, or waits, under any key. */
let lastStore: Promise<unknown> = Promise.resolve();

/**
 * Runs the stores one after the other, whatever their keys. A store without
 * room for the former and the new data removes the former one for a moment:
 * another store must not take the room it needs to put it back.
 */
function storeInTurn(operation: () => Promise<void>): Promise<void> {
  const result = lastStore.then(operation, operation);
  lastStore = result;
  return result;
}

/**
 * What the main entry of a key says. At rest it is only the number of chunks,
 * as in every version of this library. While data is being replaced:
 * - `3/5`: 3 chunks can be read, and something may be left up to the 5th one.
 *   Former versions read the 3 chunks too: `parseInt` stops at the slash.
 * - `0/5`: nothing can be read, and something may be left up to the 5th chunk.
 * - `next 2 4/5`: 4 chunks can be read, the first 2 of them from the staging
 *   keys as long as these exist. Former versions refuse to read it.
 */
interface Entry {
  count: number;
  leftover: number;
  staged: number;
}

/** Null when this library did not write the text. */
function parseEntry(text: string | null): Entry | null {
  const match = /^(?:next (\d{1,6}) )?(\d{1,6})(?:\/(\d{1,6}))?$/.exec(
    text ?? '',
  );
  return (
    match && {
      count: Number(match[2]),
      leftover: Number(match[3] ?? 0),
      staged: Number(match[1] ?? 0),
    }
  );
}

const chunkKey = (key: string, index: number) => `${key}${index}`;
/** Where a chunk waits as long as the former data uses its own key. */
const stagingKey = (key: string, index: number) => `${key}.next${index}`;

/**
 * Removes the chunks from one index to another, excluded, then the first staged
 * ones. Goes on when one cannot be removed, and fails at the end. The staged
 * ones stay if a chunk does: they may be what hides former data in its key.
 */
async function removeEntries(
  key: string,
  from: number,
  to: number,
  staged: number,
): Promise<void> {
  const failures: unknown[] = [];
  const remove = async (name: string) => {
    try {
      await AsyncStorage.removeItem(name);
    } catch (error) {
      failures.push(error);
    }
  };

  for (let i = from; i < to; i++) {
    await remove(chunkKey(key, i));
  }
  const removable = failures.length > 0 ? 0 : staged;
  for (let i = 0; i < removable; i++) {
    await remove(stagingKey(key, i));
  }
  if (failures.length > 0) {
    throw failures[0];
  }
}

/**
 * Removes what is left of other data. When that fails, the main entry still
 * tells how far to look, for the next store or removal.
 */
async function tidy(
  key: string,
  count: number,
  leftover: number,
): Promise<void> {
  try {
    await AsyncStorage.setItem(key, `${count}/${leftover}`);
    await removeEntries(key, count, leftover, leftover);
    await AsyncStorage.setItem(key, String(count));
  } catch {
    // The data itself is readable: this is not a reason to fail
  }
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
 * stays. Nothing is left under the key when there was none, or when the storage
 * is too full to keep both and then refuses to take the former one back.
 * @param key - The storage key to use.
 * @param data - The data to store (will be JSON serialized).
 * @throws {Error} If key is invalid, data cannot be serialized, or storage fails.
 *
 * @example
 * await storeAsync('user', { name: 'John', items: Array(300000).fill('data') });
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
  return inTurn(key, () => storeInTurn(() => writeChunks(key, chunks)));
}

async function writeChunks(key: string, chunks: string[]): Promise<void> {
  const former = parseEntry(await AsyncStorage.getItem(key));

  if (!former || former.count === 0) {
    return writeFirst(key, chunks, former?.leftover ?? 0);
  }

  if (former.count === 1 && former.staged === 0 && chunks.length === 1) {
    // A single write replaces the data, and the count is already right
    await AsyncStorage.setItem(
      key,
      former.leftover > 0 ? `1/${former.leftover}` : '1',
    );
    await AsyncStorage.setItem(chunkKey(key, 0), chunks[0]);
    if (former.leftover > 0) {
      await tidy(key, 1, former.leftover);
    }
    return;
  }

  try {
    await replace(key, former, chunks);
  } catch (error) {
    // Most likely there is no room for the former and the new data together
    if (!(await replaceInPlace(key, chunks))) {
      throw error;
    }
  }
}

/** Writes data under a key that has none to read. */
async function writeFirst(
  key: string,
  chunks: string[],
  leftover: number,
): Promise<void> {
  const extent = Math.max(leftover, chunks.length);
  // One chunk alone needs no trace: the next store always writes over it
  const traced = leftover > 0 || chunks.length > 1;
  let written = 0;

  try {
    if (traced) {
      // If the app stops before the end, this tells what to remove
      await AsyncStorage.setItem(key, `0/${extent}`);
    }
    // Store chunks sequentially to ensure order and prevent race conditions
    for (; written < chunks.length; written++) {
      await AsyncStorage.setItem(chunkKey(key, written), chunks[written]);
    }
    // Store the chunk count as the last operation
    await AsyncStorage.setItem(
      key,
      leftover > 0 ? `${chunks.length}/${extent}` : String(chunks.length),
    );
  } catch (error) {
    await undoFirst(key, traced ? extent : written, leftover, traced);
    throw error;
  }

  if (leftover > 0) {
    await tidy(key, chunks.length, extent);
  }
}

async function undoFirst(
  key: string,
  written: number,
  staged: number,
  traced: boolean,
): Promise<void> {
  try {
    await removeEntries(key, 0, written, staged);
    if (traced) {
      await AsyncStorage.removeItem(key);
    }
  } catch {
    try {
      // Remember what is left, so that removeAsync finds it
      await AsyncStorage.setItem(key, `0/${written}`);
    } catch {
      // Nothing more can be done
    }
  }
}

/**
 * Writes the new data next to the former one, then switches to it with a single
 * write of the main entry. At every moment, one of the two can be read whole.
 * Fails only with the former data in place.
 */
async function replace(
  key: string,
  former: Entry,
  chunks: string[],
): Promise<void> {
  if (former.staged > 0) {
    // The app stopped right after the last switch: finish that move first
    for (let i = 0; i < former.staged; i++) {
      const chunk = await AsyncStorage.getItem(stagingKey(key, i));
      if (chunk !== null) {
        await AsyncStorage.setItem(chunkKey(key, i), chunk);
        await AsyncStorage.removeItem(stagingKey(key, i));
      }
    }
  }

  // The chunks after the last former one are in nobody's way: no need to stage
  const staged = Math.min(former.count, chunks.length);
  const leftover = Math.max(former.count, former.leftover, chunks.length);
  await AsyncStorage.setItem(key, `${former.count}/${leftover}`);

  try {
    for (let i = 0; i < chunks.length; i++) {
      const name = i < staged ? stagingKey(key, i) : chunkKey(key, i);
      await AsyncStorage.setItem(name, chunks[i]);
    }
    await AsyncStorage.setItem(
      key,
      `next ${staged} ${chunks.length}/${leftover}`,
    );
  } catch (error) {
    await tidy(key, former.count, leftover);
    throw error;
  }

  // The new data is stored. What follows gives it the usual layout again
  let overwritten = false;

  try {
    for (let i = 0; i < staged; i++) {
      await AsyncStorage.setItem(chunkKey(key, i), chunks[i]);
      overwritten = true;
      await AsyncStorage.removeItem(stagingKey(key, i));
    }
  } catch (error) {
    if (overwritten) {
      return;
    }
    try {
      // No room for the move, and the former chunks are whole: back to them
      await AsyncStorage.setItem(key, `${former.count}/${leftover}`);
    } catch {
      return;
    }
    await tidy(key, former.count, leftover);
    throw error;
  }

  await tidy(key, chunks.length, leftover);
}

/**
 * Removes the former data to make room for the new one, and puts it back from
 * memory on failure. Only if the app stops meanwhile, or if the storage refuses
 * that too, is the data lost: the main entry then says so.
 * @returns Whether the new data is stored.
 */
async function replaceInPlace(key: string, chunks: string[]): Promise<boolean> {
  let backup: string[];
  let leftover: number;

  try {
    const former = parseEntry(await AsyncStorage.getItem(key));
    if (!former || former.count === 0) {
      return false;
    }
    backup = await readChunks(key, former);
    leftover = Math.max(former.count, former.leftover, chunks.length);
    await AsyncStorage.setItem(key, `0/${leftover}`);
  } catch {
    return false;
  }

  const rewrite = async (parts: string[]) => {
    await removeEntries(key, 0, leftover, leftover);
    for (let i = 0; i < parts.length; i++) {
      await AsyncStorage.setItem(chunkKey(key, i), parts[i]);
    }
    await AsyncStorage.setItem(key, String(parts.length));
  };

  try {
    await rewrite(chunks);
    return true;
  } catch {
    try {
      await rewrite(backup);
    } catch {
      try {
        await removeEntries(key, 0, leftover, leftover);
        await AsyncStorage.removeItem(key);
      } catch {
        // The main entry still tells what to remove
      }
    }
    return false;
  }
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

  return inTurn(key, () => readData<T>(key));
}

async function readData<T>(key: string): Promise<T> {
  const text = await AsyncStorage.getItem(key);

  if (text === null) {
    throw new Error(`No data found for key "${key}"`);
  }

  const entry = parseEntry(text);

  // The messages never show what is stored: they often end up in logs
  if (!entry) {
    throw new Error(`Invalid chunk count for key "${key}"`);
  }

  if (entry.count === 0) {
    throw new Error(
      entry.leftover > 0
        ? `Storage corruption: the last write did not finish for key "${key}"`
        : `No data found for key "${key}" (zero chunks)`,
    );
  }

  const chunks = await readChunks(key, entry);
  const serialized = chunks.join('');

  if (serialized.length === 0) {
    throw new Error(`No data found for key "${key}" (empty data)`);
  }

  try {
    return JSON.parse(serialized) as T;
  } catch {
    // The message of JSON.parse quotes the text
    throw new Error(`Failed to parse data for key "${key}": invalid JSON`);
  }
}

async function readChunks(key: string, entry: Entry): Promise<string[]> {
  // Collect chunks into an array for better performance
  const chunks: string[] = [];

  for (let i = 0; i < entry.count; i++) {
    const part =
      (i < entry.staged
        ? await AsyncStorage.getItem(stagingKey(key, i))
        : null) ?? (await AsyncStorage.getItem(chunkKey(key, i)));
    if (part === null) {
      throw new Error(
        `Storage corruption: chunk ${i} of ${entry.count} missing for key "${key}"`,
      );
    }
    chunks.push(part);
  }

  return chunks;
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

  const text = await inTurn(key, () => AsyncStorage.getItem(key));
  return (parseEntry(text)?.count ?? 0) > 0;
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
  const text = await AsyncStorage.getItem(key);

  // If key doesn't exist, we're already done (idempotent)
  if (text === null) {
    return;
  }

  const entry = parseEntry(text);

  if (!entry) {
    throw new Error(`Invalid chunk count for key "${key}"`);
  }

  const {count, leftover} = entry;
  await removeEntries(key, 0, Math.max(count, leftover), leftover);
  // Remove the metadata key last: without it, nothing tells what to remove
  await AsyncStorage.removeItem(key);
}
