import { describe, expect, test } from 'bun:test';
import { buildDeviceCommandArgs } from '../src/adb/client.ts';
import {
  AdbStreamFrameParser,
  encodeAdbProtocolRequest,
  inferConnectionType,
  parseBatteryInfo,
  parseDevicesLong,
  parseMemInfo,
  parseThirdPartyPackages,
  parseTrackDevicesPayload,
} from '../src/adb/parsers.ts';

describe('ADB parsers & protocol framing', () => {
  test('parseDevicesLong parses USB, Wi-Fi, emulator, unauthorized and offline devices', () => {
    const sample = [
      'List of devices attached',
      'emulator-5554          device product:sdk_gphone64_arm64 model:sdk_gphone64_arm64 device:emu64a transport_id:1',
      '192.168.1.42:5555      device product:husky model:Pixel_8_Pro device:husky transport_id:2',
      'adb-1A2B3C4D-xyz._adb-tls-connect._tcp device product:dm3q model:SM_S918B device:dm3q transport_id:3',
      'R58M12345AB            unauthorized usb:1-1 transport_id:4',
      '0123456789ABCDEF       offline transport_id:5',
      '',
    ].join('\n');

    const devices = parseDevicesLong(sample);
    expect(devices).toHaveLength(5);

    expect(devices[0]).toEqual({
      serial: 'emulator-5554',
      state: 'device',
      connection: 'emulator',
      product: 'sdk_gphone64_arm64',
      model: 'sdk gphone64 arm64',
      device: 'emu64a',
      transportId: '1',
    });

    expect(devices[1]).toEqual({
      serial: '192.168.1.42:5555',
      state: 'device',
      connection: 'wifi',
      product: 'husky',
      model: 'Pixel 8 Pro',
      device: 'husky',
      transportId: '2',
    });

    expect(devices[2]).toEqual({
      serial: 'adb-1A2B3C4D-xyz._adb-tls-connect._tcp',
      state: 'device',
      connection: 'wifi',
      product: 'dm3q',
      model: 'SM S918B',
      device: 'dm3q',
      transportId: '3',
    });

    expect(devices[3]).toEqual({
      serial: 'R58M12345AB',
      state: 'unauthorized',
      connection: 'usb',
      transportId: '4',
    });

    expect(devices[4]).toEqual({
      serial: '0123456789ABCDEF',
      state: 'offline',
      connection: 'usb',
      transportId: '5',
    });
  });

  test('parseDevicesLong handles empty device list and daemon startup notices', () => {
    const sample = [
      '* daemon not running; starting now at tcp:5037',
      '* daemon started successfully',
      'List of devices attached',
      '',
    ].join('\n');
    expect(parseDevicesLong(sample)).toEqual([]);
  });

  test('parseTrackDevicesPayload parses tab-separated serial and state lines', () => {
    const payload = 'emulator-5554\tdevice\n192.168.1.10:5555\toffline\n';
    expect(parseTrackDevicesPayload(payload)).toEqual([
      { serial: 'emulator-5554', state: 'device' },
      { serial: '192.168.1.10:5555', state: 'offline' },
    ]);
    expect(parseTrackDevicesPayload('')).toEqual([]);
  });

  test('encodeAdbProtocolRequest prefixes 4-digit hex byte length', () => {
    expect(encodeAdbProtocolRequest('host:track-devices')).toBe('0012host:track-devices');
    expect(encodeAdbProtocolRequest('host:version')).toBe('000chost:version');
  });

  test('AdbStreamFrameParser handles chunked OKAY + multiple frames', () => {
    const parser = new AdbStreamFrameParser();
    const frame1 = 'emulator-5554\tdevice\n';
    const frame2 = '';
    const wire =
      'OKAY' +
      frame1.length.toString(16).padStart(4, '0') +
      frame1 +
      frame2.length.toString(16).padStart(4, '0') +
      frame2;

    // Feed 3 bytes at a time to verify arbitrary TCP segmentation
    const allEvents = [];
    for (let i = 0; i < wire.length; i += 3) {
      allEvents.push(...parser.push(Buffer.from(wire.slice(i, i + 3), 'utf8')));
    }

    expect(allEvents).toEqual([
      { type: 'okay' },
      { type: 'payload', data: frame1 },
      { type: 'payload', data: '' },
    ]);
  });

  test('AdbStreamFrameParser decodes FAIL responses', () => {
    const parser = new AdbStreamFrameParser();
    const msg = 'unknown host service';
    const wire = `FAIL${msg.length.toString(16).padStart(4, '0')}${msg}`;
    expect(parser.push(Buffer.from(wire, 'utf8'))).toEqual([
      { type: 'fail', message: msg },
    ]);
  });

  test('parseThirdPartyPackages extracts and sorts package names', () => {
    const output = [
      'package:com.zebra.app',
      'package:com.alpha.demo',
      'package:org.beta.tool',
      '',
    ].join('\n');
    expect(parseThirdPartyPackages(output)).toEqual([
      'com.alpha.demo',
      'com.zebra.app',
      'org.beta.tool',
    ]);
  });

  test('inferConnectionType classifies serials accurately', () => {
    expect(inferConnectionType('emulator-5554')).toBe('emulator');
    expect(inferConnectionType('10.0.0.5:5555')).toBe('wifi');
    expect(inferConnectionType('adb-abc._adb-tls-connect._tcp')).toBe('wifi');
    expect(inferConnectionType('R58M123', true)).toBe('usb');
  });

  test('buildDeviceCommandArgs enforces non-empty -s <serial>', () => {
    expect(buildDeviceCommandArgs('emulator-5554', ['shell', 'ls'])).toEqual([
      '-s',
      'emulator-5554',
      'shell',
      'ls',
    ]);
    expect(() => buildDeviceCommandArgs('', ['shell', 'ls'])).toThrow();
    expect(() => buildDeviceCommandArgs('   ', ['shell', 'ls'])).toThrow();
  });

  test('parseBatteryInfo parses level, temperature (tenths of C) and power sources', () => {
    const sample = [
      'Current Battery Service state:',
      '  AC powered: false',
      '  USB powered: true',
      '  Wireless powered: false',
      '  status: 2',
      '  level: 84',
      '  scale: 100',
      '  temperature: 342',
    ].join('\n');

    expect(parseBatteryInfo(sample)).toEqual({
      acPowered: false,
      usbPowered: true,
      wirelessPowered: false,
      status: 2,
      level: 84,
      scale: 100,
      temperatureC: 34.2,
    });
  });

  test('parseMemInfo parses App Summary TOTAL PSS and heap breakdown', () => {
    const sample = [
      'Applications Memory Usage (in Kilobytes):',
      'Uptime: 1234567 Realtime: 1234567',
      '',
      '** MEMINFO in pid 24680 [com.example.demo] **',
      'App Summary',
      '                       Pss(KB)',
      '                        ------',
      '           Java Heap:    20480',
      '         Native Heap:    40960',
      '                Code:    10240',
      '               Stack:      512',
      '            Graphics:    30720',
      '       Private Other:     5120',
      '              System:     2048',
      '           TOTAL PSS:   110080            TOTAL RSS:   180000',
    ].join('\n');

    expect(parseMemInfo(sample)).toEqual({
      pid: 24680,
      processName: 'com.example.demo',
      totalPssKb: 110080,
      totalPssMb: 107.5,
      javaHeapKb: 20480,
      nativeHeapKb: 40960,
      graphicsKb: 30720,
    });
  });

  test('parseMemInfo parses classic TOTAL row and handles non-running package', () => {
    const classic = [
      '** MEMINFO in pid 9001 [com.legacy.app] **',
      '        TOTAL   65536    40000    12000',
    ].join('\n');
    expect(parseMemInfo(classic)).toEqual({
      pid: 9001,
      processName: 'com.legacy.app',
      totalPssKb: 65536,
      totalPssMb: 64,
    });

    expect(parseMemInfo('No process found for: com.stopped.app')).toEqual({
      notRunning: true,
    });
  });
});
