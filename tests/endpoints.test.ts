import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, test } from 'bun:test';
import {
  combineHostAndPort,
  parseDeviceWlanIp,
  RecentEndpointsStore,
  resolveConfigDir,
} from '../src/adb/endpoints.ts';

describe('IP & port connection helpers', () => {
  test('combineHostAndPort combines separate IP and port inputs with default 5555', () => {
    expect(combineHostAndPort('192.168.1.42', '41234')).toEqual({
      host: '192.168.1.42',
      port: 41234,
      address: '192.168.1.42:41234',
    });

    expect(combineHostAndPort('192.168.1.42', '')).toEqual({
      host: '192.168.1.42',
      port: 5555,
      address: '192.168.1.42:5555',
    });
  });

  test('combineHostAndPort accepts pasted IP:Port in host field when port is default or blank', () => {
    expect(combineHostAndPort('192.168.1.42:37890', '')).toEqual({
      host: '192.168.1.42',
      port: 37890,
      address: '192.168.1.42:37890',
    });

    expect(combineHostAndPort('192.168.1.42:37890', '5555')).toEqual({
      host: '192.168.1.42',
      port: 37890,
      address: '192.168.1.42:37890',
    });

    expect(combineHostAndPort('[fe80::1]:5555', '')).toEqual({
      host: 'fe80::1',
      port: 5555,
      address: '[fe80::1]:5555',
    });
  });

  test('combineHostAndPort rejects empty host or invalid ports', () => {
    expect(() => combineHostAndPort('', '5555')).toThrow();
    expect(() => combineHostAndPort('192.168.1.42', 'abc')).toThrow();
    expect(() => combineHostAndPort('192.168.1.42', '70000')).toThrow();
    expect(() => combineHostAndPort('192.168.1.42 1', '5555')).toThrow();
  });

  test('parseDeviceWlanIp extracts IPv4 from wlan0 addr and ip route outputs', () => {
    const wlanOut = [
      '28: wlan0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc mq state UP',
      '    inet 192.168.31.108/24 brd 192.168.31.255 scope global wlan0',
    ].join('\n');
    expect(parseDeviceWlanIp(wlanOut)).toBe('192.168.31.108');

    const routeOut = '10.0.0.0/24 dev wlan0 proto kernel scope link src 10.0.0.55';
    expect(parseDeviceWlanIp(routeOut)).toBe('10.0.0.55');

    expect(parseDeviceWlanIp('inet 127.0.0.1/8 scope host lo')).toBeNull();
  });

  test('RecentEndpointsStore persists, deduplicates, caps and removes endpoints', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tadb-ep-test-'));
    try {
      const store = new RecentEndpointsStore(tmpDir, 2);
      expect(await store.load()).toEqual([]);

      await store.record({ host: '192.168.1.10', port: 5555, address: '192.168.1.10:5555' }, 'Pixel');
      await store.record({ host: '192.168.1.20', port: 41234, address: '192.168.1.20:41234' });
      // Re-recording first address moves it to top without duplicate
      const afterDedupe = await store.record({
        host: '192.168.1.10',
        port: 5555,
        address: '192.168.1.10:5555',
      });
      expect(afterDedupe.map((e) => e.address)).toEqual([
        '192.168.1.10:5555',
        '192.168.1.20:41234',
      ]);
      expect(afterDedupe[0]!.label).toBe('Pixel');

      // Adding a 3rd caps at maxItems=2
      const afterCap = await store.record({
        host: '192.168.1.30',
        port: 5555,
        address: '192.168.1.30:5555',
      });
      expect(afterCap.map((e) => e.address)).toEqual([
        '192.168.1.30:5555',
        '192.168.1.10:5555',
      ]);

      const afterRemove = await store.remove('192.168.1.30:5555');
      expect(afterRemove.map((e) => e.address)).toEqual(['192.168.1.10:5555']);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test('resolveConfigDir uses APPDATA on Windows and respects TADB_CONFIG_DIR', () => {
    expect(
      resolveConfigDir({ APPDATA: 'C:\\Users\\dev\\AppData\\Roaming' }, 'win32'),
    ).toBe('C:\\Users\\dev\\AppData\\Roaming\\tadb');

    expect(
      resolveConfigDir({ TADB_CONFIG_DIR: 'D:\\custom-tadb' }, 'win32'),
    ).toBe('D:\\custom-tadb');
  });
});
