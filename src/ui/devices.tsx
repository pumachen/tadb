import type { EditEvent, JSX } from '@stencil-hq/tern';
import type { InstallApkOptions, LocalApkEntry } from '../adb/apk.ts';
import type { DebuggableMode } from '../adb/debuggable.ts';
import type { AdbDevice, BatteryInfo } from '../adb/parsers.ts';
import type { TextFieldState } from './input-utils.ts';

export interface DevicesViewProps {
  readonly devices: readonly AdbDevice[];
  readonly selectedSerial: string | null;
  readonly batteries: Readonly<Record<string, BatteryInfo | undefined>>;
  readonly packages: readonly string[];
  readonly selectedPackage: string | null;
  readonly selectedPkgDebuggable: boolean | null | 'loading';
  readonly packagesLoading: boolean;
  readonly packagesError: string | null;
  readonly appActionBusy: string | null;
  readonly deviceActionBusy: string | null;
  readonly confirmClearPkg: string | null;
  readonly confirmDebuggablePkg: string | null;
  readonly debuggableProgress: string | null;
  readonly apkPathInput: TextFieldState;
  readonly apkOptions: InstallApkOptions;
  readonly apkInstalling: boolean;
  readonly localApks: readonly LocalApkEntry[];
  readonly onSelectDevice: (serial: string) => void;
  readonly onOpenIpConnect: () => void;
  readonly onEnableWireless: (serial: string) => void;
  readonly onDisconnectDevice: (serial: string) => void;
  readonly onEditApkPath: (ev: EditEvent) => void;
  readonly onFocusApkPath: (nodeId: string) => void;
  readonly onClearApkPath: () => void;
  readonly onToggleApkOption: (key: keyof InstallApkOptions) => void;
  readonly onInstallApk: (pathOverride?: string) => void;
  readonly onScanLocalApks: () => void;
  readonly onRefreshPackages: () => void;
  readonly onSelectPackage: (pkg: string) => void;
  readonly onForceStop: (pkg: string) => void;
  readonly onRequestClear: (pkg: string) => void;
  readonly onConfirmClear: (pkg: string) => void;
  readonly onCancelClear: () => void;
  readonly onRestartApp: (pkg: string) => void;
  readonly onRequestDebuggable: (pkg: string) => void;
  readonly onConfirmDebuggable: (pkg: string, mode: DebuggableMode) => void;
  readonly onCancelDebuggable: () => void;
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

function formatApkSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function DevicesView(props: DevicesViewProps): JSX.Element {
  const {
    devices,
    selectedSerial,
    batteries,
    packages,
    selectedPackage,
    selectedPkgDebuggable,
    packagesLoading,
    packagesError,
    appActionBusy,
    deviceActionBusy,
    confirmClearPkg,
    confirmDebuggablePkg,
    debuggableProgress,
    apkPathInput,
    apkOptions,
    apkInstalling,
    localApks,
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
        <col gap="md">
          <card
            head="安装 APK (adb install)"
            icon="download"
            meta={`目标设备 ${activeDevice.serial}`}
            end={
              <button
                size="sm"
                variant="quiet"
                icon="search"
                onClick={props.onScanLocalApks}
              >
                扫描当前目录 APK
              </button>
            }
          >
            <col gap="sm">
              <input
                key="apk-path-input"
                icon="package"
                mono
                clear
                sendable
                placeholder="输入或直接拖入 .apk 文件路径（支持 ~/... 与引号路径）…"
                text={apkPathInput.text}
                cursor={apkPathInput.cursor}
                buttons={[
                  {
                    act: 'install',
                    text: '安装 APK',
                    icon: 'download',
                    variant: 'primary',
                    disabled: apkInstalling,
                    busy: apkInstalling,
                  },
                ]}
                onFocus={(ev) => props.onFocusApkPath(ev.id)}
                onEdit={props.onEditApkPath}
                onSend={() => props.onInstallApk()}
                onAction={{
                  clear: props.onClearApkPath,
                  install: () => props.onInstallApk(),
                }}
              />

              <row gap="xs" wrap align="center">
                <button
                  size="sm"
                  variant={apkOptions.replace !== false ? 'default' : 'quiet'}
                  on={apkOptions.replace !== false}
                  onClick={() => props.onToggleApkOption('replace')}
                >
                  -r 覆盖安装
                </button>
                <button
                  size="sm"
                  variant={apkOptions.downgrade ? 'default' : 'quiet'}
                  on={Boolean(apkOptions.downgrade)}
                  onClick={() => props.onToggleApkOption('downgrade')}
                >
                  -d 允许降级
                </button>
                <button
                  size="sm"
                  variant={apkOptions.grantPermissions ? 'default' : 'quiet'}
                  on={Boolean(apkOptions.grantPermissions)}
                  onClick={() => props.onToggleApkOption('grantPermissions')}
                >
                  -g 自动授权
                </button>
                <button
                  size="sm"
                  variant={apkOptions.testOnly ? 'default' : 'quiet'}
                  on={Boolean(apkOptions.testOnly)}
                  onClick={() => props.onToggleApkOption('testOnly')}
                >
                  -t 测试包
                </button>
              </row>

              {localApks.length > 0 ? (
                <table
                  cols={[
                    { id: 'name', head: '本地 APK', mono: true, grow: 1, priority: 3 },
                    { id: 'size', head: '大小', mono: true, align: 'end', priority: 2 },
                    { id: 'act', head: '操作', priority: 1 },
                  ]}
                  rows={localApks.map((apk) => ({
                    id: apk.path,
                    title: apk.path,
                    cells: {
                      name: apk.name,
                      size: formatApkSize(apk.sizeBytes),
                      act: {
                        button: {
                          text: '安装',
                          act: 'install-local',
                          icon: 'download',
                          variant: 'primary',
                          disabled: apkInstalling,
                        },
                      },
                    },
                  }))}
                  onAction={{
                    'install-local': (ev) => {
                      if (ev.item) props.onInstallApk(ev.item);
                    },
                  }}
                />
              ) : null}
            </col>
          </card>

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

              {confirmDebuggablePkg ? (
                <card
                  tone="warning"
                  head={`开启 Debuggable：${confirmDebuggablePkg}`}
                  icon="bug"
                  end={
                    <row gap="xs">
                      <button
                        size="sm"
                        variant="quiet"
                        disabled={appActionBusy !== null}
                        onClick={props.onCancelDebuggable}
                      >
                        取消
                      </button>
                      <button
                        size="sm"
                        variant="default"
                        icon="export"
                        disabled={appActionBusy !== null}
                        busy={appActionBusy === `debuggable-export:${confirmDebuggablePkg}`}
                        onClick={() => props.onConfirmDebuggable(confirmDebuggablePkg, 'export')}
                      >
                        仅导出 APK
                      </button>
                      <button
                        size="sm"
                        variant="primary"
                        icon="bug"
                        disabled={appActionBusy !== null}
                        busy={appActionBusy === `debuggable-reinstall:${confirmDebuggablePkg}`}
                        onClick={() => props.onConfirmDebuggable(confirmDebuggablePkg, 'reinstall')}
                      >
                        开启并重装
                      </button>
                    </row>
                  }
                >
                  <text>
                    <span s="muted">
                      将拉取设备上的 APK（支持 Split APK），修改 AndroidManifest.xml 开启 android:debuggable=&quot;true&quot; 并使用本地调试证书（v2）重签。因签名变更，重装时若与原签名不一致会自动卸载原应用（会清除应用数据）；也可选择「仅导出 APK」保留原应用。
                    </span>
                  </text>
                </card>
              ) : null}

              {selectedPackage ? (
                <card
                  head={selectedPackage}
                  icon="package"
                  meta={`设备 ${activeDevice.serial}`}
                  end={
                    <row gap="xs" align="center">
                      {selectedPkgDebuggable === 'loading' ? (
                        <badge tone="muted">检测中…</badge>
                      ) : selectedPkgDebuggable === true ? (
                        <badge tone="success">Debuggable</badge>
                      ) : selectedPkgDebuggable === false ? (
                        <badge tone="muted">Non-Debuggable</badge>
                      ) : null}
                      <button
                        size="sm"
                        variant="default"
                        icon="bug"
                        disabled={appActionBusy !== null}
                        busy={
                          appActionBusy === `debuggable-reinstall:${selectedPackage}` ||
                          appActionBusy === `debuggable-export:${selectedPackage}`
                        }
                        onClick={() => props.onRequestDebuggable(selectedPackage)}
                      >
                        {selectedPkgDebuggable === true ? '重签 Debuggable' : '开启 Debuggable'}
                      </button>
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
                  {debuggableProgress ? (
                    <row gap="xs" align="center">
                      <spinner style="braille" label={debuggableProgress} />
                    </row>
                  ) : (
                    <text>
                      <span s="muted">
                        所有操作均显式携带 -s {activeDevice.serial} 执行。
                      </span>
                    </text>
                  )}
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
        </col>
      ) : activeDevice ? (
        <empty
          icon="warn"
          title={`设备状态为 ${activeDevice.state}`}
          text="请在设备上确认 USB 调试授权或检查连接状态后再执行安装与应用操作。"
        />
      ) : null}
    </col>
  );
}
