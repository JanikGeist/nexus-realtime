/**
 * Registers the creator of every group room that predates the resource owner
 * registry in nexus-sharing.
 *
 * Until a room is registered, nexus-sharing takes its owner from the room's
 * existing shares, and a share written before the registry existed may name
 * someone who forged it. Registering the real creator makes the registry
 * outrank such a row. Linked rooms are skipped: their owner is the source
 * resource's, which its own service registers.
 *
 * Idempotent and re-runnable: registration is an upsert on the far side.
 * Exits non-zero and lists what failed if any registration did not go through.
 *
 *   npm run backfill:room-owners   (in the built image: node dist/scripts/backfill-room-owners.js)
 */
import {
  ServiceTokenClient,
  resolveAuthzOptions,
} from "@nexusofconstructs/authz";
import { PrismaClient } from "@prisma/client";
import { SharingClient } from "../src/sharing/sharing.client";

async function main(): Promise<void> {
  const prisma = new PrismaClient();
  const sharing = new SharingClient(
    new ServiceTokenClient(
      resolveAuthzOptions({
        serviceName: "nexus-realtime",
        callsServices: true,
      }),
    ),
  );

  try {
    const rooms = await prisma.room.findMany({
      where: { kind: "GROUP" },
      select: { id: true, createdBy: true },
      orderBy: { id: "asc" },
    });

    let registered = 0;
    const failed: string[] = [];

    for (const room of rooms) {
      try {
        await sharing.setResourceOwner("room", room.id, room.createdBy);
        registered += 1;
      } catch (err: unknown) {
        failed.push(`${room.id}: ${String(err)}`);
      }
    }

    console.log(`Registered ${registered}/${rooms.length} group room(s).`);
    if (failed.length > 0) {
      console.log("\nFailed — re-run to retry:\n");
      for (const line of failed) console.log(`  ${line}`);
      process.exitCode = 1;
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
