import type { JSX } from '@stencil-hq/tern';
import type { MonitorSample } from '../adb/monitor.ts';
import type { AdbDevice } from '../adb/parsers.ts';

export interface MonitorViewProps {
  readonly device: AdbDevice | null;
  readonly packages: readonly string[];
  readonly selectedPackage: string | null;
  readonly samples: readonly MonitorSample[];
  readonly error: string | null;
  readonly onSelectPackage: (pkg: string) => void;
  readonly onClearSamples: () => void;
}

export function MonitorView(props: MonitorViewProps): JSX.Element {
  const { device, packages, selectedPackage, samples, error } = props;

  if (!device) {
    return (
      <empty
        icon="chart"
        title="未选择设备"
        text="请先在设备页选择一个在线设备以开启性能监控采样。"
      />
    );
  }

  if (device.state !== 'device') {
    return (
      <empty
        icon="warn"
        title={`设备不可用 (${device.state})`}
        text={`当前设备 ${device.serial} 未处于 device 状态，无法采集 dumpsys 指标。`}
      />
    );
  }

  const latest = samples.length > 0 ? samples[samples.length - 1]! : undefined;
  const labels = samples.map((s, i) => (i === 0 || i === samples.length - 1 || i % 5 === 0 ? s.label : ''));
  const pssValues = samples.map((s) => s.pssMb);
  const batteryLevelValues = samples.map((s) => s.batteryLevel);
  const batteryTempValues = samples.map((s) => s.batteryTempC);

  const pkgOptions = packages.map((pkg) => ({ value: pkg, label: pkg }));

  return (
    <col gap="md">
      <row justify="between" align="center" gap="sm" wrap>
        <row gap="sm" align="center">
          <select
            label="监控应用"
            size="sm"
            placeholder="选择第三方应用…"
            value={selectedPackage ?? undefined}
            options={pkgOptions}
            onChange={(ev) => {
              if (typeof ev.value === 'string') {
                props.onSelectPackage(ev.value);
              }
            }}
          />
          <badge tone="success">1.5s 实时采样</badge>
        </row>
        <button
          size="sm"
          variant="quiet"
          icon="trash"
          onClick={props.onClearSamples}
        >
          清空曲线
        </button>
      </row>

      {error ? (
        <card tone="error" head="采样失败" icon="warn">
          <text>{error}</text>
        </card>
      ) : null}

      <card
        head="应用 PSS 内存趋势"
        icon="activity"
        meta={selectedPackage ?? '未选择应用'}
        end={
          latest?.memInfo?.notRunning ? (
            <badge tone="warning">进程未运行</badge>
          ) : latest?.pssMb !== null && latest?.pssMb !== undefined ? (
            <badge tone="accent">{`${latest.pssMb.toFixed(1)} MB`}</badge>
          ) : undefined
        }
      >
        {!selectedPackage ? (
          <text>
            <span s="muted">请从上方下拉框选择一个第三方应用以采集 dumpsys meminfo。</span>
          </text>
        ) : samples.length === 0 ? (
          <spinner label="正在采集首次 meminfo 样本…" />
        ) : (
          <col gap="sm">
            <chart
              kind="line"
              size="md"
              token="accent"
              unit="MB"
              min={0}
              labels={labels}
              series={pssValues}
              summary={
                latest?.memInfo?.totalPssMb !== undefined
                  ? `Total PSS: ${latest.memInfo.totalPssMb.toFixed(2)} MB`
                  : '等待进程启动…'
              }
            />
            {latest?.memInfo && !latest.memInfo.notRunning ? (
              <kv
                layout="inline"
                items={[
                  {
                    k: 'PID',
                    v: latest.memInfo.pid !== undefined ? String(latest.memInfo.pid) : '—',
                  },
                  {
                    k: 'Java Heap',
                    v:
                      latest.memInfo.javaHeapKb !== undefined
                        ? `${(latest.memInfo.javaHeapKb / 1024).toFixed(1)} MB`
                        : '—',
                  },
                  {
                    k: 'Native Heap',
                    v:
                      latest.memInfo.nativeHeapKb !== undefined
                        ? `${(latest.memInfo.nativeHeapKb / 1024).toFixed(1)} MB`
                        : '—',
                  },
                  {
                    k: 'Graphics',
                    v:
                      latest.memInfo.graphicsKb !== undefined
                        ? `${(latest.memInfo.graphicsKb / 1024).toFixed(1)} MB`
                        : '—',
                  },
                ]}
              />
            ) : null}
          </col>
        )}
      </card>

      <row gap="md" wrap>
        <card
          head="电池电量"
          icon="bolt"
          meta="dumpsys battery"
          grow={1}
          min={{ w: '36ch' }}
          end={
            latest?.batteryLevel !== null && latest?.batteryLevel !== undefined ? (
              <badge tone="success">{`${latest.batteryLevel}%`}</badge>
            ) : undefined
          }
        >
          {samples.length === 0 ? (
            <spinner label="采样中…" />
          ) : (
            <chart
              kind="line"
              size="sm"
              token="success"
              unit="%"
              min={0}
              max={100}
              labels={labels}
              series={batteryLevelValues}
            />
          )}
        </card>

        <card
          head="电池温度"
          icon="flame"
          meta="dumpsys battery"
          grow={1}
          min={{ w: '36ch' }}
          end={
            latest?.batteryTempC !== null && latest?.batteryTempC !== undefined ? (
              <badge tone={latest.batteryTempC >= 40 ? 'error' : 'warning'}>
                {`${latest.batteryTempC.toFixed(1)}°C`}
              </badge>
            ) : undefined
          }
        >
          {samples.length === 0 ? (
            <spinner label="采样中…" />
          ) : (
            <chart
              kind="line"
              size="sm"
              token="warning"
              unit="°C"
              min={15}
              max={55}
              labels={labels}
              series={batteryTempValues}
            />
          )}
        </card>
      </row>
    </col>
  );
}
