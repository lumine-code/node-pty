/**
 * Copyright (c) 2020, Microsoft Corporation (MIT License).
 */

import { parentPort, workerData } from 'worker_threads';
import { Socket, createServer } from 'net';
import { ConoutWorkerMessage, IWorkerData, getWorkerPipeName } from '../shared/conout';

const { conoutPipeName } = (workerData as IWorkerData);

const conoutSocket = new Socket();
conoutSocket.setEncoding('utf8');
conoutSocket.connect(conoutPipeName, () => {
  const server = createServer(workerSocket => {
    conoutSocket.pipe(workerSocket);
    // Keep draining native output if the main thread closes its socket first.
    workerSocket.once('close', () => conoutSocket.resume());
  });
  const port = parentPort;
  if (!port) {
    throw new Error('worker_threads parentPort is null');
  }
  server.listen(getWorkerPipeName(conoutPipeName), () => port.postMessage(ConoutWorkerMessage.READY));
});
