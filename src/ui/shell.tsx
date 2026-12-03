import type { JSX } from '@stencil-hq/tern';
import type { AdbDevice } from '../adb/parsers.ts';

export interface ShellCommandRecord {
  readonly id: number;
  readonly serial: string;
  readonly command: string;
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly durationMs: number;
  readonly executedAt: string;
}

export interface ShellViewProps {
  readonly device: AdbDevice | null;
  readonly history: readonly ShellCommandRecord[];
  readonly running: boolean;
  readonly onClearHistory: () => void;
  readonly onOpenInteractiveShell: () => void;
}

export function ShellView(props: ShellViewProps): JSX.Element {
  const { device, history, running } = props;

  if (!device) {
    return (
      <empty
        icon="terminal"
        title="未选择设备"
        text="请先选择一个在线设备以执行非交互式 Shell 指令或打开交互式终端窗格。"
      />
    );
  }

  if (device.state !== 'device') {
    return (
      <empty
        icon="warn"
        title={`设备不可用 (${device.state})`}
        text={`当前设备 ${device.serial} 未处于 device 状态，无法执行 adb shell。`}
      />
    );
  }

  return (
    <col gap="md">
      <row justify="between" align="center" gap="sm" wrap>
        <text>
          <span s="strong">单条指令输出面板</span>
          <span s="muted">{` · adb -s ${device.serial} shell <cmd>`}</span>
        </text>
        <row gap="xs">
          <button
            size="sm"
            variant="primary"
            icon="terminal"
            onClick={props.onOpenInteractiveShell}
          >
            打开交互式 Shell
          </button>
          <button
            size="sm"
            variant="quiet"
            icon="trash"
            disabled={history.length === 0}
            onClick={props.onClearHistory}
          >
            清空记录
          </button>
        </row>
      </row>

      {running ? <spinner label="正在执行 adb shell 指令…" /> : null}

      {history.length === 0 ? (
        <empty
          icon="terminal"
          title="尚未执行指令"
          text="在底部输入框键入单条命令（如 getprop ro.build.version.release、ip addr）并按回车；如需交互式终端请点击“打开交互式 Shell”。"
        />
      ) : (
        <scroll stick="end" gap="sm" noun="command">
          {history.map((rec) => {
            const outputParts: string[] = [];
            if (rec.stdout.trimEnd()) outputParts.push(rec.stdout.trimEnd());
            if (rec.stderr.trimEnd()) outputParts.push(`[stderr]\n${rec.stderr.trimEnd()}`);
            const body = outputParts.length > 0 ? outputParts.join('\n') : '(no output)';

            return (
              <card
                key={`shell-${rec.id}`}
                head={`$ ${rec.command}`}
                icon="terminal"
                meta={`${rec.executedAt} · ${rec.durationMs}ms`}
                tone={rec.exitCode === 0 ? undefined : 'error'}
                end={
                  <badge tone={rec.exitCode === 0 ? 'success' : 'error'}>
                    {`exit ${rec.exitCode}`}
                  </badge>
                }
              >
                <code text={body} wrap />
              </card>
            );
          })}
        </scroll>
      )}
    </col>
  );
}
