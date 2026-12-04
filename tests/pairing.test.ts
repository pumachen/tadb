import { describe, expect, test } from 'bun:test';
import {
  buildQrPairingPayload,
  createQrPairingSession,
  generateQrPng,
  normalizeHostPort,
  normalizePairingCode,
  parseDnsSdBrowseLine,
  parseDnsSdLookupLine,
  parseMdnsServices,
} from '../src/adb/pairing.ts';

describe('wireless QR & IP pairing', () => {
  test('buildQrPairingPayload produces Android 11+ WIFI:T:ADB format with escaping', () => {
    expect(buildQrPairingPayload('studio-1234abcd', 'SecretPass99')).toBe(
      'WIFI:T:ADB;S:studio-1234abcd;P:SecretPass99;;',
    );
    expect(buildQrPairingPayload('svc;1', 'p:a\\s')).toBe(
      'WIFI:T:ADB;S:svc\\;1;P:p\\:a\\\\s;;',
    );
    expect(() => buildQrPairingPayload('', 'pass')).toThrow();
  });

  test('createQrPairingSession generates unique studio- prefixed credentials', () => {
    const a = createQrPairingSession();
    const b = createQrPairingSession();
    expect(a.serviceName).toMatch(/^studio-[0-9a-f]{10}$/);
    expect(a.password).toHaveLength(12);
    expect(a.payload).toBe(`WIFI:T:ADB;S:${a.serviceName};P:${a.password};;`);
    expect(a.serviceName).not.toBe(b.serviceName);
    expect(a.password).not.toBe(b.password);
  });

  test('parseDnsSdBrowseLine and parseDnsSdLookupLine parse macOS Bonjour output', () => {
    expect(
      parseDnsSdBrowseLine(
        '22:30:01.123  Add        2  14 local.               _adb-tls-pairing._tcp.  studio-a1b2c3d4e5',
      ),
    ).toEqual({
      action: 'Add',
      instanceName: 'studio-a1b2c3d4e5',
    });
    expect(parseDnsSdBrowseLine('Browsing for _adb-tls-pairing._tcp.local.')).toBeNull();

    expect(
      parseDnsSdLookupLine(
        '22:30:01.456  studio-a1b2c3d4e5._adb-tls-pairing._tcp.local. can be reached at Pixel-8.local.:37123 (interface 14)',
      ),
    ).toEqual({
      hostname: 'Pixel-8.local',
      port: 37123,
    });
  });

  test('generateQrPng produces a valid PNG image buffer in memory', async () => {
    const creds = createQrPairingSession();
    const png = await generateQrPng(creds.payload);
    expect(png.byteLength).toBeGreaterThan(100);
    // PNG magic bytes: 89 50 4E 47 0D 0A 1A 0A
    expect(png[0]).toBe(0x89);
    expect(png[1]).toBe(0x50);
    expect(png[2]).toBe(0x4e);
    expect(png[3]).toBe(0x47);
  });

  test('parseMdnsServices parses IPv4 and IPv6 pairing and connect services', () => {
    const sample = [
      'List of discovered mdns services',
      'tadb-a1b2c3d4\t_adb-tls-pairing._tcp\t192.168.1.42:37123',
      'adb-1A2B3C4D-xyz\t_adb-tls-connect._tcp\t192.168.1.42:41234',
      'adb-ipv6-dev\t_adb-tls-connect._tcp\t[fe80::1234]:45678',
      '',
    ].join('\n');

    expect(parseMdnsServices(sample)).toEqual([
      {
        instanceName: 'tadb-a1b2c3d4',
        serviceType: '_adb-tls-pairing._tcp',
        host: '192.168.1.42',
        port: 37123,
        address: '192.168.1.42:37123',
      },
      {
        instanceName: 'adb-1A2B3C4D-xyz',
        serviceType: '_adb-tls-connect._tcp',
        host: '192.168.1.42',
        port: 41234,
        address: '192.168.1.42:41234',
      },
      {
        instanceName: 'adb-ipv6-dev',
        serviceType: '_adb-tls-connect._tcp',
        host: 'fe80::1234',
        port: 45678,
        address: '[fe80::1234]:45678',
      },
    ]);
  });

  test('normalizeHostPort validates IP:Port and supports optional defaultPort', () => {
    expect(normalizeHostPort('192.168.1.42:37123')).toEqual({
      host: '192.168.1.42',
      port: 37123,
      address: '192.168.1.42:37123',
    });
    expect(normalizeHostPort('192.168.1.42', 5555)).toEqual({
      host: '192.168.1.42',
      port: 5555,
      address: '192.168.1.42:5555',
    });
    expect(() => normalizeHostPort('192.168.1.42')).toThrow();
    expect(() => normalizeHostPort('192.168.1.42:99999')).toThrow();
    expect(() => normalizeHostPort('')).toThrow();
  });

  test('normalizePairingCode validates 6-digit codes and strips whitespace/dashes', () => {
    expect(normalizePairingCode('123456')).toBe('123456');
    expect(normalizePairingCode('123 456')).toBe('123456');
    expect(normalizePairingCode('123-456')).toBe('123456');
    expect(() => normalizePairingCode('12345')).toThrow();
    expect(() => normalizePairingCode('abcdef')).toThrow();
  });
});
