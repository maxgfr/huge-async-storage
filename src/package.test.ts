import {readFileSync} from 'fs';

const name = '@react-native-async-storage/async-storage';
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));

describe('package.json', () => {
  // A copy of its own would be the JavaScript of one major version next to the native code of
  // another, which the app links: "NativeModule: AsyncStorage is null" at the first import
  it('should use the AsyncStorage of the app, not a copy of its own', () => {
    expect(pkg.dependencies ?? {}).not.toHaveProperty([name]);
    expect(pkg.peerDependencies).toHaveProperty([name]);
  });

  it('should accept the versions 2 and 3 of AsyncStorage', () => {
    expect(pkg.peerDependencies[name].split(' || ')).toEqual([
      '^2.2.0',
      '^3.0.0',
    ]);
  });
});
