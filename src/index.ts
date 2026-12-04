#!/usr/bin/env bun
import { connect, PROGRAM_FEATURES } from '@stencil-hq/tern';
import { getFallbackReason, passthroughAdb } from './env.ts';
import { TadbApp } from './ui/app.tsx';
import { runUpdateCommand } from './update.ts';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args[0] === 'update') {
    process.exit(await runUpdateCommand(args.slice(1)));
  }

  const fallbackReason = getFallbackReason({
    args,
    env: process.env,
    isStdinTty: Boolean(process.stdin.isTTY),
    isStdoutTty: Boolean(process.stdout.isTTY),
  });

  if (fallbackReason !== null) {
    process.exit(passthroughAdb(args));
  }

  const session = await connect({
    app: 'tadb',
    features: [...PROGRAM_FEATURES],
  });
  if (!session) {
    process.exit(passthroughAdb(args));
  }

  const surface = session.open({
    mode: 'screen',
    font: 'sans',
    title: 'tadb — Tern Native ADB Console',
    closable: true,
  });

  const app = new TadbApp(session, surface);
  await app.run();
}

if (import.meta.main) {
  await main();
}
