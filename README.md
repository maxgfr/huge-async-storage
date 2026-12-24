# huge-async-storage

A robust wrapper around [React Native's AsyncStorage](https://react-native-async-storage.github.io/async-storage/) that stores values larger than the size of one AsyncStorage entry, by splitting them into chunks.

## Features

- **No per-entry limit**: Splits data into chunks of at most 1MB, so that Android can read them back
- **TypeScript support**: Full type safety with generics
- **Promise-based API**: Modern async/await syntax
- **Error handling**: Comprehensive error messages for debugging
- **Idempotent operations**: Safe to call multiple times
- **Safe replacement**: The former data stays readable until the new data is stored whole
- **Null-safety**: Handles missing or corrupted data gracefully

## Installation

```sh
yarn add huge-async-storage @react-native-async-storage/async-storage
# or
npm install huge-async-storage @react-native-async-storage/async-storage
```

AsyncStorage contains native code: React Native links it only when it is a direct dependency of your app.

Versions 2 (from 2.2.0) and 3 of AsyncStorage work. With version 3, this library uses its default storage, the one that reads the data stored with version 2.

## Quick Start

```tsx
import { storeAsync, getAsync, hasAsync, removeAsync } from "huge-async-storage";

// Store large data: 2.3MB of JSON, automatically chunked
await storeAsync('users', { list: Array(100000).fill({ id: 1, name: 'John' }) });

// Retrieve the data
if (await hasAsync('users')) {
  const users = await getAsync('users');
}

// Remove the data
await removeAsync('users');
```

## API Reference

### `storeAsync<T>(key: string, data: T): Promise<void>`

Stores data by splitting it into manageable chunks and saving them to AsyncStorage.

#### Parameters

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `key` | `string` | Yes | The storage key. Must be non-empty and not whitespace-only. |
| `data` | `T` | Yes | The data to store. Will be JSON serialized. |

#### Throws

- `Error` - If key is empty or whitespace-only
- `Error` - If data cannot be serialized (e.g., circular references, `undefined`)
- `Error` - If storage operation fails (with automatic cleanup of partial data)

#### Side Effects

- Creates multiple keys in AsyncStorage: `key0`, `key1`, ..., `keyN` for data chunks, and `key.next0`, `key.next1`... for a moment when it replaces data
- Stores chunk count under the original `key`
- Removes the chunks that longer former data left under the same key
- On failure, for example when the storage is full, removes the new chunks and keeps the former data
- Resolves once the data is stored, even if some former chunk could not be removed. The key remembers it: the next `storeAsync` removes it, and `removeAsync` fails as long as it cannot

#### Examples

```typescript
// Simple object
await storeAsync('user', { name: 'Alice', age: 30 });

// Large array (will be chunked automatically)
const largeData = { items: Array(300000).fill('data') }; // 2.1MB of JSON
await storeAsync('large', largeData);

// Null values are supported
await storeAsync('settings', null);

// Complex nested objects
await storeAsync('config', {
  database: { host: 'localhost', port: 5432 },
  features: ['auth', 'logging', 'caching']
});
```

---

### `getAsync<T>(key: string): Promise<T>`

Retrieves and reconstructs data that was stored using `storeAsync`.

#### Parameters

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `key` | `string` | Yes | The storage key to retrieve. |

#### Returns

`Promise<T>` - The reconstructed data with the original type.

#### Throws

- `Error` - If key is empty or whitespace-only
- `Error` - If no data exists for the given key
- `Error` - If chunk count is invalid or corrupted
- `Error` - If any chunk is missing, or if the last write lost the data (storage corruption)
- `Error` - If data cannot be parsed as valid JSON

#### Examples

```typescript
// With explicit type
interface User {
  name: string;
  age: number;
  active: boolean;
}

const user = await getAsync<User>('user');
console.log(user.name); // Type-safe access

// Type inference
const settings = await getAsync<{ theme: 'light' | 'dark' }>('settings');

// Array types
const items = await getAsync<number[]>('numbers');
items.map(n => n * 2); // Type-safe operations
```

---

### `hasAsync(key: string): Promise<boolean>`

Tells whether data is stored under a key, without reading the data itself. `getAsync` throws when there is none.

#### Throws

- `Error` - If key is empty or whitespace-only

#### Examples

```typescript
const settings = (await hasAsync('settings'))
  ? await getAsync<{ theme: string }>('settings')
  : { theme: 'light' };
```

---

### `removeAsync(key: string): Promise<void>`

Removes all chunks and metadata associated with a key.

#### Parameters

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `key` | `string` | Yes | The storage key to remove. |

#### Throws

- `Error` - If key is empty or whitespace-only
- `Error` - If chunk count is invalid
- `Error` - If removal operation fails

#### Side Effects

- Removes all chunk keys (`key0`, `key1`, ..., `keyN`)
- Removes the metadata key

#### Behavior

- **Idempotent**: Calling `removeAsync` multiple times on the same key is safe
- **Silent success**: If the key doesn't exist, the operation succeeds without error

#### Examples

```typescript
// Remove stored data
await removeAsync('tempData');

// Safe to call multiple times
await removeAsync('cache');
await removeAsync('cache'); // No error thrown

// Non-existent keys are handled gracefully
await removeAsync('neverStored'); // Success, no error
```

---

## How It Works

### Chunking Strategy

1. Data is serialized to JSON using `JSON.stringify()`
2. The serialized string is split into chunks of at most 1,000,000 bytes in UTF-8, never in the middle of a character
3. Each chunk is stored with a numeric suffix: `key0`, `key1`, `key2`, etc.
4. The total number of chunks is stored under the original key

### Replacing Data

1. The new chunks are written next to the former ones, under `key.next0`, `key.next1`...
2. A single write of the original key switches from the former data to the new one
3. The new chunks move to `key0`, `key1`..., and the former ones are removed

If the app stops at any moment, `getAsync` returns either the former data or the new one, and the next `storeAsync` or `removeAsync` finishes the cleanup. A value that fits in one chunk before and after is replaced by a single write.

This takes room for both the former and the new data. When the storage refuses, for example to replace 4MB in the 6MB of Android, the former data is kept in memory, removed, and written again on failure. **If the app stops during that, the data is lost**: `getAsync` then throws a storage corruption error.

At rest the layout is the one of every former version of this library, which can read the data, and the other way around. After an interrupted replacement, versions before 1.2.3 read the former data, or fail with `Invalid chunk count` if the switch was done, until this version stores the key again.

### Example Flow

```
storeAsync('myData', largeObject)
  ↓
JSON.stringify(largeObject) → '{"items":[...]}' (2.5MB)
  ↓
Split into chunks:
  - myData0: 1,000,000 bytes
  - myData1: 1,000,000 bytes
  - myData2: 500,000 bytes
  ↓
Store chunk count:
  - myData: "3"
```

### Storage Layout

```
AsyncStorage Keys:
┌─────────────────────────────────────┐
│ myData    → "3" (chunk count)       │
│ myData0   → chunk 1 (1MB)           │
│ myData1   → chunk 2 (1MB)           │
│ myData2   → chunk 3 (remaining)     │
└─────────────────────────────────────┘
```

## Error Handling

All functions provide error messages to help diagnose issues. They name the key, and never show what is stored:

```typescript
try {
  await getAsync('corrupted');
} catch (error) {
  // Error: Storage corruption: chunk 2 of 5 missing for key "corrupted"
  console.error(error.message);
}
```

### Common Errors

| Error | Cause | Solution |
|-------|-------|----------|
| `Storage key cannot be empty` | Empty or whitespace key | Provide a valid key |
| `No data found for key "x"` | Key doesn't exist | Check if data was stored |
| `Invalid chunk count for key "x"` | Corrupted metadata, or a value that this library did not write | Store the data again. `removeAsync` refuses such a key |
| `Storage corruption: chunk N of M missing` | Partial data loss | Store the data again |
| `Storage corruption: the last write did not finish` | The app stopped during the first save, or it stopped, or the storage failed, while there was no room for both the former and the new data | Store the data again |
| `Failed to parse data for key "x"` | Invalid JSON | Check data integrity |

## Best Practices

### 1. Use Type Guards

```typescript
interface UserProfile {
  id: string;
  name: string;
  email?: string;
}

const user = await getAsync<UserProfile>('user');
if (user?.email) {
  sendEmail(user.email);
}
```

### 2. Handle Errors Gracefully

```typescript
async function loadConfig() {
  try {
    const config = await getAsync<Config>('config');
    return config ?? defaultConfig;
  } catch (error) {
    console.warn('Failed to load config, using defaults');
    return defaultConfig;
  }
}
```

### 3. Clean Up Unused Data

```typescript
// Remove old data when no longer needed
await removeAsync('tempCache');
```

### 4. Avoid Very Large Keys

Short keys are more efficient:
```typescript
// Good
await storeAsync('usr', userData);

// Avoid
await storeAsync('veryLongKeyNameThatWastesMemory', userData);
```

## Limitations

- **Chunk Size**: Fixed at 1MB per chunk for compatibility across platforms
- **Total Size**: Chunks count towards the total size of AsyncStorage, 6MB on Android unless you [increase it](https://react-native-async-storage.github.io/2.0/advanced/IncreaseDbSize/). Replacing data is safest with room for the former and the new data together
- **Key Names**: `data` uses the entries `data0`, `data1`... and `data.next0`, `data.next1`...: do not use both a key and the same key followed by a number or by `.next`, such as `page` and `page1`, or `page` and `page.next`
- **Concurrency**: Operations on the same key run one after the other, in the order of the calls, and so do the stores of all keys, within one JavaScript runtime. A headless task or a second copy of this library does not wait for the others
- **Memory Usage**: Retrieving very large data loads everything into memory, and so does storing it
- **App killed while saving**: Replaced data survives it, except when the storage is [too full for both](#replacing-data). If the app stops during the first save of a key, `getAsync` throws a storage corruption error, and the chunks already written stay until `storeAsync` or `removeAsync` runs for that key

## Platform Support

| Platform | Total Storage | Per-Entry Limit | Chunk Size | Notes |
|----------|---------------|-----------------|------------|-------|
| **iOS** | No documented limit | No documented limit | 1MB | |
| **Android** | ~6MB default (configurable) | ~2MB (WindowCursor SQLite) | 1MB | Below the 2MB per-entry limit |

### Why 1MB Chunk Size?

The 1MB chunk size is specifically designed to work within Android's **WindowCursor SQLite limit** of approximately 2MB per entry:

> *"Per-entry is limited by a size of a WindowCursor, a buffer used to read data from SQLite. Currently it's size is around 2 MB."* — AsyncStorage Documentation

By using 1MB chunks, this library:
- ✅ Stays safely below Android's 2MB per-entry limit
- ✅ Works across iOS and Android without platform-specific code

## License

[MIT](LICENSE)