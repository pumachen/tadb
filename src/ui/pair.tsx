import type { EditEvent, JSX } from '@stencil-hq/tern';
import type { RecentEndpoint } from '../adb/endpoints.ts';
import type {
  MdnsService,
  QrPairingCredentials,
  QrPairingState,
} from '../adb/pairing.ts';
import type { TextFieldState } from './input-utils.ts';

export type PairMode = 'connect' | 'qr' | 'pair-code';

export interface PairViewProps {
  readonly mode: PairMode;
  readonly qrCredentials: QrPairingCredentials | null;
  readonly qrBlobId: string | null;
  readonly qrState: QrPairingState;
  readonly qrGenerating: boolean;
  readonly pairAddrInput: TextFieldState;
  readonly pairCodeInput: TextFieldState;
  readonly connectIpInput: TextFieldState;
  readonly connectPortInput: TextFieldState;
  readonly ipBusy: 'pair' | 'connect' | 'disconnect' | null;
  readonly ipResult: { readonly text: string; readonly tone: 'success' | 'error' } | null;
  readonly recentEndpoints: readonly RecentEndpoint[];
  readonly discoveredServices: readonly MdnsService[];
  readonly onChangeMode: (mode: PairMode) => void;
  readonly onRegenerateQr: () => void;
  readonly onEditPairAddr: (ev: EditEvent) => void;
  readonly onFocusPairAddr: (nodeId: string) => void;
  readonly onClearPairAddr: () => void;
  readonly onEditPairCode: (ev: EditEvent) => void;
  readonly onFocusPairCode: (nodeId: string) => void;
  readonly onClearPairCode: () => void;
  readonly onSubmitIpPair: () => void;
  readonly onEditConnectIp: (ev: EditEvent) => void;
  readonly onFocusConnectIp: (nodeId: string) => void;
  readonly onClearConnectIp: () => void;
  readonly onEditConnectPort: (ev: EditEvent) => void;
  readonly onFocusConnectPort: (nodeId: string) => void;
  readonly onClearConnectPort: () => void;
  readonly onSubmitConnect: (addrOverride?: string) => void;
  readonly onSubmitDisconnect: (addrOverride?: string) => void;
  readonly onRemoveRecentEndpoint: (address: string) => void;
  readonly onRefreshMdns: () => void;
}

function qrStageTone(
  stage: QrPairingState['stage'],
): 'info' | 'warning' | 'success' | 'error' | 'muted' {
  switch (stage) {
    case 'waiting':
      return 'info';
    case 'pairing':
    case 'connecting':
      return 'warning';
    case 'paired':
      return 'success';
    case 'error':
      return 'error';
    default:
      return 'muted';
  }
}

export function PairView(props: PairViewProps): JSX.Element {
  const {
    mode,
    qrCredentials,
    qrBlobId,
    qrState,
    qrGenerating,
    pairAddrInput,
    pairCodeInput,
    connectIpInput,
    connectPortInput,
    ipBusy,
    ipResult,
    recentEndpoints,
    discoveredServices,
  } = props;

  return (
    <col gap="md">
      <row justify="between" align="center" gap="sm" wrap>
        <tabs
          variant="segmented"
          active={mode}
          items={[
            { id: 'connect', label: 'IP 与端口连接' },
            { id: 'qr', label: '二维码配对 (Android 11+)' },
            { id: 'pair-code', label: '配对码配对 (adb pair)' },
          ]}
          onSelect={(ev) => {
            if (ev.item === 'connect' || ev.item === 'qr' || ev.item === 'pair-code') {
              props.onChangeMode(ev.item);
            }
          }}
        />
        <button
          size="sm"
          variant="quiet"
          icon="restart"
          onClick={props.onRefreshMdns}
        >
          扫描局域网设备
        </button>
      </row>

      {ipResult && mode !== 'qr' ? (
        <card
          tone={ipResult.tone}
          head={ipResult.text}
          icon={ipResult.tone === 'success' ? 'check' : 'warn'}
        />
      ) : null}

      {mode === 'connect' ? (
        <col gap="md">
          <card
            head="通过 IP 和端口连接设备 (adb connect)"
            icon="link"
            meta="支持已配对无线调试端口或 tcpip:5555"
          >
            <col gap="sm">
              <row gap="sm" align="start" wrap>
                <field
                  label="设备 IP / 主机名"
                  hint="支持直接粘贴 192.168.1.42:41234 自动识别端口"
                  grow={2}
                  min={{ w: '30ch' }}
                >
                  <input
                    key="ip-connect-host"
                    icon="globe"
                    mono
                    clear
                    sendable
                    placeholder="192.168.1.42"
                    text={connectIpInput.text}
                    cursor={connectIpInput.cursor}
                    onFocus={(ev) => props.onFocusConnectIp(ev.id)}
                    onEdit={props.onEditConnectIp}
                    onSend={() => props.onSubmitConnect()}
                    onAction={{ clear: props.onClearConnectIp }}
                  />
                </field>

                <field
                  label="端口"
                  hint="留空默认 5555"
                  grow={1}
                  min={{ w: '16ch' }}
                  max={{ w: '24ch' }}
                >
                  <input
                    key="ip-connect-port"
                    icon="hash"
                    mono
                    clear
                    sendable
                    placeholder="5555"
                    text={connectPortInput.text}
                    cursor={connectPortInput.cursor}
                    onFocus={(ev) => props.onFocusConnectPort(ev.id)}
                    onEdit={props.onEditConnectPort}
                    onSend={() => props.onSubmitConnect()}
                    onAction={{ clear: props.onClearConnectPort }}
                  />
                </field>
              </row>

              <row justify="end" gap="xs">
                <button
                  variant="default"
                  icon="slash"
                  busy={ipBusy === 'disconnect'}
                  disabled={ipBusy !== null}
                  onClick={() => props.onSubmitDisconnect()}
                >
                  断开连接
                </button>
                <button
                  variant="primary"
                  icon="link"
                  busy={ipBusy === 'connect'}
                  disabled={ipBusy !== null}
                  onClick={() => props.onSubmitConnect()}
                >
                  连接设备
                </button>
              </row>
            </col>
          </card>

          <section head={`最近连接的无线地址 (${recentEndpoints.length})`}>
            <table
              empty="暂无历史连接记录，成功通过 IP:端口连接后会自动保存在此处方便一键重连。"
              cols={[
                { id: 'addr', head: 'IP:Port', mono: true, grow: 1, priority: 3 },
                { id: 'time', head: '上次连接', mono: true, priority: 2 },
                { id: 'connect', head: '重连', priority: 2 },
                { id: 'remove', head: '移除', priority: 1 },
              ]}
              rows={recentEndpoints.map((ep) => ({
                id: ep.address,
                cells: {
                  addr: ep.label ? `${ep.address} (${ep.label})` : ep.address,
                  time: ep.lastConnectedAt.slice(0, 16).replace('T', ' '),
                  connect: {
                    button: {
                      text: '连接',
                      act: 'reconnect',
                      icon: 'link',
                      variant: 'primary',
                      disabled: ipBusy !== null,
                    },
                  },
                  remove: {
                    button: {
                      text: '删除',
                      act: 'remove',
                      icon: 'trash',
                      variant: 'quiet',
                    },
                  },
                },
              }))}
              onAction={{
                reconnect: (ev) => {
                  if (ev.item) props.onSubmitConnect(ev.item);
                },
                remove: (ev) => {
                  if (ev.item) props.onRemoveRecentEndpoint(ev.item);
                },
              }}
            />
          </section>
        </col>
      ) : mode === 'qr' ? (
        <card
          head="扫码无线配对"
          icon="broadcast"
          meta={qrCredentials ? qrCredentials.serviceName : '初始化中…'}
          end={
            <row gap="xs" align="center">
              <badge tone={qrStageTone(qrState.stage)}>{qrState.stage}</badge>
              <button
                size="sm"
                variant="primary"
                icon="restart"
                busy={qrGenerating}
                onClick={props.onRegenerateQr}
              >
                重新生成二维码
              </button>
            </row>
          }
        >
          <col gap="sm">
            <text
              tone={
                qrState.stage === 'error'
                  ? 'error'
                  : qrState.stage === 'paired'
                    ? 'success'
                    : undefined
              }
            >
              {qrState.message}
            </text>

            {qrBlobId ? (
              <row gap="md" align="start" wrap>
                <image blob={qrBlobId} alt="Android Wireless Debugging QR Code" />
                {qrCredentials ? (
                  <col gap="sm" min={{ w: '32ch' }} max={{ w: '48ch' }}>
                    <kv
                      items={[
                        { k: '服务名 (S)', v: qrCredentials.serviceName },
                        { k: '配对密钥 (P)', v: qrCredentials.password },
                        { k: 'mDNS 监听', v: '_adb-tls-pairing._tcp' },
                      ]}
                    />
                    <text>
                      <span s="muted">
                        在手机上打开「设置 → 开发者选项 → 无线调试 → 使用二维码配对设备」，扫描左侧二维码即可自动完成配对与连接。
                      </span>
                    </text>
                  </col>
                ) : null}
              </row>
            ) : (
              <spinner label="正在生成二维码 PNG 内存流…" />
            )}
          </col>
        </card>
      ) : (
        <card
          head="使用配对码配对 (adb pair)"
          icon="key"
          meta="Android 11+ 无线调试"
        >
          <col gap="sm">
            <field
              label="IP 地址和端口"
              hint="手机「使用配对码配对设备」弹窗中显示的 IP:Port"
            >
              <input
                key="ip-pair-addr"
                icon="globe"
                mono
                clear
                placeholder="192.168.1.42:37123"
                text={pairAddrInput.text}
                cursor={pairAddrInput.cursor}
                onFocus={(ev) => props.onFocusPairAddr(ev.id)}
                onEdit={props.onEditPairAddr}
                onAction={{ clear: props.onClearPairAddr }}
              />
            </field>
            <field
              label="6 位 WLAN 配对码"
              hint="按回车或点击下方按钮立即执行 adb pair，成功后会自动尝试连接"
            >
              <input
                key="ip-pair-code"
                icon="key"
                mono
                clear
                sendable
                placeholder="123456"
                text={pairCodeInput.text}
                cursor={pairCodeInput.cursor}
                onFocus={(ev) => props.onFocusPairCode(ev.id)}
                onEdit={props.onEditPairCode}
                onSend={() => props.onSubmitIpPair()}
                onAction={{ clear: props.onClearPairCode }}
              />
            </field>
            <row justify="end">
              <button
                variant="primary"
                icon="plug"
                busy={ipBusy === 'pair'}
                disabled={ipBusy !== null}
                onClick={props.onSubmitIpPair}
              >
                开始配对
              </button>
            </row>
          </col>
        </card>
      )}

      <section head={`局域网发现的无线调试设备 (${discoveredServices.length})`}>
        <table
          empty="暂未通过 mDNS 发现 _adb-tls-connect._tcp 服务（请确认手机与电脑在同一局域网且已开启无线调试）"
          cols={[
            { id: 'name', head: 'Service Instance', mono: true, grow: 1, priority: 2 },
            { id: 'addr', head: 'IP:Port', mono: true, priority: 3 },
            { id: 'action', head: '操作', priority: 1 },
          ]}
          rows={discoveredServices.map((svc) => ({
            id: svc.address,
            cells: {
              name: svc.instanceName,
              addr: svc.address,
              action: {
                button: {
                  text: '连接',
                  act: 'connect',
                  icon: 'link',
                  variant: 'primary',
                  disabled: ipBusy !== null,
                },
              },
            },
          }))}
          onAction={{
            connect: (ev) => {
              if (ev.item) {
                props.onSubmitConnect(ev.item);
              }
            },
          }}
        />
      </section>
    </col>
  );
}
