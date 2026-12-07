import { Storage } from "./index.js";
import { createSqliteAsyncStorage } from "./async-storage.js";
import { delivery } from "./trigger-test-fixtures.js";

const [dbPath, root, deliveryId] = process.argv.slice(2);
if (!dbPath || !root || !deliveryId || !process.send) throw new Error("Expected a trigger worker fixture");
const store = createSqliteAsyncStorage(
  new Storage({
    dbPath,
    transcriptsDir: root,
    auditDir: root,
  }),
);
process.once("message", async () => {
  try {
    const result = await store.triggers.recordDelivery({ ...delivery, deliveryId });
    process.send?.({ result });
  } catch (error) {
    process.send?.({ error: String(error) });
  } finally {
    await store.close();
    process.disconnect();
  }
});
process.send("ready");
