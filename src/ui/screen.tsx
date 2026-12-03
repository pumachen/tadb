import type { JSX } from '@stencil-hq/tern';
import type { AdbDevice } from '../adb/parsers.ts';

export interface ScreenViewProps {
  readonly device: AdbDevice | null;
  readonly blobId: string | null;
  readonly byteLength: number;
  readonly capturedAt: string | null;
  readonly loading: boolean;
  readonly saving: boolean;
  readonly error: string | null;
  readonly savedPath: string | null;
  readonly onRefresh: () => void;
  readonly onSave: () => void;
}

function formatBytes(bytes: number): string {
  if (bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function ScreenView(props: ScreenViewProps): JSX.Element {
  const {
    device,
    blobId,
    byteLength,
    capturedAt,
    loading,
    saving,
    error,
    savedPath,
  } = props;

  if (!device) {
    return (
      <empty
        icon="image"
        title="未选择设备"
        text="请先在设备页选择一个在线设备以捕获实时截屏。"
      />
    );
  }

  if (device.state !== 'device') {
    return (
      <empty
        icon="warn"
        title={`设备不可用 (${device.state})`}
        text={`当前设备 ${device.serial} 未处于 device 状态，无法执行 screencap。`}
      />
    );
  }

  const metaParts = [device.serial];
  if (byteLength > 0) metaParts.push(formatBytes(byteLength));
  if (capturedAt) metaParts.push(capturedAt);

  return (
    <col gap="md">
      <card
        head="实时截屏预览"
        icon="image"
        meta={metaParts.join(' · ')}
        end={
          <row gap="xs">
            <button
              size="sm"
              variant="primary"
              icon="restart"
              keys={['r']}
              busy={loading}
              onClick={props.onRefresh}
            >
              刷新
            </button>
            <button
              size="sm"
              variant="default"
              icon="save"
              disabled={!blobId || loading}
              busy={saving}
              onClick={props.onSave}
            >
              保存到本地
            </button>
          </row>
        }
      >
        <col gap="sm">
          {error ? (
            <text tone="error">{error}</text>
          ) : null}

          {savedPath ? (
            <text tone="success">
              <span s="strong">已保存：</span>
              <span s="path">{savedPath}</span>
            </text>
          ) : null}

          {blobId ? (
            <image
              blob={blobId}
              alt={`Screenshot of ${device.model ?? device.serial}`}
            />
          ) : loading ? (
            <spinner label="正在通过 exec-out screencap -p 获取内存流…" />
          ) : (
            <empty
              icon="image"
              title="暂无截屏"
              text="点击“刷新”通过内存管道获取设备当前画面（零落盘）。"
            />
          )}
        </col>
      </card>
    </col>
  );
}
