// Disposable reader process: the unblocked query supervisor owns its group and deadline.
import { collectFarmSnapshot } from './farm-snapshot.mjs';

const snapshot = await collectFarmSnapshot({ timeoutMs: Number(process.argv[2]),
  onPartial: snapshot => process.send({ partial: snapshot }),
});
process.send({ snapshot }, () => process.disconnect());
