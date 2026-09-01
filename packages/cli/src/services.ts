import { AdapterRegistry } from "@agent-replay/adapters";
import { RuntimeManager, ProcessRuntime } from "@agent-replay/runtime";
import {
  ConversationStore,
  ObjectStore,
  SnapshotEngine,
  SqliteStateRepository,
  ensureStateLayout,
  stateLayout,
} from "@agent-replay/storage";
import { loadConfig } from "./config-file.js";

export async function createServices() {
  const layout = stateLayout();
  await ensureStateLayout(layout);
  const config = await loadConfig(layout.config);
  const repository = new SqliteStateRepository(layout.database);
  await repository.initialize();
  const objects = new ObjectStore(layout.objects);
  const conversations = new ConversationStore(objects);
  const snapshots = new SnapshotEngine(objects);
  const adapters = new AdapterRegistry();
  const runtime = new RuntimeManager(
    repository,
    objects,
    conversations,
    snapshots,
    adapters,
    new ProcessRuntime(),
    layout,
    config.snapshot,
  );
  return { layout, config, repository, objects, conversations, snapshots, adapters, runtime };
}

export type Services = Awaited<ReturnType<typeof createServices>>;

export async function withServicesLifetime<T>(
  services: Services,
  operation: (services: Services) => Promise<T>,
): Promise<T> {
  try {
    return await operation(services);
  } finally {
    await services.repository.close();
  }
}
