import path from 'node:path';
import type { Renderable, Session, Surface } from '@stencil-hq/tern';
import { AdbClient } from '../adb/client.ts';
import type { AdbDevice, BatteryInfo } from '../adb/parsers.ts';
import { AdbDeviceTracker } from '../adb/tracker.ts';
import { DevicesView } from './devices.tsx';
import { ScreenView } from './screen.tsx';

export type ActiveTab = 'devices' | 'screen';

interface ToastBanner {
  readonly text: string;
  readonly tone: 'info' | 'success' | 'warning' | 'error';
}

export class TadbApp {
  readonly #session: Session;
  readonly #surface: Surface;
  readonly #client: AdbClient;
  readonly #tracker: AdbDeviceTracker;

  #devices: AdbDevice[] = [];
  #selectedSerial: string | null = null;
  #trackerStatus: 'connecting' | 'connected' | 'reconnecting' | 'error' = 'connecting';
  #trackerDetail: string | undefined;
  #activeTab: ActiveTab = 'devices';

  #batteries: Record<string, BatteryInfo | undefined> = {};
  #packages: string[] = [];
  #selectedPackage: string | null = null;
  #packagesLoading = false;
  #packagesError: string | null = null;
  #appActionBusy: string | null = null;
  #confirmClearPkg: string | null = null;

  #screenBytes: Uint8Array | null = null;
  #screenBlobId: string | null = null;
  #screenCapturedAt: string | null = null;
  #screenLoading = false;
  #screenSaving = false;
  #screenError: string | null = null;
  #screenSavedPath: string | null = null;

  #banner: ToastBanner | null = null;
  #disposed = false;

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
    this.#tracker.start();
    this.render();
  }

  async run(): Promise<void> {
    this.start();
    try {
      for await (const input of this.#session) {
        if (input.type !== 'key') continue;
        const { key } = input;
        if (
          key.name === 'escape' ||
          (key.name === 'c' && key.ctrl) ||
          (key.name === 'q' && !key.ctrl && !key.alt && !key.meta)
        ) {
          break;
        }
        if (key.name === 'tab') {
          this.#switchTab(this.#activeTab === 'devices' ? 'screen' : 'devices');
        } else if (key.name === 'r' && !key.ctrl && !key.alt && !key.meta) {
          if (this.#activeTab === 'screen') {
            void this.#refreshScreen();
          } else {
            void this.#refreshPackages();
            void this.#refreshAllBatteries();
          }
        }
      }
    } finally {
      await this.dispose();
    }
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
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

  #getActiveDevice(): AdbDevice | null {
    if (!this.#selectedSerial) return null;
    return this.#devices.find((d) => d.serial === this.#selectedSerial) ?? null;
  }

  #handleDevicesChanged(devices: AdbDevice[]): void {
    if (this.#disposed) return;
    const prevSerial = this.#selectedSerial;
    this.#devices = devices;

    if (devices.length === 0) {
      this.#selectedSerial = null;
      this.#packages = [];
      this.#selectedPackage = null;
      this.#resetScreenState();
    } else if (!prevSerial || !devices.some((d) => d.serial === prevSerial)) {
      const firstOnline = devices.find((d) => d.state === 'device') ?? devices[0]!;
      this.#selectedSerial = firstOnline.serial;
      this.#onDeviceSwitched();
    } else if (prevSerial !== this.#selectedSerial) {
      this.#onDeviceSwitched();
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
    this.#packages = [];
    this.#selectedPackage = null;
    this.#packagesError = null;
    this.#resetScreenState();
    void this.#refreshPackages();
    if (this.#activeTab === 'screen') {
      void this.#refreshScreen();
    }
  }

  #resetScreenState(): void {
    this.#screenBytes = null;
    this.#screenBlobId = null;
    this.#screenCapturedAt = null;
    this.#screenError = null;
    this.#screenSavedPath = null;
  }

  #switchTab(tab: ActiveTab): void {
    if (this.#activeTab === tab) return;
    this.#activeTab = tab;
    if (tab === 'screen' && !this.#screenBlobId && !this.#screenLoading) {
      void this.#refreshScreen();
    }
    this.render();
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
              { id: 'screen', label: '截屏预览' },
            ]}
            onSelect={(ev) => {
              if (ev.item === 'devices' || ev.item === 'screen') {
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
              packagesLoading={this.#packagesLoading}
              packagesError={this.#packagesError}
              appActionBusy={this.#appActionBusy}
              confirmClearPkg={this.#confirmClearPkg}
              onSelectDevice={(serial) => this.#selectDevice(serial)}
              onRefreshPackages={() => void this.#refreshPackages()}
              onSelectPackage={(pkg) => {
                this.#selectedPackage = pkg;
                this.#confirmClearPkg = null;
                this.render();
              }}
              onForceStop={(pkg) => void this.#runAppAction('stop', pkg)}
              onRequestClear={(pkg) => {
                this.#confirmClearPkg = pkg;
                this.render();
              }}
              onConfirmClear={(pkg) => void this.#runAppAction('clear', pkg)}
              onCancelClear={() => {
                this.#confirmClearPkg = null;
                this.render();
              }}
              onRestartApp={(pkg) => void this.#runAppAction('restart', pkg)}
            />
          ) : (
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
          )}
        </col>
      ),
      dock: (
        <status>
          <seg icon="keyboard" text="Tab 切换页签 · r 刷新 · q / Esc 退出" />
          <seg
            side="right"
            icon="plug"
            text={active ? `-s ${active.serial}` : 'no device'}
          />
        </status>
      ),
    };
  }
}
