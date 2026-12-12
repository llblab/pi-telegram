#!/usr/bin/env node
import { run } from './cli.mjs';
import { build } from './build.mjs';
await run(process.argv.slice(2),build);
