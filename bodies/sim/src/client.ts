// Starts the shared body client with the sim kind, capabilities and executor.
import { startBodyClient, type BodyClient, type BodyClientOptions } from 'body-kit';
import { SIM_CAPABILITIES } from './capabilities.ts';
import { createExecutor } from './executor.ts';

export { assertLocalBrainUrl, BACKED_UP_BYTES, type ClientSwitches } from 'body-kit';

export type SimClientOptions = Omit<BodyClientOptions, 'kind' | 'capabilities' | 'createExecutor'>;

export type SimClient = BodyClient;

export function startSimClient(options: SimClientOptions): SimClient {
  return startBodyClient({
    ...options,
    kind: 'sim',
    capabilities: SIM_CAPABILITIES,
    createExecutor,
  });
}
