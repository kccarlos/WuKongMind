// Voice bench: the scripted voice behind the live endpoint.
import type { FakeModelsHost } from '../fake/models';
import type { LiveUpstream } from './live-endpoint';

export function fakeUpstream(models: Pick<FakeModelsHost, 'connect' | 'receive'>): LiveUpstream {
  let send: (frame: unknown) => void = () => undefined;
  return {
    connect(toProduct) {
      send = toProduct;
      models.connect(toProduct);
    },
    receive(frame) {
      if ((frame as { setup?: unknown } | null)?.setup) {
        send({ setupComplete: {} });
      } else {
        models.receive(frame);
      }
    },
    close: () => undefined
  };
}
