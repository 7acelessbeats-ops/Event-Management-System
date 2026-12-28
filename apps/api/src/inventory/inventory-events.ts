import { Injectable } from "@nestjs/common";
import { Subject, filter, map, type Observable } from "rxjs";

/** A change buyers should see on the live seat map (Req 1.4.6). */
export interface SeatmapDelta {
  eventId: string;
  units: { id: string; available: boolean }[];
  pools: { id: string; available: number }[];
}

/**
 * In-process fan-out of seat map changes to SSE clients.
 * With several API instances this is fed from the bus (`hold.*` events) instead.
 */
@Injectable()
export class InventoryEvents {
  private readonly subject = new Subject<SeatmapDelta>();

  emit(d: SeatmapDelta): void {
    if (d.units.length || d.pools.length) this.subject.next(d);
  }

  stream(eventId: string): Observable<{ data: SeatmapDelta }> {
    return this.subject.pipe(
      filter((d) => d.eventId === eventId),
      map((d) => ({ data: d })),
    );
  }
}
