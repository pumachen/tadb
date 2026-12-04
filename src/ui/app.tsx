import path from 'node:path';
import type { EditEvent, Renderable, Session, Surface } from '@stencil-hq/tern';
import {
  normalizeApkPath,
  scanLocalApks,
  type InstallApkOptions,
  type LocalApkEntry,
} from '../adb/apk.ts';
import { AdbClient } from '../adb/client.ts';
import { enablePackageDebuggable, type DebuggableMode } from '../adb/debuggable.ts';
import {
  combineHostAndPort,
  RecentEndpointsStore,
  type RecentEndpoint,
} from '../adb/endpoints.ts';
import {
  filterLogEntries,
  LogcatStream,
  type LogEntry,
  type LogLevel,
} from '../adb/logcat.ts';
import { PerformanceMonitor, type MonitorSample } from '../adb/monitor.ts';
import {
  createQrPairingSession,
  generateQrPng,
  normalizeHostPort,
  normalizePairingCode,
  QrPairingWatcher,
  type MdnsService,
  type QrPairingCredentials,
  type QrPairingState,
} from '../adb/pairing.ts';
import type { AdbDevice, BatteryInfo } from '../adb/parsers.ts';
import { openInteractiveShellPane } from '../adb/shell-launcher.ts';
import { AdbDeviceTracker } from '../adb/tracker.ts';
import { DevicesView } from './devices.tsx';
import { applyEditEvent, applyKeyEvent, type TextFieldState } from './input-utils.ts';
import { LogcatView } from './logcat.tsx';
import { MonitorView } from './monitor.tsx';
import { PairView, type PairMode } from './pair.tsx';
import { ScreenView } from './screen.tsx';
import { ShellView, type ShellCommandRecord } from './shell.tsx';

export type ActiveTab = 'devices' | 'pair' | 'screen' | 'logcat' | 'monitor' | 'shell';

type FocusedInputKey =
  | 'apk-path-input'
  | 'ip-connect-host'
  | 'ip-connect-port'
  | 'ip-pair-addr'
  | 'ip-pair-code'
  | 'logcat-pid-filter'
  | 'logcat-keyword-filter'
  | 'dock-shell-input';

const TAB_ORDER: readonly ActiveTab[] = [
  'devices',
  'pair',
  'screen',
  'logcat',
  'monitor',
  'shell',
];

interface ToastBanner {
  readonly text: string;
  readonly tone: 'info' | 'success' | 'warning' | 'error';
}

export class TadbApp {
  readonly #session: Session;
  readonly #surface: Surface;
  readonly #client: AdbClient;
  readonly #tracker: AdbDeviceTracker;
  readonly #endpointsStore = new RecentEndpointsStore();

  #devices: AdbDevice[] = [];
  #selectedSerial: string | null = null;
  #trackerStatus: 'connecting' | 'connected' | 'reconnecting' | 'error' = 'connecting';
  #trackerDetail: string | undefined;
  #activeTab: ActiveTab = 'devices';

  #batteries: Record<string, BatteryInfo | undefined> = {};
  #packages: string[] = [];
  #selectedPackage: string | null = null;
  #selectedPkgDebuggable: boolean | null | 'loading' = null;
  #packagesLoading = false;
  #packagesError: string | null = null;
  #appActionBusy: string | null = null;
  #deviceActionBusy: string | null = null;
  #confirmClearPkg: string | null = null;
  #confirmDebuggablePkg: string | null = null;
  #debuggableProgress: string | null = null;

  // APK install state
  #apkPathInput: TextFieldState = { text: '', cursor: 0 };
  #apkOptions: InstallApkOptions = { replace: true };
  #apkInstalling = false;
  #localApks: LocalApkEntry[] = [];

  #screenBytes: Uint8Array | null = null;
  #screenBlobId: string | null = null;
  #screenCapturedAt: string | null = null;
  #screenLoading = false;
  #screenSaving = false;
  #screenError: string | null = null;
  #screenSavedPath: string | null = null;

  // Wireless connection & pairing (IP+Port / QR / Pairing Code) state
  #pairMode: PairMode = 'connect';
  #qrCredentials: QrPairingCredentials | null = null;
  #qrBlobId: string | null = null;
  #qrGenerating = false;
  #qrWatcher: QrPairingWatcher | null = null;
  #qrState: QrPairingState = {
    stage: 'idle',
    message: '准备启动无线配对监听…',
  };
  #pairAddrInput: TextFieldState = { text: '', cursor: 0 };
  #pairCodeInput: TextFieldState = { text: '', cursor: 0 };
  #connectIpInput: TextFieldState = { text: '', cursor: 0 };
  #connectPortInput: TextFieldState = { text: '5555', cursor: 4 };
  #ipBusy: 'pair' | 'connect' | 'disconnect' | null = null;
  #ipResult: { readonly text: string; readonly tone: 'success' | 'error' } | null = null;
  #recentEndpoints: RecentEndpoint[] = [];
  #discoveredServices: MdnsService[] = [];

  // Logcat state & managed subprocess
  #logcatStream: LogcatStream | null = null;
  #logEntries: LogEntry[] = [];
  #logDropped = 0;
  #logMinLevel: LogLevel = 'V';
  #logPidOrPkg: TextFieldState = { text: '', cursor: 0 };
  #logResolvedPids: Set<number> = new Set();
  #logKeyword: TextFieldState = { text: '', cursor: 0 };
  #logPaused = false;
  #logExpandedStacks: Set<number> = new Set();
  #logError: string | null = null;

  // Performance monitor state & managed timer
  #monitor: PerformanceMonitor | null = null;
  #monitorSamples: MonitorSample[] = [];
  #monitorError: string | null = null;

  // Single-command shell state & interactive escape hatch
  #shellInput: TextFieldState = { text: '', cursor: 0 };
  #shellHistory: ShellCommandRecord[] = [];
  #shellRunning = false;
  #shellNextId = 1;

  #focusedInputKey: FocusedInputKey | null = null;
  #banner: ToastBanner | null = null;
  #disposed = false;
  readonly #onSignal = (): void => {
    void this.dispose();
  };

  constructor(session: Session, surface: Surface, client: AdbClient = new AdbClient()) {
    this.#session = session;
    this.#surface = surface;
    this.#client = client;
    this.#tracker = new AdbDeviceTracker({
      client: this.#client,
      onChange: (devices) => this.#handleDevicesChanged(devices),
      onStatus: (status, detail) => {
        this.#trackerStatus = status;
        this.#trackerDetail = detail;
        this.render();
      },
    });
  }

  start(): void {
    process.on('SIGINT', this.#onSignal);
    process.on('SIGTERM', this.#onSignal);
    this.#tracker.start();
    void this.#loadRecentEndpoints();
    void this.#scanLocalApks();
    this.render();
  }

  async run(): Promise<void> {
    this.start();
    try {
      for await (const input of this.#session) {
        if (input.type === 'event') {
          if (input.event.ev === 'focus') {
            this.#surface.focus(input.event.id);
          }
          continue;
        }
        const { key } = input;
        if (key.name === 'c' && key.ctrl) {
          break;
        }

        if (this.#focusedInputKey !== null) {
          if (key.name === 'escape') {
            this.#blurInput();
            continue;
          }
          if (key.name === 'enter') {
            this.#submitFocusedInput();
            continue;
          }
          if (key.name === 'tab') {
            this.#blurInput();
            const idx = TAB_ORDER.indexOf(this.#activeTab);
            const nextIdx = key.shift
              ? (idx - 1 + TAB_ORDER.length) % TAB_ORDER.length
              : (idx + 1) % TAB_ORDER.length;
            this.#switchTab(TAB_ORDER[nextIdx]!);
            continue;
          }
          const prev = this.#getFocusedFieldState();
          if (prev) {
            const next = applyKeyEvent(prev, key);
            if (next !== null) {
              this.#setFocusedFieldState(next);
              this.render();
            }
          }
          continue;
        }

        if (
          key.name === 'escape' ||
          (key.name === 'q' && !key.ctrl && !key.alt && !key.meta)
        ) {
          break;
        }
        if (key.name === 'tab') {
          const idx = TAB_ORDER.indexOf(this.#activeTab);
          const nextIdx = key.shift
            ? (idx - 1 + TAB_ORDER.length) % TAB_ORDER.length
            : (idx + 1) % TAB_ORDER.length;
          this.#switchTab(TAB_ORDER[nextIdx]!);
        } else if (key.name === 'r' && !key.ctrl && !key.alt && !key.meta) {
          if (this.#activeTab === 'screen') {
            void this.#refreshScreen();
          } else if (this.#activeTab === 'devices') {
            void this.#refreshPackages();
            void this.#refreshAllBatteries();
          } else if (this.#activeTab === 'pair') {
            void this.#refreshMdnsServices();
          }
        }
      }
    } finally {
      await this.dispose();
    }
  }

  #focusInput(nodeId: string, key: FocusedInputKey): void {
    this.#focusedInputKey = key;
    this.#surface.focus(nodeId);
  }

  #blurInput(): void {
    if (this.#focusedInputKey === null) return;
    this.#focusedInputKey = null;
    this.#surface.focus(null);
  }

  #getFocusedFieldState(): TextFieldState | null {
    switch (this.#focusedInputKey) {
      case 'apk-path-input':
        return this.#apkPathInput;
      case 'ip-connect-host':
        return this.#connectIpInput;
      case 'ip-connect-port':
        return this.#connectPortInput;
      case 'ip-pair-addr':
        return this.#pairAddrInput;
      case 'ip-pair-code':
        return this.#pairCodeInput;
      case 'logcat-pid-filter':
        return this.#logPidOrPkg;
      case 'logcat-keyword-filter':
        return this.#logKeyword;
      case 'dock-shell-input':
        return this.#shellInput;
      default:
        return null;
    }
  }

  #setFocusedFieldState(state: TextFieldState): void {
    switch (this.#focusedInputKey) {
      case 'apk-path-input':
        this.#apkPathInput = state;
        break;
      case 'ip-connect-host':
        this.#connectIpInput = state;
        break;
      case 'ip-connect-port':
        this.#connectPortInput = state;
        break;
      case 'ip-pair-addr':
        this.#pairAddrInput = state;
        break;
      case 'ip-pair-code':
        this.#pairCodeInput = state;
        break;
      case 'logcat-pid-filter': {
        this.#logPidOrPkg = state;
        const q = state.text.trim();
        if (!q || /^\d+$/.test(q)) {
          this.#logResolvedPids = new Set();
        }
        break;
      }
      case 'logcat-keyword-filter':
        this.#logKeyword = state;
        break;
      case 'dock-shell-input':
        this.#shellInput = state;
        break;
    }
  }

  #submitFocusedInput(): void {
    switch (this.#focusedInputKey) {
      case 'apk-path-input':
        void this.#installApk();
        break;
      case 'ip-connect-host':
      case 'ip-connect-port':
        void this.#submitIpConnect();
        break;
      case 'ip-pair-addr':
      case 'ip-pair-code':
        void this.#submitIpPair();
        break;
      case 'logcat-pid-filter':
        void this.#resolvePackagePids(this.#logPidOrPkg.text.trim());
        break;
      case 'dock-shell-input':
        void this.#runShellCommand();
        break;
    }
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    process.off('SIGINT', this.#onSignal);
    process.off('SIGTERM', this.#onSignal);
    this.#stopLogcat();
    this.#stopMonitor();
    this.#stopQrPairing();
    this.#tracker.stop();
    try {
      await this.#surface.close({ keep: false });
    } catch {
      // Ignore teardown errors
    }
    try {
      await this.#session.close();
    } catch {
      // Ignore teardown errors
    }
  }

  async #loadRecentEndpoints(): Promise<void> {
    const items = await this.#endpointsStore.load();
    if (!this.#disposed) {
      this.#recentEndpoints = items;
      this.render();
    }
  }

  #getActiveDevice(): AdbDevice | null {
    if (!this.#selectedSerial) return null;
    return this.#devices.find((d) => d.serial === this.#selectedSerial) ?? null;
  }

  #handleDevicesChanged(devices: AdbDevice[]): void {
    if (this.#disposed) return;
    const prevSerial = this.#selectedSerial;
    const prevState = prevSerial
      ? this.#devices.find((d) => d.serial === prevSerial)?.state
      : undefined;
    this.#devices = devices;

    if (devices.length === 0) {
      this.#selectedSerial = null;
      this.#packages = [];
      this.#selectedPackage = null;
      this.#resetScreenState();
      this.#stopLogcat();
      this.#stopMonitor();
    } else if (!prevSerial || !devices.some((d) => d.serial === prevSerial)) {
      const firstOnline = devices.find((d) => d.state === 'device') ?? devices[0]!;
      this.#selectedSerial = firstOnline.serial;
      this.#onDeviceSwitched();
    } else {
      const nextState = devices.find((d) => d.serial === prevSerial)?.state;
      if (prevState !== nextState) {
        if (nextState !== 'device') {
          this.#stopLogcat();
          this.#stopMonitor();
        } else if (this.#activeTab === 'logcat') {
          this.#startLogcat();
        } else if (this.#activeTab === 'monitor') {
          this.#startMonitor();
        }
      }
    }

    void this.#refreshAllBatteries();
    this.render();
  }

  #selectDevice(serial: string): void {
    if (serial === this.#selectedSerial) return;
    this.#selectedSerial = serial;
    this.#onDeviceSwitched();
    this.render();
  }

  #onDeviceSwitched(): void {
    this.#confirmClearPkg = null;
    this.#confirmDebuggablePkg = null;
    this.#debuggableProgress = null;
    this.#packages = [];
    this.#selectedPackage = null;
    this.#selectedPkgDebuggable = null;
    this.#packagesError = null;
    this.#resetScreenState();
    this.#stopLogcat();
    this.#stopMonitor();
    this.#logEntries = [];
    this.#logDropped = 0;
    this.#logExpandedStacks = new Set();
    this.#logResolvedPids = new Set();
    this.#logError = null;
    this.#monitorSamples = [];
    this.#monitorError = null;

    void this.#refreshPackages();
    if (this.#activeTab === 'screen') {
      void this.#refreshScreen();
    } else if (this.#activeTab === 'logcat') {
      this.#startLogcat();
    } else if (this.#activeTab === 'monitor') {
      this.#startMonitor();
    }
  }

  #resetScreenState(): void {
    this.#screenBytes = null;
    this.#screenBlobId = null;
    this.#screenCapturedAt = null;
    this.#screenError = null;
    this.#screenSavedPath = null;
  }

  #openWirelessTab(mode: PairMode): void {
    this.#pairMode = mode;
    this.#ipResult = null;
    if (this.#activeTab !== 'pair') {
      this.#switchTab('pair');
      return;
    }
    if (mode === 'qr') {
      void this.#startQrPairing();
    } else {
      this.#stopQrPairing();
      void this.#refreshMdnsServices();
    }
    this.render();
  }

  #switchTab(tab: ActiveTab): void {
    if (this.#activeTab === tab) return;
    if (this.#focusedInputKey && this.#focusedInputKey !== 'dock-shell-input') {
      this.#blurInput();
    }
    const prev = this.#activeTab;
    this.#activeTab = tab;

    if (prev === 'logcat' && tab !== 'logcat') {
      this.#stopLogcat();
    }
    if (prev === 'monitor' && tab !== 'monitor') {
      this.#stopMonitor();
    }
    if (prev === 'pair' && tab !== 'pair') {
      this.#stopQrPairing();
    }

    if (tab === 'screen' && !this.#screenBlobId && !this.#screenLoading) {
      void this.#refreshScreen();
    } else if (tab === 'logcat') {
      this.#startLogcat();
    } else if (tab === 'monitor') {
      this.#startMonitor();
    } else if (tab === 'pair') {
      if (this.#pairMode === 'qr') {
        void this.#startQrPairing();
      } else {
        void this.#refreshMdnsServices();
      }
    }
    this.render();
  }

  async #startQrPairing(): Promise<void> {
    this.#stopQrPairing();
    if (this.#disposed) return;

    this.#qrGenerating = true;
    this.#qrBlobId = null;
    const creds = createQrPairingSession();
    this.#qrCredentials = creds;
    this.#qrState = {
      stage: 'idle',
      message: '正在生成二维码…',
    };
    this.render();

    try {
      const png = await generateQrPng(creds.payload);
      if (this.#disposed || this.#qrCredentials !== creds) return;
      this.#qrBlobId = this.#session.blob(png, 'image/png');
      this.#qrGenerating = false;

      const watcher = new QrPairingWatcher({
        client: this.#client,
        credentials: creds,
        intervalMs: 1200,
        onState: (nextState) => {
          if (this.#disposed || this.#qrWatcher !== watcher) return;
          this.#qrState = nextState;
          if (nextState.stage === 'paired') {
            this.#banner = { text: nextState.message, tone: 'success' };
            if (nextState.connectedAddress) {
              try {
                const ep = normalizeHostPort(nextState.connectedAddress);
                void this.#endpointsStore.record(ep).then((items) => {
                  if (!this.#disposed) {
                    this.#recentEndpoints = items;
                    this.render();
                  }
                });
              } catch {
                // Ignore
              }
            }
          } else if (nextState.stage === 'error') {
            this.#banner = { text: nextState.message, tone: 'error' };
          }
          this.render();
        },
        onDiscoveredConnectServices: (services) => {
          if (this.#disposed || this.#qrWatcher !== watcher) return;
          this.#discoveredServices = services;
          this.render();
        },
      });
      this.#qrWatcher = watcher;
      watcher.start();
    } catch (err) {
      if (this.#disposed) return;
      this.#qrGenerating = false;
      this.#qrState = {
        stage: 'error',
        message: `二维码生成失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
    this.render();
  }

  #stopQrPairing(): void {
    if (this.#qrWatcher) {
      this.#qrWatcher.stop();
      this.#qrWatcher = null;
    }
  }

  async #refreshMdnsServices(): Promise<void> {
    try {
      const all = await this.#client.mdnsServices();
      if (this.#disposed) return;
      this.#discoveredServices = all.filter((s) =>
        s.serviceType.includes('_adb-tls-connect._tcp'),
      );
      this.render();
    } catch {
      // Non-fatal
    }
  }

  async #submitIpPair(): Promise<void> {
    let addr: ReturnType<typeof normalizeHostPort>;
    let code: string;
    try {
      addr = normalizeHostPort(this.#pairAddrInput.text);
      code = normalizePairingCode(this.#pairCodeInput.text);
    } catch (err) {
      this.#ipResult = {
        text: err instanceof Error ? err.message : String(err),
        tone: 'error',
      };
      this.render();
      return;
    }

    this.#ipBusy = 'pair';
    this.#ipResult = null;
    this.render();

    try {
      const res = await this.#client.pair(addr.address, code);
      if (this.#disposed) return;
      const output = `${res.stdout}\n${res.stderr}`.trim();
      if (res.exitCode !== 0 || /failed/i.test(output)) {
        this.#ipResult = {
          text: `配对失败：${output || `exit ${res.exitCode}`}`,
          tone: 'error',
        };
      } else {
        this.#pairCodeInput = { text: '', cursor: 0 };
        let autoConnected: string | null = null;
        try {
          const services = await this.#client.mdnsServices();
          this.#discoveredServices = services.filter((s) =>
            s.serviceType.includes('_adb-tls-connect._tcp'),
          );
          const match = this.#discoveredServices.find((s) => s.host === addr.host);
          if (match) {
            const connRes = await this.#client.connect(match.address);
            if (connRes.exitCode === 0) {
              autoConnected = match.address;
              this.#recentEndpoints = await this.#endpointsStore.record({
                host: match.host,
                port: match.port,
                address: match.address,
              });
            }
          }
        } catch {
          // Ignore optional auto-connect failure
        }

        const msg = autoConnected
          ? `配对并自动连接成功：${autoConnected}`
          : `配对成功（${addr.address}）：${output || '请切至“IP 与端口连接”输入连接端口或等待自动上线'}`;
        this.#ipResult = { text: msg, tone: 'success' };
        this.#banner = { text: msg, tone: 'success' };
      }
    } catch (err) {
      if (this.#disposed) return;
      this.#ipResult = {
        text: err instanceof Error ? err.message : String(err),
        tone: 'error',
      };
    } finally {
      if (!this.#disposed) {
        this.#ipBusy = null;
        this.render();
      }
    }
  }

  async #submitIpConnect(addrOverride?: string): Promise<void> {
    let target: ReturnType<typeof combineHostAndPort>;
    try {
      target = addrOverride
        ? normalizeHostPort(addrOverride, 5555)
        : combineHostAndPort(this.#connectIpInput.text, this.#connectPortInput.text, 5555);
    } catch (err) {
      this.#ipResult = {
        text: err instanceof Error ? err.message : String(err),
        tone: 'error',
      };
      this.render();
      return;
    }

    this.#ipBusy = 'connect';
    this.#ipResult = null;
    this.render();

    try {
      const res = await this.#client.connect(target.address);
      if (this.#disposed) return;
      const output = `${res.stdout}\n${res.stderr}`.trim();
      if (res.exitCode !== 0 || /failed|unable|refused|cannot/i.test(output)) {
        this.#ipResult = {
          text: `连接失败：${output || `exit ${res.exitCode}`}`,
          tone: 'error',
        };
      } else {
        this.#connectIpInput = { text: target.host, cursor: target.host.length };
        this.#connectPortInput = {
          text: String(target.port),
          cursor: String(target.port).length,
        };
        this.#recentEndpoints = await this.#endpointsStore.record(target);
        const msg = `已连接无线设备：${target.address}`;
        this.#ipResult = { text: msg, tone: 'success' };
        this.#banner = { text: msg, tone: 'success' };
      }
    } catch (err) {
      if (this.#disposed) return;
      this.#ipResult = {
        text: err instanceof Error ? err.message : String(err),
        tone: 'error',
      };
    } finally {
      if (!this.#disposed) {
        this.#ipBusy = null;
        this.render();
      }
    }
  }

  async #submitIpDisconnect(addrOverride?: string): Promise<void> {
    let address: string;
    try {
      if (addrOverride) {
        address = addrOverride;
      } else {
        const target = combineHostAndPort(
          this.#connectIpInput.text,
          this.#connectPortInput.text,
          5555,
        );
        address = target.address;
      }
    } catch (err) {
      this.#ipResult = {
        text: err instanceof Error ? err.message : String(err),
        tone: 'error',
      };
      this.render();
      return;
    }

    this.#ipBusy = 'disconnect';
    this.#deviceActionBusy = `disconnect:${address}`;
    this.#ipResult = null;
    this.render();

    try {
      const res = await this.#client.disconnect(address);
      if (this.#disposed) return;
      const output = `${res.stdout}\n${res.stderr}`.trim();
      if (res.exitCode !== 0 || /error|no such device/i.test(output)) {
        const msg = `断开失败：${output || `exit ${res.exitCode}`}`;
        this.#ipResult = { text: msg, tone: 'error' };
        this.#banner = { text: msg, tone: 'error' };
      } else {
        const msg = `已断开无线连接：${address}`;
        this.#ipResult = { text: msg, tone: 'success' };
        this.#banner = { text: msg, tone: 'success' };
      }
    } catch (err) {
      if (this.#disposed) return;
      const msg = err instanceof Error ? err.message : String(err);
      this.#ipResult = { text: msg, tone: 'error' };
      this.#banner = { text: msg, tone: 'error' };
    } finally {
      if (!this.#disposed) {
        this.#ipBusy = null;
        this.#deviceActionBusy = null;
        this.render();
      }
    }
  }

  async #enableWirelessFromUsb(serial: string): Promise<void> {
    this.#deviceActionBusy = `tcpip:${serial}`;
    this.render();

    try {
      const ip = await this.#client.getDeviceWlanIp(serial);
      if (this.#disposed) return;
      if (!ip) {
        this.#banner = {
          text: `未检测到设备 ${serial} 的 Wi-Fi IP，请确认设备已连接同一局域网`,
          tone: 'error',
        };
        return;
      }

      const tcpRes = await this.#client.enableTcpip(serial, 5555);
      if (this.#disposed) return;
      if (tcpRes.exitCode !== 0) {
        this.#banner = {
          text: `开启 tcpip:5555 失败：${tcpRes.stderr.trim() || tcpRes.stdout.trim()}`,
          tone: 'error',
        };
        return;
      }

      // Brief pause for adbd on device to restart in TCP mode
      await new Promise((r) => setTimeout(r, 800));
      if (this.#disposed) return;

      const address = `${ip}:5555`;
      const connRes = await this.#client.connect(address);
      if (this.#disposed) return;
      const out = `${connRes.stdout}\n${connRes.stderr}`.trim();
      if (connRes.exitCode !== 0 || /failed|unable|refused/i.test(out)) {
        this.#banner = {
          text: `已开启 tcpip:5555，但连接 ${address} 失败：${out}`,
          tone: 'warning',
        };
      } else {
        const dev = this.#devices.find((d) => d.serial === serial);
        this.#recentEndpoints = await this.#endpointsStore.record(
          { host: ip, port: 5555, address },
          dev?.model,
        );
        this.#banner = {
          text: `已开启无线调试并连接：${address}（现在可安全拔掉 USB 线）`,
          tone: 'success',
        };
      }
    } catch (err) {
      if (this.#disposed) return;
      this.#banner = {
        text: err instanceof Error ? err.message : String(err),
        tone: 'error',
      };
    } finally {
      if (!this.#disposed) {
        this.#deviceActionBusy = null;
        this.render();
      }
    }
  }

  #startLogcat(): void {
    this.#stopLogcat();
    const dev = this.#getActiveDevice();
    if (!dev || dev.state !== 'device' || this.#disposed) return;

    this.#logError = null;
    const stream = new LogcatStream({
      serial: dev.serial,
      capacity: 1000,
      flushIntervalMs: 75,
      onBatch: (entries, meta) => {
        if (this.#disposed || this.#logcatStream !== stream) return;
        this.#logEntries = entries;
        this.#logDropped = meta.dropped;
        this.render();
      },
      onError: (msg) => {
        if (this.#disposed || this.#logcatStream !== stream) return;
        this.#logError = msg;
        this.render();
      },
    });
    stream.setPaused(this.#logPaused);
    this.#logcatStream = stream;
    stream.start();

    if (this.#logPidOrPkg.text.trim() && !/^\d+$/.test(this.#logPidOrPkg.text.trim())) {
      void this.#resolvePackagePids(this.#logPidOrPkg.text.trim());
    }
  }

  #stopLogcat(): void {
    if (this.#logcatStream) {
      this.#logcatStream.stop();
      this.#logcatStream = null;
    }
  }

  #startMonitor(): void {
    this.#stopMonitor();
    const dev = this.#getActiveDevice();
    if (!dev || dev.state !== 'device' || this.#disposed) return;

    this.#monitorError = null;
    const monitor = new PerformanceMonitor({
      serial: dev.serial,
      packageName: this.#selectedPackage,
      client: this.#client,
      intervalMs: 1500,
      maxSamples: 40,
      onSample: (samples, error) => {
        if (this.#disposed || this.#monitor !== monitor) return;
        this.#monitorSamples = [...samples];
        this.#monitorError = error;
        const latest = samples[samples.length - 1];
        if (latest?.batteryInfo) {
          this.#batteries = { ...this.#batteries, [dev.serial]: latest.batteryInfo };
        }
        this.render();
      },
    });
    this.#monitor = monitor;
    monitor.start();
  }

  #stopMonitor(): void {
    if (this.#monitor) {
      this.#monitor.stop();
      this.#monitor = null;
    }
  }

  async #resolvePackagePids(pkgQuery: string): Promise<void> {
    const dev = this.#getActiveDevice();
    if (!dev || dev.state !== 'device' || !pkgQuery) {
      this.#logResolvedPids = new Set();
      return;
    }
    const targetSerial = dev.serial;
    try {
      const res = await this.#client.exec(targetSerial, ['shell', 'pidof', pkgQuery], {
        timeoutMs: 3000,
      });
      if (this.#disposed || this.#selectedSerial !== targetSerial) return;
      const pids = new Set<number>();
      for (const token of res.stdout.trim().split(/\s+/)) {
        const n = Number.parseInt(token, 10);
        if (Number.isFinite(n) && n > 0) pids.add(n);
      }
      this.#logResolvedPids = pids;
      this.render();
    } catch {
      // Ignore pidof failure (e.g. partial package string)
    }
  }

  async #refreshAllBatteries(): Promise<void> {
    const online = this.#devices.filter((d) => d.state === 'device');
    await Promise.all(
      online.map(async (dev) => {
        try {
          const info = await this.#client.getBatteryInfo(dev.serial);
          if (this.#disposed) return;
          this.#batteries = { ...this.#batteries, [dev.serial]: info };
        } catch {
          // Non-fatal if battery query fails
        }
      }),
    );
    if (!this.#disposed) this.render();
  }

  async #refreshPackages(): Promise<void> {
    const dev = this.#getActiveDevice();
    if (!dev || dev.state !== 'device') return;
    const targetSerial = dev.serial;
    this.#packagesLoading = true;
    this.#packagesError = null;
    this.render();

    try {
      const pkgs = await this.#client.listThirdPartyPackages(targetSerial);
      if (this.#disposed || this.#selectedSerial !== targetSerial) return;
      this.#packages = pkgs;
      if (this.#selectedPackage && !pkgs.includes(this.#selectedPackage)) {
        this.#selectedPackage = pkgs[0] ?? null;
      } else if (!this.#selectedPackage && pkgs.length > 0) {
        this.#selectedPackage = pkgs[0] ?? null;
      }
      if (this.#monitor && this.#selectedPackage) {
        this.#monitor.setPackageName(this.#selectedPackage);
      }
      void this.#refreshPackageDebuggable(this.#selectedPackage);
    } catch (err) {
      if (this.#disposed || this.#selectedSerial !== targetSerial) return;
      this.#packagesError = err instanceof Error ? err.message : String(err);
    } finally {
      if (!this.#disposed && this.#selectedSerial === targetSerial) {
        this.#packagesLoading = false;
        this.render();
      }
    }
  }

  async #scanLocalApks(): Promise<void> {
    try {
      const apks = await scanLocalApks(process.cwd());
      if (!this.#disposed) {
        this.#localApks = apks;
        this.render();
      }
    } catch {
      // Ignore scan errors
    }
  }

  async #installApk(pathOverride?: string): Promise<void> {
    const dev = this.#getActiveDevice();
    if (!dev || dev.state !== 'device') {
      this.#banner = { text: '请先选择一个在线设备再安装 APK', tone: 'warning' };
      this.render();
      return;
    }

    let resolvedPath: string;
    try {
      resolvedPath = normalizeApkPath(pathOverride ?? this.#apkPathInput.text);
    } catch (err) {
      this.#banner = {
        text: err instanceof Error ? err.message : String(err),
        tone: 'error',
      };
      this.render();
      return;
    }

    const targetSerial = dev.serial;
    this.#apkInstalling = true;
    this.#banner = {
      text: `正在安装 ${path.basename(resolvedPath)} 到 ${targetSerial}…`,
      tone: 'info',
    };
    this.render();

    try {
      const res = await this.#client.installApk(targetSerial, resolvedPath, this.#apkOptions);
      if (this.#disposed) return;
      const out = `${res.stdout}\n${res.stderr}`.trim();
      if (res.exitCode === 0 && !/failure/i.test(out)) {
        this.#banner = {
          text: `APK 安装成功：${path.basename(resolvedPath)} (${targetSerial})`,
          tone: 'success',
        };
        if (!pathOverride) {
          this.#apkPathInput = { text: '', cursor: 0 };
        }
        void this.#refreshPackages();
      } else {
        this.#banner = {
          text: `APK 安装失败：${out || `exit ${res.exitCode}`}`,
          tone: 'error',
        };
      }
    } catch (err) {
      if (this.#disposed) return;
      this.#banner = {
        text: `APK 安装异常：${err instanceof Error ? err.message : String(err)}`,
        tone: 'error',
      };
    } finally {
      if (!this.#disposed) {
        this.#apkInstalling = false;
        this.render();
      }
    }
  }

  async #runAppAction(
    kind: 'stop' | 'clear' | 'restart',
    pkg: string,
  ): Promise<void> {
    const dev = this.#getActiveDevice();
    if (!dev || dev.state !== 'device') return;
    const targetSerial = dev.serial;
    this.#appActionBusy = `${kind}:${pkg}`;
    if (kind === 'clear') this.#confirmClearPkg = null;
    this.render();

    try {
      const res =
        kind === 'stop'
          ? await this.#client.forceStop(targetSerial, pkg)
          : kind === 'clear'
            ? await this.#client.clearPackageData(targetSerial, pkg)
            : await this.#client.restartPackage(targetSerial, pkg);

      if (this.#disposed) return;
      const label = kind === 'stop' ? '强停' : kind === 'clear' ? '清数据' : '重启';
      if (res.exitCode === 0) {
        this.#banner = { text: `${label}成功：${pkg}`, tone: 'success' };
      } else {
        this.#banner = {
          text: `${label}失败 (${res.exitCode})：${res.stderr.trim() || res.stdout.trim()}`,
          tone: 'error',
        };
      }
    } catch (err) {
      if (this.#disposed) return;
      this.#banner = {
        text: err instanceof Error ? err.message : String(err),
        tone: 'error',
      };
    } finally {
      if (!this.#disposed) {
        this.#appActionBusy = null;
        this.render();
      }
    }
  }

  async #refreshPackageDebuggable(pkg: string | null): Promise<void> {
    const dev = this.#getActiveDevice();
    if (!dev || dev.state !== 'device' || !pkg) {
      this.#selectedPkgDebuggable = null;
      this.render();
      return;
    }
    const targetSerial = dev.serial;
    this.#selectedPkgDebuggable = 'loading';
    this.render();

    try {
      const result = await this.#client.isPackageDebuggable(targetSerial, pkg);
      if (this.#disposed || this.#selectedSerial !== targetSerial || this.#selectedPackage !== pkg) {
        return;
      }
      this.#selectedPkgDebuggable = result;
    } catch {
      if (this.#disposed || this.#selectedSerial !== targetSerial || this.#selectedPackage !== pkg) {
        return;
      }
      this.#selectedPkgDebuggable = null;
    }
    this.render();
  }

  async #runEnableDebuggable(pkg: string, mode: DebuggableMode): Promise<void> {
    const dev = this.#getActiveDevice();
    if (!dev || dev.state !== 'device') return;
    const targetSerial = dev.serial;
    this.#confirmDebuggablePkg = null;
    this.#appActionBusy = `debuggable-${mode}:${pkg}`;
    this.#debuggableProgress = `正在准备处理 ${pkg}…`;
    this.render();

    try {
      const res = await enablePackageDebuggable({
        client: this.#client,
        serial: targetSerial,
        packageName: pkg,
        mode,
        onProgress: (step) => {
          if (this.#disposed) return;
          this.#debuggableProgress = step;
          this.render();
        },
      });
      if (this.#disposed) return;

      if (mode === 'export') {
        const target = res.exportedPaths?.[0]
          ? res.splitCount > 1
            ? path.dirname(res.exportedPaths[0]!)
            : res.exportedPaths[0]!
          : process.cwd();
        this.#banner = {
          text: `已导出 Debuggable APK（共 ${res.splitCount} 个包）：${target}`,
          tone: 'success',
        };
      } else {
        const splitNote = res.splitCount > 1 ? `（含 ${res.splitCount} 个 Split APK）` : '';
        const uninstNote = res.uninstalledFirst ? '，已卸载旧签名版本并重装' : '，已覆盖安装';
        const verifyNote =
          res.verifiedDebuggable === true
            ? '，已验证 DEBUGGABLE 生效'
            : res.verifiedDebuggable === false
              ? '，但 dumpsys 未检测到 DEBUGGABLE'
              : '';
        this.#banner = {
          text: `${pkg} 开启 Debuggable 完成${splitNote}${uninstNote}${verifyNote}`,
          tone: res.verifiedDebuggable === false ? 'warning' : 'success',
        };
        if (this.#selectedSerial === targetSerial && this.#selectedPackage === pkg) {
          this.#selectedPkgDebuggable = res.verifiedDebuggable ?? null;
        }
      }
    } catch (err) {
      if (this.#disposed) return;
      this.#banner = {
        text: `开启 Debuggable 失败：${err instanceof Error ? err.message : String(err)}`,
        tone: 'error',
      };
    } finally {
      if (!this.#disposed) {
        this.#appActionBusy = null;
        this.#debuggableProgress = null;
        this.render();
      }
    }
  }

  async #refreshScreen(): Promise<void> {
    const dev = this.#getActiveDevice();
    if (!dev || dev.state !== 'device') return;
    const targetSerial = dev.serial;

    this.#screenLoading = true;
    this.#screenError = null;
    this.#screenSavedPath = null;
    this.render();

    try {
      const png = await this.#client.screencap(targetSerial);
      if (this.#disposed || this.#selectedSerial !== targetSerial) return;
      const blobId = this.#session.blob(png, 'image/png');
      this.#screenBytes = png;
      this.#screenBlobId = blobId;
      this.#screenCapturedAt = new Date().toLocaleTimeString();
    } catch (err) {
      if (this.#disposed || this.#selectedSerial !== targetSerial) return;
      this.#screenError = err instanceof Error ? err.message : String(err);
    } finally {
      if (!this.#disposed && this.#selectedSerial === targetSerial) {
        this.#screenLoading = false;
        this.render();
      }
    }
  }

  async #saveScreen(): Promise<void> {
    const dev = this.#getActiveDevice();
    if (!dev || !this.#screenBytes) return;

    this.#screenSaving = true;
    this.#screenError = null;
    this.render();

    try {
      const safeSerial = dev.serial.replace(/[^a-zA-Z0-9._-]/g, '_');
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const filename = `tadb-screenshot-${safeSerial}-${stamp}.png`;
      const outPath = path.resolve(process.cwd(), filename);
      await Bun.write(outPath, this.#screenBytes);
      if (this.#disposed) return;
      this.#screenSavedPath = outPath;
      this.#banner = { text: `截屏已保存至 ${filename}`, tone: 'success' };
    } catch (err) {
      if (this.#disposed) return;
      this.#screenError = err instanceof Error ? err.message : String(err);
    } finally {
      if (!this.#disposed) {
        this.#screenSaving = false;
        this.render();
      }
    }
  }

  async #runShellCommand(rawCommand?: string): Promise<void> {
    const dev = this.#getActiveDevice();
    if (!dev || dev.state !== 'device') {
      this.#banner = { text: '请先选择一个在线设备再执行 Shell 指令', tone: 'warning' };
      this.render();
      return;
    }
    const cmd = (rawCommand ?? this.#shellInput.text).trim();
    if (!cmd) return;

    this.#shellInput = { text: '', cursor: 0 };
    this.#shellRunning = true;
    this.#switchTab('shell');
    this.render();

    const start = Date.now();
    try {
      const res = await this.#client.shell(dev.serial, cmd);
      if (this.#disposed) return;
      const record: ShellCommandRecord = {
        id: this.#shellNextId++,
        serial: dev.serial,
        command: cmd,
        stdout: res.stdout,
        stderr: res.stderr,
        exitCode: res.exitCode,
        durationMs: Date.now() - start,
        executedAt: new Date().toLocaleTimeString(),
      };
      this.#shellHistory = [...this.#shellHistory.slice(-19), record];
    } catch (err) {
      if (this.#disposed) return;
      const record: ShellCommandRecord = {
        id: this.#shellNextId++,
        serial: dev.serial,
        command: cmd,
        stdout: '',
        stderr: err instanceof Error ? err.message : String(err),
        exitCode: 1,
        durationMs: Date.now() - start,
        executedAt: new Date().toLocaleTimeString(),
      };
      this.#shellHistory = [...this.#shellHistory.slice(-19), record];
    } finally {
      if (!this.#disposed) {
        this.#shellRunning = false;
        this.render();
      }
    }
  }

  async #openInteractiveShell(): Promise<void> {
    const dev = this.#getActiveDevice();
    if (!dev || dev.state !== 'device') {
      this.#banner = { text: '请先选择一个在线设备再打开交互式 Shell', tone: 'warning' };
      this.render();
      return;
    }
    const result = await openInteractiveShellPane(dev.serial);
    if (this.#disposed) return;
    if (result.ok) {
      this.#banner = {
        text: `已在新 Tern 窗格打开交互式 Shell (-s ${dev.serial})`,
        tone: 'success',
      };
    } else {
      this.#banner = {
        text: `打开交互式 Shell 失败：${result.error ?? '未知错误'}`,
        tone: 'error',
      };
    }
    this.render();
  }

  render(): void {
    if (this.#disposed) return;
    this.#surface.render(this.#buildView());
  }

  #buildView(): Renderable {
    const active = this.#getActiveDevice();
    const onlineCount = this.#devices.filter((d) => d.state === 'device').length;
    const activeBattery = active ? this.#batteries[active.serial] : undefined;

    const trackerTone =
      this.#trackerStatus === 'connected'
        ? 'success'
        : this.#trackerStatus === 'error'
          ? 'error'
          : 'warning';

    const filteredLogs =
      this.#activeTab === 'logcat'
        ? filterLogEntries(this.#logEntries, {
            minLevel: this.#logMinLevel,
            pidOrPkg: this.#logPidOrPkg.text,
            keyword: this.#logKeyword.text,
            resolvedPids: this.#logResolvedPids,
          })
        : [];

    return {
      main: (
        <col gap="md">
          <row justify="between" align="center" gap="sm">
            <text>
              <span s="title">tadb</span>
              <span s="muted"> · Tern Native ADB Console</span>
            </text>
            <row gap="xs" align="center">
              <badge tone={trackerTone}>
                {this.#trackerStatus === 'connected'
                  ? 'ADB Tracker Live'
                  : this.#trackerDetail ?? this.#trackerStatus}
              </badge>
              <button
                size="sm"
                variant="default"
                icon="link"
                onClick={() => this.#openWirelessTab('connect')}
              >
                IP 连接
              </button>
              <button
                size="sm"
                variant="default"
                icon="broadcast"
                onClick={() => this.#openWirelessTab('qr')}
              >
                扫码配对
              </button>
              <button
                size="sm"
                variant="quiet"
                keys={['q']}
                onClick={() => void this.dispose()}
              >
                退出
              </button>
            </row>
          </row>

          <stats
            items={[
              {
                label: '在线设备',
                value: String(onlineCount),
                sub: `共 ${this.#devices.length} 台`,
                tone: onlineCount > 0 ? 'success' : 'muted',
              },
              {
                label: '当前目标',
                value: active ? (active.model ?? active.serial) : '未选择',
                sub: active ? active.serial : '等待连接',
                tone: active?.state === 'device' ? 'accent' : 'muted',
              },
              {
                label: '设备电量',
                value:
                  activeBattery?.level !== undefined ? `${activeBattery.level}%` : '—',
                sub:
                  activeBattery?.temperatureC !== undefined
                    ? `${activeBattery.temperatureC.toFixed(1)}°C`
                    : '未采样',
              },
              {
                label: '第三方应用',
                value: String(this.#packages.length),
                sub: active ? 'pm list -3' : '—',
              },
            ]}
          />

          {this.#banner ? (
            <card
              tone={this.#banner.tone}
              head={this.#banner.text}
              end={
                <button
                  size="sm"
                  variant="quiet"
                  icon="x"
                  aria="关闭提示"
                  onClick={() => {
                    this.#banner = null;
                    this.render();
                  }}
                />
              }
            />
          ) : null}

          <tabs
            active={this.#activeTab}
            items={[
              { id: 'devices', label: '设备与应用' },
              { id: 'pair', label: '无线连接与配对' },
              { id: 'screen', label: '截屏预览' },
              { id: 'logcat', label: 'Logcat' },
              { id: 'monitor', label: '性能监控' },
              { id: 'shell', label: 'Shell' },
            ]}
            onSelect={(ev) => {
              if (
                ev.item === 'devices' ||
                ev.item === 'pair' ||
                ev.item === 'screen' ||
                ev.item === 'logcat' ||
                ev.item === 'monitor' ||
                ev.item === 'shell'
              ) {
                this.#switchTab(ev.item);
              }
            }}
          />

          {this.#activeTab === 'devices' ? (
            <DevicesView
              devices={this.#devices}
              selectedSerial={this.#selectedSerial}
              batteries={this.#batteries}
              packages={this.#packages}
              selectedPackage={this.#selectedPackage}
              selectedPkgDebuggable={this.#selectedPkgDebuggable}
              packagesLoading={this.#packagesLoading}
              packagesError={this.#packagesError}
              appActionBusy={this.#appActionBusy}
              deviceActionBusy={this.#deviceActionBusy}
              confirmClearPkg={this.#confirmClearPkg}
              confirmDebuggablePkg={this.#confirmDebuggablePkg}
              debuggableProgress={this.#debuggableProgress}
              apkPathInput={this.#apkPathInput}
              apkOptions={this.#apkOptions}
              apkInstalling={this.#apkInstalling}
              localApks={this.#localApks}
              onSelectDevice={(serial) => this.#selectDevice(serial)}
              onOpenIpConnect={() => this.#openWirelessTab('connect')}
              onEnableWireless={(serial) => void this.#enableWirelessFromUsb(serial)}
              onDisconnectDevice={(serial) => void this.#submitIpDisconnect(serial)}
              onEditApkPath={(ev) => {
                this.#apkPathInput = applyEditEvent(this.#apkPathInput, ev);
                this.render();
              }}
              onFocusApkPath={(id) => this.#focusInput(id, 'apk-path-input')}
              onClearApkPath={() => {
                this.#apkPathInput = { text: '', cursor: 0 };
                this.render();
              }}
              onToggleApkOption={(key) => {
                const cur = key === 'replace' ? (this.#apkOptions.replace ?? true) : Boolean(this.#apkOptions[key]);
                this.#apkOptions = { ...this.#apkOptions, [key]: !cur };
                this.render();
              }}
              onInstallApk={(p) => void this.#installApk(p)}
              onScanLocalApks={() => void this.#scanLocalApks()}
              onRefreshPackages={() => void this.#refreshPackages()}
              onSelectPackage={(pkg) => {
                this.#selectedPackage = pkg;
                this.#confirmClearPkg = null;
                this.#confirmDebuggablePkg = null;
                void this.#refreshPackageDebuggable(pkg);
                this.render();
              }}
              onForceStop={(pkg) => void this.#runAppAction('stop', pkg)}
              onRequestClear={(pkg) => {
                this.#confirmDebuggablePkg = null;
                this.#confirmClearPkg = pkg;
                this.render();
              }}
              onConfirmClear={(pkg) => void this.#runAppAction('clear', pkg)}
              onCancelClear={() => {
                this.#confirmClearPkg = null;
                this.render();
              }}
              onRestartApp={(pkg) => void this.#runAppAction('restart', pkg)}
              onRequestDebuggable={(pkg) => {
                this.#confirmClearPkg = null;
                this.#confirmDebuggablePkg = pkg;
                this.render();
              }}
              onConfirmDebuggable={(pkg, mode) => void this.#runEnableDebuggable(pkg, mode)}
              onCancelDebuggable={() => {
                this.#confirmDebuggablePkg = null;
                this.render();
              }}
            />
          ) : this.#activeTab === 'pair' ? (
            <PairView
              mode={this.#pairMode}
              qrCredentials={this.#qrCredentials}
              qrBlobId={this.#qrBlobId}
              qrState={this.#qrState}
              qrGenerating={this.#qrGenerating}
              pairAddrInput={this.#pairAddrInput}
              pairCodeInput={this.#pairCodeInput}
              connectIpInput={this.#connectIpInput}
              connectPortInput={this.#connectPortInput}
              ipBusy={this.#ipBusy}
              ipResult={this.#ipResult}
              recentEndpoints={this.#recentEndpoints}
              discoveredServices={this.#discoveredServices}
              onChangeMode={(mode) => this.#openWirelessTab(mode)}
              onRegenerateQr={() => void this.#startQrPairing()}
              onEditPairAddr={(ev) => {
                this.#pairAddrInput = applyEditEvent(this.#pairAddrInput, ev);
                this.render();
              }}
              onFocusPairAddr={(id) => this.#focusInput(id, 'ip-pair-addr')}
              onClearPairAddr={() => {
                this.#pairAddrInput = { text: '', cursor: 0 };
                this.render();
              }}
              onEditPairCode={(ev) => {
                this.#pairCodeInput = applyEditEvent(this.#pairCodeInput, ev);
                this.render();
              }}
              onFocusPairCode={(id) => this.#focusInput(id, 'ip-pair-code')}
              onClearPairCode={() => {
                this.#pairCodeInput = { text: '', cursor: 0 };
                this.render();
              }}
              onSubmitIpPair={() => void this.#submitIpPair()}
              onEditConnectIp={(ev) => {
                this.#connectIpInput = applyEditEvent(this.#connectIpInput, ev);
                this.render();
              }}
              onFocusConnectIp={(id) => this.#focusInput(id, 'ip-connect-host')}
              onClearConnectIp={() => {
                this.#connectIpInput = { text: '', cursor: 0 };
                this.render();
              }}
              onEditConnectPort={(ev) => {
                this.#connectPortInput = applyEditEvent(this.#connectPortInput, ev);
                this.render();
              }}
              onFocusConnectPort={(id) => this.#focusInput(id, 'ip-connect-port')}
              onClearConnectPort={() => {
                this.#connectPortInput = { text: '', cursor: 0 };
                this.render();
              }}
              onSubmitConnect={(addr) => void this.#submitIpConnect(addr)}
              onSubmitDisconnect={(addr) => void this.#submitIpDisconnect(addr)}
              onRemoveRecentEndpoint={(address) => {
                void this.#endpointsStore.remove(address).then((items) => {
                  if (!this.#disposed) {
                    this.#recentEndpoints = items;
                    this.render();
                  }
                });
              }}
              onRefreshMdns={() => void this.#refreshMdnsServices()}
            />
          ) : this.#activeTab === 'screen' ? (
            <ScreenView
              device={active}
              blobId={this.#screenBlobId}
              byteLength={this.#screenBytes?.length ?? 0}
              capturedAt={this.#screenCapturedAt}
              loading={this.#screenLoading}
              saving={this.#screenSaving}
              error={this.#screenError}
              savedPath={this.#screenSavedPath}
              onRefresh={() => void this.#refreshScreen()}
              onSave={() => void this.#saveScreen()}
            />
          ) : this.#activeTab === 'logcat' ? (
            <LogcatView
              device={active}
              entries={filteredLogs}
              totalBuffered={this.#logEntries.length}
              droppedCount={this.#logDropped}
              minLevel={this.#logMinLevel}
              pidOrPkg={this.#logPidOrPkg}
              keyword={this.#logKeyword}
              paused={this.#logPaused}
              expandedStacks={this.#logExpandedStacks}
              streamError={this.#logError}
              onChangeLevel={(level) => {
                this.#logMinLevel = level;
                this.render();
              }}
              onEditPidOrPkg={(ev: EditEvent) => {
                this.#logPidOrPkg = applyEditEvent(this.#logPidOrPkg, ev);
                const q = this.#logPidOrPkg.text.trim();
                if (!q || /^\d+$/.test(q)) {
                  this.#logResolvedPids = new Set();
                }
                this.render();
              }}
              onFocusPidOrPkg={(id) => this.#focusInput(id, 'logcat-pid-filter')}
              onClearPidOrPkg={() => {
                this.#logPidOrPkg = { text: '', cursor: 0 };
                this.#logResolvedPids = new Set();
                this.render();
              }}
              onSubmitPidOrPkg={(text) => {
                this.#logPidOrPkg = { text, cursor: text.length };
                void this.#resolvePackagePids(text.trim());
                this.render();
              }}
              onEditKeyword={(ev: EditEvent) => {
                this.#logKeyword = applyEditEvent(this.#logKeyword, ev);
                this.render();
              }}
              onFocusKeyword={(id) => this.#focusInput(id, 'logcat-keyword-filter')}
              onClearKeyword={() => {
                this.#logKeyword = { text: '', cursor: 0 };
                this.render();
              }}
              onTogglePause={() => {
                this.#logPaused = !this.#logPaused;
                this.#logcatStream?.setPaused(this.#logPaused);
                this.render();
              }}
              onClearLogs={() => {
                this.#logcatStream?.clear();
                this.#logEntries = [];
                this.#logExpandedStacks = new Set();
                this.render();
              }}
              onToggleStack={(entryId, collapsed) => {
                const next = new Set(this.#logExpandedStacks);
                if (collapsed) {
                  next.delete(entryId);
                } else {
                  next.add(entryId);
                }
                this.#logExpandedStacks = next;
                this.render();
              }}
            />
          ) : this.#activeTab === 'monitor' ? (
            <MonitorView
              device={active}
              packages={this.#packages}
              selectedPackage={this.#selectedPackage}
              samples={this.#monitorSamples}
              error={this.#monitorError}
              onSelectPackage={(pkg) => {
                this.#selectedPackage = pkg;
                this.#monitorSamples = [];
                this.#monitor?.setPackageName(pkg);
                this.render();
              }}
              onClearSamples={() => {
                this.#monitor?.clear();
                this.#monitorSamples = [];
                this.render();
              }}
            />
          ) : (
            <ShellView
              device={active}
              history={this.#shellHistory}
              running={this.#shellRunning}
              onClearHistory={() => {
                this.#shellHistory = [];
                this.render();
              }}
              onOpenInteractiveShell={() => void this.#openInteractiveShell()}
            />
          )}
        </col>
      ),
      dock: (
        <col gap="xs">
          <row gap="xs" align="center">
            <input
              key="dock-shell-input"
              icon="terminal"
              mono
              clear
              sendable
              grow={1}
              prefix={active ? `adb -s ${active.serial} shell` : 'adb shell'}
              placeholder="输入单条非交互式指令并按 Enter 执行…"
              text={this.#shellInput.text}
              cursor={this.#shellInput.cursor}
              buttons={[
                {
                  act: 'run',
                  text: '执行',
                  icon: 'run',
                  variant: 'primary',
                  disabled: !active || active.state !== 'device' || this.#shellRunning,
                  busy: this.#shellRunning,
                },
                {
                  act: 'interactive',
                  text: '打开交互式 Shell',
                  icon: 'terminal',
                  variant: 'default',
                  disabled: !active || active.state !== 'device',
                },
              ]}
              onFocus={(ev) => this.#focusInput(ev.id, 'dock-shell-input')}
              onEdit={(ev: EditEvent) => {
                this.#shellInput = applyEditEvent(this.#shellInput, ev);
                this.render();
              }}
              onSend={(ev) => void this.#runShellCommand(ev.text)}
              onAction={{
                clear: () => {
                  this.#shellInput = { text: '', cursor: 0 };
                  this.render();
                },
                run: () => void this.#runShellCommand(),
                interactive: () => void this.#openInteractiveShell(),
              }}
            />
          </row>
          <status>
            <seg icon="keyboard" text="Tab 切换页签 · r 刷新 · q / Esc 退出" />
            <seg
              side="right"
              icon="plug"
              text={active ? `-s ${active.serial}` : 'no device'}
            />
          </status>
        </col>
      ),
    };
  }
}
