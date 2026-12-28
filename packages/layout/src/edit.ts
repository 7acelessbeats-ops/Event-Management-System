import type { LayoutDoc, LayoutElement, SeatAttrs } from "./model.js";

/**
 * Pure edit operations the drag-and-drop builder calls. Each returns a new doc
 * (structural sharing), so undo/redo is a stack of docs.
 */

export function addElements(doc: LayoutDoc, els: LayoutElement[]): LayoutDoc {
  return { ...doc, elements: [...doc.elements, ...els] };
}

export function removeElements(doc: LayoutDoc, ids: ReadonlySet<string>): LayoutDoc {
  return { ...doc, elements: doc.elements.filter((e) => !ids.has(e.id)) };
}

export function moveElements(
  doc: LayoutDoc,
  ids: ReadonlySet<string>,
  dx: number,
  dy: number,
): LayoutDoc {
  return {
    ...doc,
    elements: doc.elements.map((e) => (ids.has(e.id) ? { ...e, x: e.x + dx, y: e.y + dy } : e)),
  };
}

export function rotateElement(doc: LayoutDoc, id: string, deg: number): LayoutDoc {
  return {
    ...doc,
    elements: doc.elements.map((e) =>
      e.id === id ? { ...e, rotation: (((e.rotation + deg) % 360) + 360) % 360 } : e,
    ),
  };
}

export function relabel(doc: LayoutDoc, id: string, label: string): LayoutDoc {
  return {
    ...doc,
    elements: doc.elements.map((e) => {
      if (e.id === id && "label" in e) return { ...e, label } as LayoutElement;
      if (e.type === "section") {
        const rows = e.rows.map((r) => (r.id === id ? { ...r, label } : r));
        return rows.some((r, i) => r !== e.rows[i]) ? { ...e, rows } : e;
      }
      return e;
    }),
  };
}

/** Set (or clear with `undefined`) seat attributes on many seats at once. */
export function setSeatAttrs(
  doc: LayoutDoc,
  seatIds: ReadonlySet<string>,
  patch: Partial<SeatAttrs>,
): LayoutDoc {
  const apply = <S extends { id: string; attrs?: SeatAttrs }>(s: S): S => {
    if (!seatIds.has(s.id)) return s;
    const next: SeatAttrs = { ...s.attrs, ...patch };
    for (const k of Object.keys(next) as (keyof SeatAttrs)[]) if (!next[k]) delete next[k];
    const { attrs: _old, ...rest } = s;
    return (Object.keys(next).length ? { ...rest, attrs: next } : rest) as S;
  };
  return {
    ...doc,
    elements: doc.elements.map((e) => {
      if (e.type === "section")
        return { ...e, rows: e.rows.map((r) => ({ ...r, seats: r.seats.map(apply) })) };
      if (e.type === "table") return { ...e, seats: e.seats.map(apply) };
      return e;
    }),
  };
}

/** Undo/redo history of whole docs, capped so huge stadiums do not eat memory. */
export class History {
  private past: LayoutDoc[] = [];
  private future: LayoutDoc[] = [];

  constructor(
    private current: LayoutDoc,
    private readonly limit = 100,
  ) {}

  get doc(): LayoutDoc {
    return this.current;
  }

  apply(fn: (d: LayoutDoc) => LayoutDoc): LayoutDoc {
    const next = fn(this.current);
    if (next === this.current) return next;
    this.past.push(this.current);
    if (this.past.length > this.limit) this.past.shift();
    this.future = [];
    this.current = next;
    return next;
  }

  undo(): LayoutDoc {
    const prev = this.past.pop();
    if (prev) {
      this.future.push(this.current);
      this.current = prev;
    }
    return this.current;
  }

  redo(): LayoutDoc {
    const next = this.future.pop();
    if (next) {
      this.past.push(this.current);
      this.current = next;
    }
    return this.current;
  }

  get canUndo(): boolean {
    return this.past.length > 0;
  }

  get canRedo(): boolean {
    return this.future.length > 0;
  }
}
