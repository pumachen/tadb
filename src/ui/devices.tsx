import type { JSX } from '@stencil-hq/tern';
import type { AdbDevice, BatteryInfo } from '../adb/parsers.ts';

export interface DevicesViewProps {
  readonly devices: readonly AdbDevice[];
  readonly selectedSerial: string | null;
  readonly batteries: Readonly<Record<string, BatteryInfo | undefined>>;
  readonly packages: readonly string[];
  readonly selectedPackage: string | null;
  readonly packagesLoading: boolean;
  readonly packagesError: string | null;
  readonly appActionBusy: string | null;
  readonly deviceActionBusy: string | null;
  readonly confirmClearPkg: string | null;
  readonly onSelectDevice: (serial: string) => void;
  readonly onOpenIpConnect: () => void;
  readonly onEnableWireless: (serial: string) => void;
  readonly onDisconnectDevice: (serial: string) => void;
  readonly onRefreshPackages: () => void;
  readonly onSelectPackage: (pkg: string) => void;
  readonly onForceStop: (pkg: string) => void;
  readonly onRequestClear: (pkg: string) => void;
  readonly onConfirmClear: (pkg: string) => void;
  readonly onCancelClear: () => void;
  readonly onRestartApp: (pkg: string) => void;
}

function connectionLabel(conn: AdbDevice['connection']): string {
  switch (conn) {
    case 'usb':
      return 'USB';
    case 'wifi':
      return 'Wi-Fi';
    case 'emulator':
      return 'Emulator';
    default:
      return 'Unknown';
  }
}

function stateTone(state: AdbDevice['state']): 'success' | 'warning' | 'error' | 'muted' {
  switch (state) {
    case 'device':
      return 'success';
    case 'unauthorized':
    case 'authorizing':
    case 'connecting':
      return 'warning';
    case 'offline':
      return 'error';
    default:
      return 'muted';
  }
}

export function DevicesView(props: DevicesViewProps): JSX.Element {
  const {
    devices,
    selectedSerial,
    batteries,
    packages,
    selectedPackage,
    packagesLoading,
    packagesError,
    appActionBusy,
    deviceActionBusy,
    confirmClearPkg,
  } = props;

  if (devices.length === 0) {
    return (
      <empty
        icon="plug"
        title="未检测到 ADB 设备"
        text="请通过 USB 连接设备，或点击下方按钮通过 IP:端口 / 二维码连接无线设备。"
      >
        <button
          variant="primary"
          icon="link"
          onClick={props.onOpenIpConnect}
        >
          通过 IP 和端口连接
        </button>
      </empty>
    );
  }

  const activeDevice = devices.find((d) => d.serial === selectedSerial) ?? null;

  return (
    <col gap="md">
      <section
        head={
          <row justify="between" align="center" gap="sm">
            <text>
              <span s="strong">在线设备</span>
              <span s="muted">（点击切换目标）</span>
            </text>
            <button
              size="sm"
              variant="default"
              icon="link"
              onClick={props.onOpenIpConnect}
            >
              IP:端口连接
            </button>
          </row>
        }
      >
        <row gap="sm" wrap>
          {devices.map((dev) => {
            const isSelected = dev.serial === selectedSerial;
            const batt = batteries[dev.serial];
            const battText =
              batt?.level !== undefined
                ? `${batt.level}%${batt.temperatureC !== undefined ? ` · ${batt.temperatureC.toFixed(1)}°C` : ''}`
                : '—';
            const title = dev.model ?? dev.device ?? dev.serial;
            const detailLines = [
              `Serial: ${dev.serial}`,
              `Conn:   ${connectionLabel(dev.connection)}   State: ${dev.state}`,
              `Batt:   ${battText}`,
            ];

            return (
              <card
                key={dev.serial}
                head={title}
                icon={dev.connection === 'wifi' ? 'broadcast' : 'laptop'}
                meta={connectionLabel(dev.connection)}
                selected={isSelected}
                tone={isSelected ? 'accent' : undefined}
                end={<badge tone={stateTone(dev.state)}>{dev.state}</badge>}
                min={{ w: '34ch' }}
                max={{ w: '46ch' }}
                onClick={() => props.onSelectDevice(dev.serial)}
              >
                <col gap="xs">
                  <rows lines={detailLines} />
                  {dev.connection === 'wifi' ? (
                    <row justify="end">
                      <button
                        size="sm"
                        variant="quiet"
                        icon="slash"
                        busy={deviceActionBusy === `disconnect:${dev.serial}`}
                        disabled={deviceActionBusy !== null}
                        onClick={() => props.onDisconnectDevice(dev.serial)}
                      >
                        断开无线
                      </button>
                    </row>
                  ) : dev.connection === 'usb' && dev.state === 'device' ? (
                    <row justify="end">
                      <button
                        size="sm"
                        variant="quiet"
                        icon="broadcast"
                        busy={deviceActionBusy === `tcpip:${dev.serial}`}
                        disabled={deviceActionBusy !== null}
                        onClick={() => props.onEnableWireless(dev.serial)}
                      >
                        转无线 (:5555)
                      </button>
                    </row>
                  ) : null}
                </col>
              </card>
            );
          })}
        </row>
      </section>

      {activeDevice && activeDevice.state === 'device' ? (
        <section
          head={
            <row justify="between" align="center" gap="sm">
              <text>
                <span s="strong">第三方应用</span>
                <span s="muted">{` (${packages.length})`}</span>
              </text>
              <button
                size="sm"
                icon="restart"
                busy={packagesLoading}
                onClick={props.onRefreshPackages}
              >
                刷新列表
              </button>
            </row>
          }
        >
          <col gap="sm">
            {packagesError ? (
              <card tone="error" head="应用列表加载失败" icon="warn">
                <text>{packagesError}</text>
              </card>
            ) : null}

            {confirmClearPkg ? (
              <card
                tone="error"
                head={`确认清除数据：${confirmClearPkg}`}
                icon="shield-alert"
                end={
                  <row gap="xs">
                    <button
                      size="sm"
                      variant="quiet"
                      onClick={props.onCancelClear}
                    >
                      取消
                    </button>
                    <button
                      size="sm"
                      variant="danger"
                      busy={appActionBusy === `clear:${confirmClearPkg}`}
                      onClick={() => props.onConfirmClear(confirmClearPkg)}
                    >
                      确认清空 (pm clear)
                    </button>
                  </row>
                }
              >
                <text>
                  <span s="muted">此操作将删除该应用的所有本地数据与登录状态，且无法撤销。</span>
                </text>
              </card>
            ) : null}

            {selectedPackage ? (
              <card
                head={selectedPackage}
                icon="package"
                meta={`设备 ${activeDevice.serial}`}
                end={
                  <row gap="xs">
                    <button
                      size="sm"
                      variant="primary"
                      icon="restart"
                      disabled={appActionBusy !== null}
                      busy={appActionBusy === `restart:${selectedPackage}`}
                      onClick={() => props.onRestartApp(selectedPackage)}
                    >
                      重启应用
                    </button>
                    <button
                      size="sm"
                      variant="default"
                      icon="stop"
                      disabled={appActionBusy !== null}
                      busy={appActionBusy === `stop:${selectedPackage}`}
                      onClick={() => props.onForceStop(selectedPackage)}
                    >
                      强停
                    </button>
                    <button
                      size="sm"
                      variant="danger"
                      icon="trash"
                      disabled={appActionBusy !== null}
                      onClick={() => props.onRequestClear(selectedPackage)}
                    >
                      清数据
                    </button>
                  </row>
                }
              >
                <text>
                  <span s="muted">
                    所有操作均显式携带 -s {activeDevice.serial} 执行。
                  </span>
                </text>
              </card>
            ) : null}

            <table
              selectable
              selected={selectedPackage ?? undefined}
              empty={packagesLoading ? '正在加载第三方应用…' : '未找到第三方应用 (pm list packages -3)'}
              cols={[
                { id: 'pkg', head: 'Package Name', mono: true, grow: 1, priority: 2 },
                { id: 'type', head: 'Scope', priority: 1 },
              ]}
              rows={packages.map((pkg) => ({
                id: pkg,
                cells: {
                  pkg,
                  type: { badge: { text: '3rd-party', tone: 'info' } },
                },
              }))}
              onSelect={(ev) => props.onSelectPackage(ev.item)}
              onActivate={(ev) => props.onSelectPackage(ev.item)}
            />
          </col>
        </section>
      ) : activeDevice ? (
        <empty
          icon="warn"
          title={`设备状态为 ${activeDevice.state}`}
          text="请在设备上确认 USB 调试授权或检查连接状态后再执行应用操作。"
        />
      ) : null}
    </col>
  );
}
