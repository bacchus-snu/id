import test from 'ava';
import Logger, * as bunyan from 'bunyan';
import * as fs from 'fs';
import { Server } from 'node:http';
import createAPIServer from '../src/api/server.js';
import type Config from '../src/config.js';
import Model from '../src/model/model.js';
import { recordingMailer } from './_test_utils.js';

export let config: Config;
export let log: Logger;
export let model: Model;
export let app: Server;
test.before(async () => {
  config = JSON.parse(await fs.promises.readFile('config.test.json', { encoding: 'utf-8' }));
  log = bunyan.createLogger({
    name: config.instanceName,
    level: config.logLevel,
  });
  model = new Model(config, log);
  const koa = await createAPIServer(config, log, model, recordingMailer);
  app = koa.listen();
});
test.after.always(async () => {
  // unset if the before hook failed, whose error must stay the reported one
  if (app !== undefined) {
    app.close();
  }
  if (model !== undefined) {
    await model.close();
  }
});
