import type { EditEvent, JSX } from '@stencil-hq/tern';
import type { LogEntry, LogLevel } from '../adb/logcat.ts';
import type { AdbDevice } from '../adb/parsers.ts';
import type { TextFieldState } from './input-utils.ts';

export interface LogcatViewProps {
  readonly device: AdbDevice | null;
  readonly entries: readonly LogEntry[];
  readonly totalBuffered: number;
  readonly droppedCount: number;
  readonly minLevel: LogLevel;
  readonly pidOrPkg: TextFieldState;
  readonly keyword: TextFieldState;
  readonly paused: boolean;
  readonly expandedStacks: ReadonlySet<number>;
  readonly streamError: string | null;
  readonly onChangeLevel: (level: LogLevel) => void;
  readonly onEditPidOrPkg: (ev: EditEvent) => void;
  readonly onFocusPidOrPkg: (nodeId: string) => void;
  readonly onClearPidOrPkg: () => void;
  readonly onSubmitPidOrPkg: (text: string) => void;
  readonly onEditKeyword: (ev: EditEvent) => void;
  readonly onFocusKeyword: (nodeId: string) => void;
  readonly onClearKeyword: () => void;
  readonly onTogglePause: () => void;
  readonly onClearLogs: () => void;
  readonly onToggleStack: (entryId: number, collapsed: boolean) => void;
}

const LEVEL_OPTIONS = [
  { value: 'V', label: 'V · Verbose' },
  { value: 'D', label: 'D · Debug' },
  { value: 'I', label: 'I · Info' },
  { value: 'W', label: 'W · Warn' },
  { value: 'E', label: 'E · Error' },
  { value: 'F', label: 'F · Fatal' },
] as const;

function levelSpanStyle(level: LogLevel): string {
  switch (level) {
    case 'F':
    case 'E':
      return 'error strong mono';
    case 'W':
      return 'warning strong mono';
    case 'I':
      return 'info mono';
    case 'D':
      return 'accent mono';
    default:
      return 'muted mono';
  }
}

export function LogcatView(props: LogcatViewProps): JSX.Element {
  const {
    device,
    entries,
    totalBuffered,
    droppedCount,
    minLevel,
    pidOrPkg,
    keyword,
    paused,
    expandedStacks,
    streamError,
  } = props;

  if (!device) {
    return (
      <empty
        icon="list"
        title="未选择设备"
        text="请先在设备页选择一个在线设备以查看实时 logcat 日志。"
      />
    );
  }

  if (device.state !== 'device') {
    return (
      <empty
        icon="warn"
        title={`设备不可用 (${device.state})`}
        text={`当前设备 ${device.serial} 未处于 device 状态，无法启动 logcat。`}
      />
    );
  }

  // Cap rendered DOM nodes per frame to keep TSP diffing ultra-responsive while
  // keeping the full RingBuffer searchable.
  const MAX_VISIBLE = 200;
  const visible = entries.length > MAX_VISIBLE ? entries.slice(-MAX_VISIBLE) : entries;

  return (
    <col gap="sm">
      <row gap="sm" align="center" wrap>
        <select
          label="级别"
          size="sm"
          value={minLevel}
          options={LEVEL_OPTIONS}
          onChange={(ev) => {
            if (typeof ev.value === 'string') {
              props.onChangeLevel(ev.value as LogLevel);
            }
          }}
        />

        <input
          key="logcat-pid-filter"
          icon="funnel"
          mono
          clear
          sendable
          placeholder="包名或 PID…"
          text={pidOrPkg.text}
          cursor={pidOrPkg.cursor}
          min={{ w: '24ch' }}
          onFocus={(ev) => props.onFocusPidOrPkg(ev.id)}
          onEdit={props.onEditPidOrPkg}
          onSend={(ev) => props.onSubmitPidOrPkg(ev.text)}
          onAction={{ clear: props.onClearPidOrPkg }}
        />

        <input
          key="logcat-keyword-filter"
          icon="search"
          clear
          placeholder="关键词搜索…"
          text={keyword.text}
          cursor={keyword.cursor}
          grow={1}
          min={{ w: '24ch' }}
          onFocus={(ev) => props.onFocusKeyword(ev.id)}
          onEdit={props.onEditKeyword}
          onAction={{ clear: props.onClearKeyword }}
        />

        <row gap="xs">
          <button
            size="sm"
            variant={paused ? 'primary' : 'default'}
            icon={paused ? 'play' : 'pause'}
            on={paused}
            onClick={props.onTogglePause}
          >
            {paused ? '恢复滚动' : '暂停滚动'}
          </button>
          <button
            size="sm"
            variant="quiet"
            icon="trash"
            onClick={props.onClearLogs}
          >
            清空
          </button>
        </row>
      </row>

      <row justify="between" align="center">
        <text>
          <span s="muted">
            {`显示 ${visible.length} / 匹配 ${entries.length} / 缓冲 ${totalBuffered}`}
            {droppedCount > 0 ? `（已覆写 ${droppedCount} 条旧日志）` : ''}
          </span>
        </text>
        <badge tone={paused ? 'warning' : 'success'}>
          {paused ? '已暂停' : '实时流 (75ms 节流)'}
        </badge>
      </row>

      {streamError ? (
        <card tone="error" head="Logcat 流异常" icon="warn">
          <text>{streamError}</text>
        </card>
      ) : null}

      {visible.length === 0 ? (
        <empty
          icon="list"
          title="暂无匹配日志"
          text="正在监听 adb logcat -v epoch，或尝试放宽级别与关键词过滤条件。"
        />
      ) : (
        <scroll stick="end" pinned={!paused} gap="xs" noun="line">
          {visible.map((entry) => {
            const hasStack = entry.stackTrace !== undefined && entry.stackTrace.length > 0;
            if (hasStack) {
              const isExpanded = expandedStacks.has(entry.id);
              return (
                <card
                  key={`log-${entry.id}`}
                  tone={entry.level === 'W' ? 'warning' : 'error'}
                  icon="bug"
                  collapsible
                  collapsed={!isExpanded}
                  head={`${entry.timeText} [${entry.level}] ${entry.tag} (${entry.pid}): ${entry.message}`}
                  meta={`${entry.stackTrace!.length} lines`}
                  onToggle={(ev) => {
                    if (ev.collapsed !== undefined) {
                      props.onToggleStack(entry.id, ev.collapsed);
                    }
                  }}
                >
                  <code text={entry.stackTrace!.join('\n')} wrap />
                </card>
              );
            }

            return (
              <text key={`log-${entry.id}`} wrap="word">
                <span s="muted mono">{`${entry.timeText} `}</span>
                <span s={levelSpanStyle(entry.level)}>{`${entry.level} `}</span>
                <span s="dim mono">{`${String(entry.pid).padStart(5, ' ')} `}</span>
                <span s="strong mono">{`${entry.tag}: `}</span>
                <span s="mono">{entry.message}</span>
              </text>
            );
          })}
        </scroll>
      )}
    </col>
  );
}
