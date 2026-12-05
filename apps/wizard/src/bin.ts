#!/usr/bin/env node
import * as NodeRuntime from '@effect/platform-node/NodeRuntime';
import * as NodeServices from '@effect/platform-node/NodeServices';
import * as Command from 'effect/cli/Command';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import packageJson from '../package.json' with { type: 'json' };
import { WizardLayer, wizard } from './app';

Command.run(wizard, { version: packageJson.version }).pipe(
  Effect.provide(WizardLayer.pipe(Layer.provideMerge(NodeServices.layer))),
  NodeRuntime.runMain,
);
