#!/usr/bin/env bun
import { connect, span, ui } from '@stencil-hq/tern';
import { getFallbackReason, passthroughAdb } from './env.ts';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const fallbackReason = getFallbackReason({
    args,
    env: process.env,
    isStdinTty: Boolean(process.stdin.isTTY),
    isStdoutTty: Boolean(process.stdout.isTTY),
  });

  if (fallbackReason !== null) {
    process.exit(passthroughAdb(args));
  }

  const session = await connect({ app: 'tadb' });
  if (!session) {
    process.exit(passthroughAdb(args));
  }

  const surface = session.open({
    mode: 'screen',
    font: 'sans',
    title: 'tadb — Tern Native ADB Console',
    closable: true,
  });

  surface.render(
    ui.col(
      { gap: 'md' },
      ui.row(
        { justify: 'between', align: 'center' },
        ui.text(span('tadb', 'title'), span(' · Tern Native ADB Console', 'muted')),
        ui.badge({ tone: 'info' }, 'Ready'),
      ),
      ui.empty({
        icon: 'plug',
        title: 'tadb Surface Ready',
        text: 'Press q or Esc to exit.',
      }),
    ),
  );

  const cleanup = async (): Promise<void> => {
    try {
      await surface.close({ keep: false });
    } catch {
      // Ignore close errors during teardown
    }
    try {
      await session.close();
    } catch {
      // Ignore close errors during teardown
    }
  };

  try {
    for await (const input of session) {
      if (input.type === 'key') {
        const { key } = input;
        if (
          key.name === 'escape' ||
          (key.name === 'q' && !key.ctrl && !key.alt && !key.meta) ||
          (key.name === 'c' && key.ctrl)
        ) {
          break;
        }
      }
    }
  } finally {
    await cleanup();
  }
}

if (import.meta.main) {
  await main();
}
