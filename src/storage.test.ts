/**
 * Tests for huge-async-storage
 *
 * These tests verify the core functionality of the storage wrapper.
 */

// Mock AsyncStorage before importing
const mockGetItem = jest.fn<Promise<string | null>, [string]>();
const mockSetItem = jest.fn<Promise<void>, [string, string]>();
const mockRemoveItem = jest.fn<Promise<void>, [string]>();
const mockClear = jest.fn<Promise<void>, []>();
const mockGetAllKeys = jest.fn<Promise<readonly string[]>, []>();
const mockMultiGet = jest.fn();
const mockMultiSet = jest.fn();
const mockMultiRemove = jest.fn();
const mockMergeItem = jest.fn();

jest.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: (...args: any[]) => mockGetItem(...args),
    setItem: (...args: any[]) => mockSetItem(...args),
    removeItem: (...args: any[]) => mockRemoveItem(...args),
    clear: (...args: any[]) => mockClear(...args),
    getAllKeys: (...args: any[]) => mockGetAllKeys(...args),
    multiGet: (...args: any[]) => mockMultiGet(...args),
    multiSet: (...args: any[]) => mockMultiSet(...args),
    multiRemove: (...args: any[]) => mockMultiRemove(...args),
    mergeItem: (...args: any[]) => mockMergeItem(...args),
  },
}));

import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {storeAsync, getAsync, hasAsync, removeAsync} from './storage';

describe('storeAsync', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('basic functionality', () => {
    it('should store a simple object', async () => {
      const data = {name: 'John', age: 30};
      mockSetItem.mockResolvedValue(undefined);

      await storeAsync('user', data);

      expect(mockSetItem).toHaveBeenCalledTimes(2); // 1 chunk + count
      expect(mockSetItem).toHaveBeenCalledWith('user0', JSON.stringify(data));
      expect(mockSetItem).toHaveBeenCalledWith('user', '1');
    });

    it('should store data larger than chunk size', async () => {
      const largeData = {items: Array(600_000).fill('x')}; // 2,400,011 bytes
      mockSetItem.mockResolvedValue(undefined);

      await storeAsync('large', largeData);

      expect(mockSetItem.mock.calls.map(([key]) => key)).toEqual([
        'large',
        'large0',
        'large1',
        'large2',
        'large',
      ]);
      expect(mockSetItem).toHaveBeenLastCalledWith('large', '3');
      const chunks = mockSetItem.mock.calls.slice(1, 4).map(([, text]) => text);
      expect(chunks.map(chunk => chunk.length)).toEqual([
        1_000_000, 1_000_000, 400_011,
      ]);
      expect(chunks.join('')).toBe(JSON.stringify(largeData));
    });

    it('should store an empty array', async () => {
      mockSetItem.mockResolvedValue(undefined);

      await storeAsync('empty', []);

      expect(mockSetItem).toHaveBeenCalledWith('empty0', '[]');
      expect(mockSetItem).toHaveBeenCalledWith('empty', '1');
    });

    it('should store an empty object', async () => {
      mockSetItem.mockResolvedValue(undefined);

      await storeAsync('emptyObj', {});

      expect(mockSetItem).toHaveBeenCalledWith('emptyObj0', '{}');
      expect(mockSetItem).toHaveBeenCalledWith('emptyObj', '1');
    });

    it('should store null values', async () => {
      mockSetItem.mockResolvedValue(undefined);

      await storeAsync('nullValue', null);

      expect(mockSetItem).toHaveBeenCalledWith('nullValue0', 'null');
      expect(mockSetItem).toHaveBeenCalledWith('nullValue', '1');
    });

    it('should store special characters in data', async () => {
      const specialData = {text: 'Hello "world"!\n\tTest\'s data'};
      mockSetItem.mockResolvedValue(undefined);

      await storeAsync('special', specialData);

      expect(mockSetItem).toHaveBeenCalledTimes(2);
    });

    it('should store unicode characters', async () => {
      const unicodeData = {emoji: '🚀🎉', chinese: '中文', arabic: 'العربية'};
      mockSetItem.mockResolvedValue(undefined);

      await storeAsync('unicode', unicodeData);

      expect(mockSetItem).toHaveBeenCalledTimes(2);
    });
  });

  describe('error handling', () => {
    it('should throw error for empty key', async () => {
      await expect(storeAsync('', {data: 'test'})).rejects.toThrow(
        'Storage key cannot be empty',
      );
    });

    it('should throw error for whitespace-only key', async () => {
      await expect(storeAsync('   ', {data: 'test'})).rejects.toThrow(
        'Storage key cannot be empty',
      );
    });

    it('should clean up chunks on storage failure', async () => {
      mockSetItem
        .mockResolvedValueOnce(undefined) // chunk 0
        .mockRejectedValueOnce(new Error('Storage full')); // chunk 1 fails

      await expect(storeAsync('fail', {data: 'test'})).rejects.toThrow(
        'Storage full',
      );

      // Should attempt to clean up the first chunk
      expect(mockRemoveItem).toHaveBeenCalledWith('fail0');
    });

    it('should handle serialization errors', async () => {
      // Circular reference cannot be serialized
      const circular: any = {name: 'test'};
      circular.self = circular;

      await expect(storeAsync('circular', circular)).rejects.toThrow();
    });

    it('should propagate storage errors', async () => {
      mockSetItem.mockRejectedValue(new Error('Disk full'));

      await expect(storeAsync('error', {data: 'test'})).rejects.toThrow(
        'Disk full',
      );
    });
  });

  describe('edge cases', () => {
    it('should store exactly at chunk boundary', async () => {
      const exactChunkData = 'x'.repeat(1_000_000);
      mockSetItem.mockResolvedValue(undefined);

      await storeAsync('exact', exactChunkData);

      // When stored as JSON string: "xxxx..." (with quotes) = 1,000,002 chars
      // So it should create 2 chunks + count
      expect(mockSetItem).toHaveBeenCalledWith('exact', '2');
    });

    it('should store just over chunk boundary', async () => {
      const overChunkData = 'x'.repeat(1_000_001);
      mockSetItem.mockResolvedValue(undefined);

      await storeAsync('over', overChunkData);

      expect(mockSetItem).toHaveBeenCalledTimes(4); // trace + 2 chunks + count
    });
  });
});

describe('getAsync', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('basic functionality', () => {
    it('should retrieve a simple stored object', async () => {
      const data = {name: 'John', age: 30};
      mockGetItem.mockImplementation(key => {
        if (key === 'user') {
          return Promise.resolve('1');
        }
        if (key === 'user0') {
          return Promise.resolve(JSON.stringify(data));
        }
        return Promise.resolve(null);
      });

      const result = await getAsync('user');

      expect(result).toEqual(data);
    });

    it('should retrieve large data across multiple chunks', async () => {
      // Create data that will span multiple chunks when JSON serialized
      const largeData = {data: 'x'.repeat(1_000_000)};
      const serialized = JSON.stringify(largeData);
      const splitPoint = 1_000_000;
      const chunk1 = serialized.slice(0, splitPoint);
      const chunk2 = serialized.slice(splitPoint);

      mockGetItem.mockImplementation(key => {
        if (key === 'large') {
          return Promise.resolve('2');
        }
        if (key === 'large0') {
          return Promise.resolve(chunk1);
        }
        if (key === 'large1') {
          return Promise.resolve(chunk2);
        }
        return Promise.resolve(null);
      });

      const result = await getAsync<typeof largeData>('large');

      expect(result).toEqual(largeData);
    });

    it('should retrieve an empty array', async () => {
      mockGetItem.mockImplementation(key => {
        if (key === 'empty') {
          return Promise.resolve('1');
        }
        if (key === 'empty0') {
          return Promise.resolve('[]');
        }
        return Promise.resolve(null);
      });

      const result = await getAsync('empty');

      expect(result).toEqual([]);
    });

    it('should retrieve an empty object', async () => {
      mockGetItem.mockImplementation(key => {
        if (key === 'emptyObj') {
          return Promise.resolve('1');
        }
        if (key === 'emptyObj0') {
          return Promise.resolve('{}');
        }
        return Promise.resolve(null);
      });

      const result = await getAsync('emptyObj');

      expect(result).toEqual({});
    });

    it('should retrieve null value', async () => {
      mockGetItem.mockImplementation(key => {
        if (key === 'nullValue') {
          return Promise.resolve('1');
        }
        if (key === 'nullValue0') {
          return Promise.resolve('null');
        }
        return Promise.resolve(null);
      });

      const result = await getAsync('nullValue');

      expect(result).toBeNull();
    });

    it('should parse complex nested objects', async () => {
      const complexData = {
        user: {name: 'John', address: {city: 'Paris', zip: '75001'}},
        tags: ['a', 'b', 'c'],
        meta: {count: 42, active: true},
      };

      mockGetItem.mockImplementation(key => {
        if (key === 'complex') {
          return Promise.resolve('1');
        }
        if (key === 'complex0') {
          return Promise.resolve(JSON.stringify(complexData));
        }
        return Promise.resolve(null);
      });

      const result = await getAsync('complex');

      expect(result).toEqual(complexData);
    });
  });

  describe('error handling', () => {
    it('should throw error for empty key', async () => {
      await expect(getAsync('')).rejects.toThrow('Storage key cannot be empty');
    });

    it('should throw error for whitespace-only key', async () => {
      await expect(getAsync('   ')).rejects.toThrow(
        'Storage key cannot be empty',
      );
    });

    it('should throw error when key does not exist', async () => {
      mockGetItem.mockResolvedValue(null);

      await expect(getAsync('nonexistent')).rejects.toThrow(
        'No data found for key "nonexistent"',
      );
    });

    it('should throw error when a chunk is missing', async () => {
      mockGetItem.mockImplementation(key => {
        if (key === 'missing') {
          return Promise.resolve('2');
        }
        if (key === 'missing0') {
          return Promise.resolve('chunk1');
        }
        if (key === 'missing1') {
          return Promise.resolve(null);
        } // Missing chunk!
        return Promise.resolve(null);
      });

      await expect(getAsync('missing')).rejects.toThrow(
        'Storage corruption: chunk 1 of 2 missing for key "missing"',
      );
    });

    it('should throw error for invalid chunk count', async () => {
      mockGetItem.mockImplementation(key => {
        if (key === 'invalid') {
          return Promise.resolve('not-a-number');
        }
        return Promise.resolve(null);
      });

      await expect(getAsync('invalid')).rejects.toThrow(
        'Invalid chunk count for key "invalid"',
      );
    });

    it('should throw error for negative chunk count', async () => {
      mockGetItem.mockImplementation(key => {
        if (key === 'negative') {
          return Promise.resolve('-1');
        }
        return Promise.resolve(null);
      });

      await expect(getAsync('negative')).rejects.toThrow(
        'Invalid chunk count for key "negative"',
      );
    });

    it('should throw error for zero chunks', async () => {
      mockGetItem.mockImplementation(key => {
        if (key === 'zero') {
          return Promise.resolve('0');
        }
        return Promise.resolve(null);
      });

      await expect(getAsync('zero')).rejects.toThrow(
        'No data found for key "zero"',
      );
    });

    it('should throw error for malformed JSON', async () => {
      mockGetItem.mockImplementation(key => {
        if (key === 'malformed') {
          return Promise.resolve('1');
        }
        if (key === 'malformed0') {
          return Promise.resolve('{invalid json}');
        }
        return Promise.resolve(null);
      });

      await expect(getAsync('malformed')).rejects.toThrow(
        'Failed to parse data for key "malformed"',
      );
    });

    it('should throw error when result is empty after concatenation', async () => {
      mockGetItem.mockImplementation(key => {
        if (key === 'empty') {
          return Promise.resolve('1');
        }
        if (key === 'empty0') {
          return Promise.resolve('');
        }
        return Promise.resolve(null);
      });

      await expect(getAsync('empty')).rejects.toThrow(
        'No data found for key "empty"',
      );
    });
  });

  describe('edge cases', () => {
    it('should handle NaN chunk count', async () => {
      mockGetItem.mockImplementation(key => {
        if (key === 'nan') {
          return Promise.resolve('NaN');
        }
        return Promise.resolve(null);
      });

      await expect(getAsync('nan')).rejects.toThrow(
        'Invalid chunk count for key "nan"',
      );
    });

    it('should handle very large chunk count', async () => {
      mockGetItem.mockImplementation(key => {
        if (key === 'largeCount') {
          return Promise.resolve('999999');
        }
        return Promise.resolve(null);
      });

      // Should fail because chunks don't actually exist
      await expect(getAsync('largeCount')).rejects.toThrow(
        'Storage corruption',
      );
    });
  });
});

describe('removeAsync', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('basic functionality', () => {
    it('should remove a single chunk entry', async () => {
      mockGetItem.mockResolvedValue('1');
      mockRemoveItem.mockResolvedValue(undefined);

      await removeAsync('user');

      expect(mockRemoveItem).toHaveBeenCalledWith('user0');
      expect(mockRemoveItem).toHaveBeenCalledWith('user');
      expect(mockRemoveItem).toHaveBeenCalledTimes(2);
    });

    it('should remove multiple chunks', async () => {
      mockGetItem.mockResolvedValue('3');
      mockRemoveItem.mockResolvedValue(undefined);

      await removeAsync('large');

      expect(mockRemoveItem).toHaveBeenCalledWith('large0');
      expect(mockRemoveItem).toHaveBeenCalledWith('large1');
      expect(mockRemoveItem).toHaveBeenCalledWith('large2');
      expect(mockRemoveItem).toHaveBeenCalledWith('large');
      expect(mockRemoveItem).toHaveBeenCalledTimes(4);
    });

    it('should succeed silently when key does not exist', async () => {
      mockGetItem.mockResolvedValue(null);

      await expect(removeAsync('nonexistent')).resolves.toBeUndefined();

      expect(mockRemoveItem).not.toHaveBeenCalled();
    });

    it('should be idempotent - removing twice should succeed', async () => {
      mockGetItem.mockResolvedValueOnce('1').mockResolvedValueOnce(null);
      mockRemoveItem.mockResolvedValue(undefined);

      await removeAsync('user');
      await removeAsync('user');

      expect(mockRemoveItem).toHaveBeenCalledTimes(2); // Only from first call
    });
  });

  describe('error handling', () => {
    it('should throw error for empty key', async () => {
      await expect(removeAsync('')).rejects.toThrow(
        'Storage key cannot be empty',
      );
    });

    it('should throw error for whitespace-only key', async () => {
      await expect(removeAsync('   ')).rejects.toThrow(
        'Storage key cannot be empty',
      );
    });

    it('should throw error for invalid chunk count', async () => {
      mockGetItem.mockResolvedValue('invalid');

      await expect(removeAsync('invalid')).rejects.toThrow(
        'Invalid chunk count for key "invalid"',
      );
    });

    it('should throw error for negative chunk count', async () => {
      mockGetItem.mockResolvedValue('-5');

      await expect(removeAsync('negative')).rejects.toThrow(
        'Invalid chunk count for key "negative"',
      );
    });

    it('should propagate storage errors during chunk removal', async () => {
      mockGetItem.mockResolvedValue('2');
      mockRemoveItem.mockRejectedValue(new Error('Disk error'));

      await expect(removeAsync('fail')).rejects.toThrow('Disk error');
    });
  });

  describe('edge cases', () => {
    it('should handle zero chunks gracefully', async () => {
      mockGetItem.mockResolvedValue('0');
      mockRemoveItem.mockResolvedValue(undefined);

      await removeAsync('zero');

      expect(mockRemoveItem).toHaveBeenCalledWith('zero');
      expect(mockRemoveItem).toHaveBeenCalledTimes(1);
    });

    it('should handle NaN chunk count', async () => {
      mockGetItem.mockResolvedValue('NaN');

      await expect(removeAsync('nan')).rejects.toThrow(
        'Invalid chunk count for key "nan"',
      );
    });
  });
});

describe('integration scenarios', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('should handle complete store-get-remove cycle', async () => {
    const data = {items: ['a', 'b', 'c']};

    // Store
    mockSetItem.mockResolvedValue(undefined);
    await storeAsync('cycle', data);
    expect(mockSetItem).toHaveBeenCalledTimes(2);

    // Get
    mockGetItem.mockImplementation(key => {
      if (key === 'cycle') {
        return Promise.resolve('1');
      }
      if (key === 'cycle0') {
        return Promise.resolve(JSON.stringify(data));
      }
      return Promise.resolve(null);
    });
    const retrieved = await getAsync('cycle');
    expect(retrieved).toEqual(data);

    // Remove
    mockGetItem.mockResolvedValue('1');
    mockRemoveItem.mockResolvedValue(undefined);
    await removeAsync('cycle');
    expect(mockRemoveItem).toHaveBeenCalledWith('cycle0');
    expect(mockRemoveItem).toHaveBeenCalledWith('cycle');
  });

  it('should handle multiple keys independently', async () => {
    mockSetItem.mockResolvedValue(undefined);

    await Promise.all([
      storeAsync('key1', {value: 1}),
      storeAsync('key2', {value: 2}),
      storeAsync('key3', {value: 3}),
    ]);

    expect(mockSetItem).toHaveBeenCalledTimes(6); // 3 keys * 2 operations each
  });

  it('should handle overwriting existing data', async () => {
    mockSetItem.mockResolvedValue(undefined);

    // First write
    await storeAsync('overwrite', {version: 1});

    // Second write (should overwrite)
    await storeAsync('overwrite', {version: 2});

    expect(mockSetItem).toHaveBeenCalledWith(
      'overwrite0',
      expect.stringContaining('version'),
    );
    expect(mockSetItem).toHaveBeenCalledTimes(4); // 2 per write
  });
});

describe('type safety', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('should preserve type information for objects', async () => {
    interface User {
      name: string;
      age: number;
      active: boolean;
    }

    const user: User = {name: 'Alice', age: 30, active: true};

    mockSetItem.mockResolvedValue(undefined);
    mockGetItem.mockImplementation(key => {
      if (key === 'user') {
        return Promise.resolve('1');
      }
      if (key === 'user0') {
        return Promise.resolve(JSON.stringify(user));
      }
      return Promise.resolve(null);
    });

    await storeAsync<User>('user', user);
    const retrieved = await getAsync<User>('user');

    // Type should be preserved
    expect(retrieved.name).toBe('Alice');
    expect(retrieved.age).toBe(30);
    expect(retrieved.active).toBe(true);
  });

  it('should work with arrays', async () => {
    const numbers = [1, 2, 3, 4, 5];

    mockSetItem.mockResolvedValue(undefined);
    mockGetItem.mockImplementation(key => {
      if (key === 'numbers') {
        return Promise.resolve('1');
      }
      if (key === 'numbers0') {
        return Promise.resolve(JSON.stringify(numbers));
      }
      return Promise.resolve(null);
    });

    await storeAsync('numbers', numbers);
    const retrieved = await getAsync<number[]>('numbers');

    expect(retrieved).toEqual([1, 2, 3, 4, 5]);
    expect(retrieved[0] * 2).toBe(2); // Type inference works
  });
});

describe('with a working storage', () => {
  const store = new Map<string, string>();

  beforeEach(() => {
    jest.clearAllMocks();
    store.clear();
    mockGetItem.mockImplementation(async key => store.get(key) ?? null);
    mockSetItem.mockImplementation(async (key, value) => {
      store.set(key, value);
    });
    mockRemoveItem.mockImplementation(async key => {
      store.delete(key);
    });
  });

  it('should keep the Unicode line separators', async () => {
    const text = 'before\u2028middle\u2029after\n';
    await storeAsync('text', text);
    expect(await getAsync('text')).toBe(text);
  });

  it('should keep every chunk below 1MB in UTF-8, without cutting an emoji', async () => {
    const data = {cjk: '中'.repeat(700_000), emoji: 'a' + '🚀'.repeat(300_000)};
    await storeAsync('big', data);

    const count = Number(store.get('big'));
    expect(count).toBe(4);
    for (let i = 0; i < count; i++) {
      const chunk = store.get(`big${i}`)!;
      expect(Buffer.byteLength(chunk)).toBeLessThanOrEqual(1_000_000);
      // A lone surrogate does not survive the conversion to UTF-8
      expect(Buffer.from(chunk).toString()).toBe(chunk);
    }
    expect(await getAsync('big')).toEqual(data);
  });

  it('should remove the chunks that shorter data no longer uses', async () => {
    await storeAsync('key', 'x'.repeat(2_500_000));
    expect([...store.keys()]).toEqual(['key', 'key0', 'key1', 'key2']);
    await storeAsync('key', 'short');
    expect([...store.keys()]).toEqual(['key', 'key0']);
    expect(await getAsync('key')).toBe('short');
  });

  /** Makes the storage refuse to hold more than a number of characters. */
  function limitStorage(limit: number) {
    mockSetItem.mockImplementation(async (key, value) => {
      const others = [...store].filter(([name]) => name !== key);
      const used = others.reduce((sum, [, text]) => sum + text.length, 0);
      if (used + value.length > limit) {
        throw new Error('Storage full');
      }
      store.set(key, value);
    });
  }

  it('should keep the former data when larger data does not fit', async () => {
    const former = 'x'.repeat(1_500_000);
    await storeAsync('key', former);
    const entries = new Map(store);
    limitStorage(3_000_000);

    await expect(storeAsync('key', 'y'.repeat(3_500_000))).rejects.toThrow(
      'Storage full',
    );
    expect(store).toEqual(entries);
    expect(await getAsync('key')).toBe(former);
  });

  it('should keep the former data when only the chunk count fails', async () => {
    await storeAsync('key', 'former');
    mockSetItem
      .mockImplementationOnce(async (key, value) => {
        store.set(key, value);
      })
      .mockRejectedValueOnce(new Error('Storage full'));
    await expect(storeAsync('key', 'new')).rejects.toThrow('Storage full');
    expect(await getAsync('key')).toBe('former');
  });

  it('should replace former data that cannot be read any more', async () => {
    for (const next of ['new', 'y'.repeat(1_500_000)]) {
      await storeAsync('key', 'x'.repeat(next.length));
      const former = store.get('key0');
      mockGetItem.mockImplementation(async key => {
        if (key === 'key0' && store.get(key) === former) {
          throw new Error('Row too big');
        }
        return store.get(key) ?? null;
      });
      await expect(getAsync('key')).rejects.toThrow('Row too big');
      await storeAsync('key', next);
      expect(await getAsync('key')).toBe(next);
    }
  });

  it('should leave nothing behind when the former data cannot be put back', async () => {
    await storeAsync('key', 'x'.repeat(2_500_000));
    // No room for both, and the storage breaks once the former data is removed
    limitStorage(3_000_000);
    const write = mockSetItem.getMockImplementation()!;
    let broken = false;
    mockSetItem.mockImplementation(async (key, value) => {
      if (broken) {
        throw new Error('Storage broken');
      }
      await write(key, value);
      broken = !store.has('key1') && key === 'key0';
    });

    await expect(storeAsync('key', 'y'.repeat(2_500_000))).rejects.toThrow(
      'Storage full',
    );
    expect(broken).toBe(true);
    expect(store.size).toBe(0);
    await expect(getAsync('key')).rejects.toThrow('No data found');
  });

  it('should keep the former data when nothing could be written', async () => {
    await storeAsync('key', 'former');
    mockSetItem.mockRejectedValueOnce(new Error('Storage full'));
    await expect(storeAsync('key', 'new')).rejects.toThrow('Storage full');
    expect(await getAsync('key')).toBe('former');
  });

  it('should tell whether a key has data, without reading it', async () => {
    expect(await hasAsync('key')).toBe(false);
    await storeAsync('key', null);
    mockGetItem.mockClear();
    expect(await hasAsync('key')).toBe(true);
    expect(mockGetItem.mock.calls).toEqual([['key']]);
    await removeAsync('key');
    expect(await hasAsync('key')).toBe(false);
    await expect(hasAsync(' ')).rejects.toThrow('Storage key cannot be empty');
  });

  it('should run operations on the same key one after the other', async () => {
    const long = 'x'.repeat(2_500_000);
    const draft = {text: 'short'};
    // As a screen that saves at every change does, without waiting
    const first = storeAsync('key', long);
    const second = storeAsync('key', draft);
    draft.text = 'changed after the call';
    const read = getAsync('key');
    const other = hasAsync('other');
    await Promise.all([first, second]);
    expect(await read).toEqual({text: 'short'});
    expect(await other).toBe(false);
    expect([...store.keys()]).toEqual(['key', 'key0']);
  });

  it('should go on after an operation that failed', async () => {
    mockSetItem.mockRejectedValueOnce(new Error('Storage full'));
    const failed = storeAsync('key', 'first');
    const stored = storeAsync('key', 'second');
    await expect(failed).rejects.toThrow('Storage full');
    await stored;
    expect(await getAsync('key')).toBe('second');
  });

  it('should explain why undefined cannot be stored', async () => {
    await expect(storeAsync('key', undefined)).rejects.toThrow(
      'Cannot store empty data for key "key"',
    );
  });

  it('should keep the former data when it fits only without the new one', async () => {
    const bytes = (text: string) => Buffer.byteLength(text);
    mockSetItem.mockImplementation(async (key, value) => {
      const others = [...store].filter(([name]) => name !== key);
      const used = others.reduce((sum, [, text]) => sum + bytes(text), 0);
      if (used + bytes(value) > 2_000_000) {
        throw new Error('Storage full');
      }
      store.set(key, value);
    });
    const former = 'a'.repeat(1_100_000);
    await storeAsync('key', former);
    const next = 'b'.repeat(999_998) + '😀' + 'b'.repeat(1_100_000);

    await expect(storeAsync('key', next)).rejects.toThrow('Storage full');
    expect(await getAsync('key')).toBe(former);
    expect([...store.keys()].sort()).toEqual(['key', 'key0', 'key1']);
  });

  it('should replace data that leaves no room for a second copy', async () => {
    await storeAsync('key', 'x'.repeat(4_000_000));
    limitStorage(6_000_000);
    const next = 'y'.repeat(5_000_000);
    await storeAsync('key', next);
    expect(await getAsync('key')).toBe(next);
    expect([...store.keys()].sort()).toEqual([
      'key',
      'key0',
      'key1',
      'key2',
      'key3',
      'key4',
      'key5',
    ]);

    // One small chunk before, and room for the new data but not for its move
    store.clear();
    await storeAsync('key', 'small');
    limitStorage(2_600_000);
    await storeAsync('key', 'z'.repeat(2_500_000));
    expect(await getAsync('key')).toBe('z'.repeat(2_500_000));
    expect(store.get('key')).toBe('3');
    expect(store.size).toBe(4);
  });

  it('should not touch the former data when it cannot be read for a backup', async () => {
    await storeAsync('key', 'original');
    limitStorage(1_100_000);
    let failures = 1;
    mockGetItem.mockImplementation(async key => {
      if (key === 'key0' && failures-- > 0) {
        throw new Error('Database locked');
      }
      return store.get(key) ?? null;
    });

    await expect(storeAsync('key', 'y'.repeat(1_500_000))).rejects.toThrow(
      'Storage full',
    );
    expect(failures).toBe(0);
    expect(await getAsync('key')).toBe('original');
    expect([...store]).toEqual([
      ['key0', '"original"'],
      ['key', '1'],
    ]);
  });

  it('should not lose track of a chunk that could not be removed', async () => {
    const secret = 'A'.repeat(1_000_000) + 'private tail';
    const remove = mockRemoveItem.getMockImplementation()!;
    const failFor = (name: string, times: number) =>
      mockRemoveItem.mockImplementation(async key => {
        if (key === name && times-- > 0) {
          throw new Error('Database locked');
        }
        return remove(key);
      });

    // The next store removes it
    await storeAsync('key', secret);
    failFor('key1', 1);
    await storeAsync('key', 'short');
    expect(await getAsync('key')).toBe('short');
    expect(store.get('key1')).toContain('private tail');
    await storeAsync('key', 'other');
    expect([...store.keys()].sort()).toEqual(['key', 'key0']);

    // removeAsync removes it too, and fails as long as it cannot
    await storeAsync('key', secret);
    failFor('key1', 2);
    await storeAsync('key', 'short');
    await expect(removeAsync('key')).rejects.toThrow('Database locked');
    await removeAsync('key');
    expect(store.size).toBe(0);

    // The same when the first store fails, then its cleanup
    failFor('key0', 1);
    mockSetItem
      .mockImplementationOnce(async (key, value) => {
        store.set(key, value);
      })
      .mockRejectedValueOnce(new Error('Storage full'));
    await expect(storeAsync('key', secret)).rejects.toThrow('Storage full');
    expect(await hasAsync('key')).toBe(false);
    await expect(getAsync('key')).rejects.toThrow('did not finish');
    await removeAsync('key');
    expect(store.size).toBe(0);
  });

  it('should not mix the former and the new data when a removal fails', async () => {
    const next = 'b'.repeat(1_200_000);
    await storeAsync('key', 'a'.repeat(1_200_000));

    // The new data stays in its staging keys: key1 could not be moved
    const write = mockSetItem.getMockImplementation()!;
    mockSetItem.mockImplementation(async (key, value) => {
      if (key === 'key1') {
        throw new Error('Database locked');
      }
      return write(key, value);
    });
    await storeAsync('key', next);
    expect(await getAsync('key')).toBe(next);

    // Then the storage does not answer for a moment
    mockRemoveItem
      .mockRejectedValueOnce(new Error('Database locked'))
      .mockRejectedValueOnce(new Error('Database locked'));
    await expect(removeAsync('key')).rejects.toThrow('Database locked');
    expect(await getAsync('key')).toBe(next);

    await removeAsync('key');
    expect(store.size).toBe(0);
  });

  it('should not lose a chunk of a first store that the app did not finish', async () => {
    const write = mockSetItem.getMockImplementation()!;
    for (let moment = 0; moment < 5; moment++) {
      store.clear();
      let calls = 0;
      mockSetItem.mockImplementation((key, value) =>
        // The app stops: nothing answers any more
        calls++ < moment ? write(key, value) : new Promise(() => {}),
      );
      jest.isolateModules(() => {
        const library = require('./storage') as typeof import('./storage');
        library.storeAsync('key', 'private '.repeat(300_000));
      });
      await new Promise(resolve => setTimeout(resolve, 5));
      expect(store.size).toBe(moment);

      // The app starts again
      mockSetItem.mockImplementation(write);
      expect(await hasAsync('key')).toBe(false);
      await removeAsync('key');
      expect(store.size).toBe(0);
    }
  });

  it('should not lose data to another key that is stored at the same time', async () => {
    await storeAsync('a', 'a'.repeat(2_400_000));
    await storeAsync('b', 'b'.repeat(3_400_000));
    limitStorage(6_000_000);

    const [first, second] = await Promise.allSettled([
      storeAsync('a', 'A'.repeat(3_400_000)),
      storeAsync('b', 'B'.repeat(4_800_000)),
    ]);
    const kept = (result: PromiseSettledResult<void>, former: string) =>
      result.status === 'fulfilled' ? former.toUpperCase() : former;
    expect((await getAsync<string>('a'))[0]).toBe(kept(first, 'a'));
    expect((await getAsync<string>('b'))[0]).toBe(kept(second, 'b'));
  });

  it.each(['2foo', '1700000000000', '1.5', ' 2', '1/2/3', 'next 1', '[1,2]'])(
    'should not take %j for a chunk count',
    async text => {
      store.set('key', text).set('key0', '1').set('key1', '2');
      const entries = new Map(store);

      expect(await hasAsync('key')).toBe(false);
      await expect(getAsync('key')).rejects.toThrow('Invalid chunk count');
      await expect(removeAsync('key')).rejects.toThrow('Invalid chunk count');
      expect(store).toEqual(entries);

      await storeAsync('key', 'new');
      expect(await getAsync('key')).toBe('new');
      expect(store.get('key')).toBe('1');
    },
  );

  it('should not show what is stored in its errors', async () => {
    const messages: string[] = [];
    const note = (error: Error) => messages.push(error.message);

    store.set('key', 'PRIVATE_SAMPLE');
    await getAsync('key').catch(note);
    await removeAsync('key').catch(note);
    store.set('key', '1');
    for (const text of ['PRIVATE_SAMPLE', '{"a":PRIVATE_SAMPLE}', '"PRIVATE']) {
      store.set('key0', text);
      await getAsync('key').catch(note);
    }

    expect(messages).toEqual([
      'Invalid chunk count for key "key"',
      'Invalid chunk count for key "key"',
      'Failed to parse data for key "key": invalid JSON',
      'Failed to parse data for key "key": invalid JSON',
      'Failed to parse data for key "key": invalid JSON',
    ]);
  });

  /** How the versions before 1.2.3 read a key. */
  async function readAsBefore(key: string): Promise<string> {
    const count = parseInt(store.get(key) ?? '', 10);
    if (!(count > 0)) {
      throw new Error('No data');
    }
    const chunks = Array.from({length: count}, (_, i) => {
      return store.get(`${key}${i}`) ?? 'missing';
    });
    return JSON.parse(chunks.join(''));
  }

  const sizes = {short: 5, two: 1_500_000, three: 2_500_000};
  type Size = keyof typeof sizes;
  const replacements = (Object.keys(sizes) as Size[]).flatMap(from =>
    (Object.keys(sizes) as Size[]).map(to => [from, to] as const),
  );

  describe.each(['one failure', 'an outage', 'the app killed'])(
    'with %s at any moment',
    trouble => {
      it.each(replacements)(
        'should never mix the former and the new data (%s, then %s)',
        async (from, to) => {
          const former = 'a'.repeat(sizes[from]);
          const next = 'b'.repeat(sizes[to]);
          const implementations = [
            mockGetItem,
            mockSetItem,
            mockRemoveItem,
          ].map(
            mock => mock.getMockImplementation() as (...args: any[]) => any,
          );
          let calls = 0;
          let failAt = Infinity;
          const guard = async () => {
            const call = calls++;
            if (trouble === 'one failure' ? call === failAt : call >= failAt) {
              throw new Error('Storage unavailable');
            }
          };
          const [get, set, remove] = implementations;
          mockGetItem.mockImplementation(key => guard().then(() => get(key)));
          mockSetItem.mockImplementation((key, value) =>
            guard().then(() => set(key, value)),
          );
          mockRemoveItem.mockImplementation(key =>
            guard().then(() => remove(key)),
          );

          for (let moment = 0; ; moment++) {
            store.clear();
            failAt = Infinity;
            await storeAsync('key', former);
            calls = 0;
            failAt = moment;
            const stored = await storeAsync('key', next).then(
              () => true,
              () => false,
            );
            const finished = calls <= moment;
            failAt = Infinity;

            // Room for both: one of the two is there, whole
            const read = await getAsync('key');
            expect(read === former || read === next).toBe(true);
            // A dead app never gets an answer
            if (trouble !== 'the app killed') {
              expect(read === next).toBe(stored);
            }
            // A former version of the library sees the same data, or an error
            const before = await readAsBefore('key').catch(() => read);
            expect(before === read).toBe(true);

            // The next operation leaves the usual layout, and nothing else
            if (moment % 2 === 0) {
              await storeAsync('key', next);
              expect(await readAsBefore('key')).toBe(next);
              const count = Number(store.get('key'));
              expect(store.size).toBe(count + 1);
            }
            await removeAsync('key');
            expect(store.size).toBe(0);

            if (finished) {
              expect(moment).toBeGreaterThan(2);
              break;
            }
          }
        },
      );
    },
  );

  it('should give README examples that Android stores by default', () => {
    const files = ['README.md', 'src/storage.ts'];
    const examples = files.flatMap(file => [
      ...readFileSync(file, 'utf8').matchAll(/Array\((\d+)\)\.fill\((.+?)\)/g),
    ]);
    expect(examples.length).toBeGreaterThanOrEqual(3);
    for (const [code] of examples) {
      const {length} = JSON.stringify(runInNewContext(code));
      // More than one chunk, and room to replace it: 6MB in all
      expect(length).toBeGreaterThan(1_000_000);
      expect(length).toBeLessThan(3_000_000);
    }
  });
});
