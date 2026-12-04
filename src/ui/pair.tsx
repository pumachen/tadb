import type { EditEvent, JSX } from '@stencil-hq/tern';
import type {
  MdnsService,
  QrPairingCredentials,
  QrPairingState,
} from '../adb/pairing.ts';
import type { TextFieldState } from './input-utils.ts';

export type PairMode = 'qr' | 'ip';

export interface PairViewProps {
  readonly mode: PairMode;
  readonly qrCredentials: QrPairingCredentials | null;
  readonly qrBlobId: string | null;
  readonly qrState: QrPairingState;
  readonly qrGenerating: boolean;
  readonly pairAddrInput: TextFieldState;
  readonly pairCodeInput: TextFieldState;
  readonly connectAddrInput: TextFieldState;
  readonly ipBusy: 'pair' | 'connect' | null;
  readonly ipResult: { readonly text: string; readonly tone: 'success' | 'error' } | null;
  readonly discoveredServices: readonly MdnsService[];
  readonly onChangeMode: (mode: PairMode) => void;
  readonly onRegenerateQr: () => void;
  readonly onEditPairAddr: (ev: EditEvent) => void;
  readonly onClearPairAddr: () => void;
  readonly onEditPairCode: (ev: EditEvent) => void;
  readonly onClearPairCode: () => void;
  readonly onSubmitIpPair: () => void;
  readonly onEditConnectAddr: (ev: EditEvent) => void;
  readonly onClearConnectAddr: () => void;
  readonly onSubmitConnect: (addrOverride?: string) => void;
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
    connectAddrInput,
    ipBusy,
    ipResult,
    discoveredServices,
  } = props;

  return (
    <col gap="md">
      <row justify="between" align="center" gap="sm" wrap>
        <tabs
          variant="segmented"
          active={mode}
          items={[
            { id: 'qr', label: '二维码配对 (Android 11+)' },
            { id: 'ip', label: 'IP 配对码 / 直连' },
          ]}
          onSelect={(ev) => {
            if (ev.item === 'qr' || ev.item === 'ip') {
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

      {mode === 'qr' ? (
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
            <text tone={qrState.stage === 'error' ? 'error' : qrState.stage === 'paired' ? 'success' : undefined}>
              {qrState.message}
            </text>

            {qrBlobId ? (
              <row gap="md" align="start" wrap>
                <image
                  blob={qrBlobId}
                  alt="Android Wireless Debugging QR Code"
                />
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
        <col gap="md">
          {ipResult ? (
            <card tone={ipResult.tone} head={ipResult.text} icon={ipResult.tone === 'success' ? 'check' : 'warn'} />
          ) : null}

          <row gap="md" wrap>
            <card
              head="使用配对码配对 (adb pair)"
              icon="key"
              meta="Android 11+ 无线调试"
              grow={1}
              min={{ w: '38ch' }}
            >
              <col gap="sm">
                <field label="IP 地址和端口" hint="手机「使用配对码配对设备」弹窗中显示的 IP:Port">
                  <input
                    key="ip-pair-addr"
                    icon="globe"
                    mono
                    clear
                    placeholder="192.168.1.42:37123"
                    text={pairAddrInput.text}
                    cursor={pairAddrInput.cursor}
                    onEdit={props.onEditPairAddr}
                    onAction={{ clear: props.onClearPairAddr }}
                  />
                </field>
                <field label="6 位 WLAN 配对码" hint="按回车或点击下方按钮立即执行 adb pair">
                  <input
                    key="ip-pair-code"
                    icon="key"
                    mono
                    clear
                    sendable
                    placeholder="123456"
                    text={pairCodeInput.text}
                    cursor={pairCodeInput.cursor}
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

            <card
              head="直接连接设备 (adb connect)"
              icon="link"
              meta="已配对设备或 tcpip:5555"
              grow={1}
              min={{ w: '38ch' }}
            >
              <col gap="sm">
                <field label="设备 IP:Port" hint="省略端口时默认使用 :5555">
                  <input
                    key="ip-connect-addr"
                    icon="broadcast"
                    mono
                    clear
                    sendable
                    placeholder="192.168.1.42:5555"
                    text={connectAddrInput.text}
                    cursor={connectAddrInput.cursor}
                    onEdit={props.onEditConnectAddr}
                    onSend={() => props.onSubmitConnect()}
                    onAction={{ clear: props.onClearConnectAddr }}
                  />
                </field>
                <row justify="end">
                  <button
                    variant="default"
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
          </row>
        </col>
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
