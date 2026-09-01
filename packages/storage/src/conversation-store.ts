import type {
  ConversationEvent,
  ConversationRef,
  ObjectRef,
  RawTranscriptDelta,
} from "@agent-replay/core";
import { ObjectStore } from "./object-store.js";

interface ConversationManifestV1 {
  version: 1;
  parent: ObjectRef | null;
  chunk: ObjectRef;
  chunkEventCount: number;
  totalEventCount: number;
}

interface ConversationManifestV2 {
  version: 2;
  parent: ObjectRef | null;
  chunk: ObjectRef;
  chunkEventCount: number;
  totalEventCount: number;
  rawTranscript: {
    contentRef: ObjectRef;
    adapterId: string;
    fileIdentity: string;
    startOffset: number;
    endOffset: number;
  } | null;
}

type ConversationManifest = ConversationManifestV1 | ConversationManifestV2;

export class ConversationStore {
  constructor(private readonly objects: ObjectStore) {}

  empty(): ConversationRef {
    return { manifestRef: null, eventCount: 0 };
  }

  async append(
    parent: ConversationRef,
    events: ConversationEvent[],
    rawDelta?: RawTranscriptDelta,
  ): Promise<ConversationRef> {
    if (events.length === 0 && !rawDelta) return parent;
    const chunk = await this.objects.putJson({ version: 1, events });
    const rawTranscript = rawDelta
      ? {
          contentRef: await this.objects.putFileRange(
            rawDelta.transcriptPath,
            rawDelta.startOffset,
            rawDelta.endOffset,
            rawDelta.fileIdentity,
            rawDelta.contentSha256,
          ),
          adapterId: rawDelta.adapterId,
          fileIdentity: rawDelta.fileIdentity,
          startOffset: rawDelta.startOffset,
          endOffset: rawDelta.endOffset,
        }
      : null;
    const totalEventCount = parent.eventCount + events.length;
    const manifestRef = await this.objects.putJson({
      version: 2,
      parent: parent.manifestRef,
      chunk,
      chunkEventCount: events.length,
      totalEventCount,
      rawTranscript,
    } satisfies ConversationManifest);
    return { manifestRef, eventCount: totalEventCount };
  }

  async read(ref: ConversationRef): Promise<ConversationEvent[]> {
    const chunks: ObjectRef[] = [];
    let cursor: ObjectRef | null = ref.manifestRef;
    while (cursor !== null) {
      const manifest: ConversationManifest = await this.objects.getJson<ConversationManifest>(cursor);
      chunks.push(manifest.chunk);
      cursor = manifest.parent;
    }
    const events: ConversationEvent[] = [];
    for (const chunkRef of chunks.reverse()) {
      const chunk = await this.objects.getJson<{ version: 1; events: ConversationEvent[] }>(chunkRef);
      events.push(...chunk.events);
    }
    return events;
  }

  async tail(ref: ConversationRef, limit: number): Promise<ConversationEvent[]> {
    if (limit <= 0 || ref.manifestRef === null) return [];
    const chunks: ConversationEvent[][] = [];
    let count = 0;
    let cursor: ObjectRef | null = ref.manifestRef;
    while (cursor !== null && count < limit) {
      const manifest: ConversationManifest = await this.objects.getJson<ConversationManifest>(cursor);
      const chunk = await this.objects.getJson<{ version: 1; events: ConversationEvent[] }>(
        manifest.chunk,
      );
      chunks.push(chunk.events);
      count += chunk.events.length;
      cursor = manifest.parent;
    }
    return chunks.reverse().flat().slice(-limit);
  }
}
