#!/usr/bin/env node
// `/multi-core:uninstall`: takes back what Multi wrote outside the plugin (install/installation.ts).
// Run it before removing the plugins; provider logins stay with their providers.
import { uninstall } from './install/installation.ts';

void uninstall().then(
  (problems) => {
    for (const problem of problems) {
      console.error(`Not undone: ${problem}`);
    }
    console.log(
      'Multi removed its certificate, its /model rows and its Antigravity hook. Remove the plugins with /plugin, then start a new session.',
    );
    process.exitCode = problems.length ? 1 : 0;
  },
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  },
);
