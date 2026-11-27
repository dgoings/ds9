// Lists the account's cloud sandboxes through the API. Plan Task 1, Step 6.
import { client } from './lib.mjs';
const c = client();
let n = 0;
for await (const s of c.allSandboxes({ query: { pageSize: 25 } })) {
  n++;
  console.log(' ', s.name, s.displayName ?? '', s.status);
}
console.log('cloud sandboxes:', n);
await c.close();
