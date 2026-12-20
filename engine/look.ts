import { z } from 'zod'

// How one user dresses a project's tile. It is part of that user's layout
// record, so collaborators never see it and every device of the user does.

/** The tile colors, by the names of the desktop's ring palette (`SWATCHES` in src/style.rs). */
export const tones = ['blue', 'cyan', 'green', 'yellow', 'orange', 'red', 'pink', 'purple'] as const
// '' is the default tile. Any Lucide name is taken, so a hub does not have to
// know the set a newer desktop offers.
export const icon = z.union([z.literal(''), z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(48)])
export const color = z.union([z.literal(''), z.enum(tones)])
const look = z.object({ icon: icon.optional(), color: color.optional() })
export type Look = z.infer<typeof look>
/** A tile as it is stored or received: not every version knows the same names. */
export type Tile = { icon?: string; color?: string }
export type Layout = { group: string; hidden: boolean } & Tile

export function checked(value: Tile): Look {
  const result = look.safeParse(value)
  if (!result.success) throw Error('Choose an icon and a color from the list.')
  return result.data
}

/** The record a `layout` request leaves: a tile it does not name is kept. */
export function arrange(kept: Layout | undefined, req: Layout): Layout {
  return {
    group: req.group.trim(),
    hidden: req.hidden,
    icon: req.icon ?? kept?.icon,
    color: req.color ?? kept?.color,
  }
}

type Dressed = { id: string } & Tile
// The part of the profile `Store` this needs. The hub's web portal reads the
// schemas above and must not pull the desktop's SQLite store in with them.
type Records = {
  put(scope: string, name: string, value: unknown): unknown
  changes<T>(scope: string): { name: string; value: T }[]
}
/** This device's copy of the user's tiles. It is the only copy for local
 * folders and for a hub that predates tiles, and it is what shows while a
 * change is on its way to the hub. */
export class Looks {
  private kept = new Map<string, Tile>()
  private sending = new Map<string, Tile>()
  constructor(
    private store: Records,
    private scope: string
  ) {
    for (const { name, value } of store.changes<Tile>(scope)) this.kept.set(name, value)
  }
  get(project: string): Tile {
    return this.sending.get(project) ?? this.kept.get(project) ?? {}
  }
  private keep(project: string, { icon, color }: Tile) {
    const kept = this.kept.get(project)
    if (kept?.icon === icon && kept?.color === color) return
    this.kept.set(project, { icon, color })
    this.store.put(this.scope, project, { icon, color })
  }
  /** Shows `next` at once and until `sent` or `failed` settles it: a catalog
   * read before the hub took the change must not undo it on screen. */
  send(project: string, next: Tile) {
    const before = this.kept.get(project)
    this.sending.set(project, next)
    this.keep(project, next)
    return before
  }
  sent(project: string, next: Tile) {
    if (this.sending.get(project) === next) this.sending.delete(project)
  }
  /** The hub refused: what was there before is what every device still shows. */
  failed(project: string, next: Tile, before: Tile | undefined) {
    if (this.sending.get(project) !== next) return
    this.sending.delete(project)
    this.keep(project, before ?? {})
  }
  /** `project` with the tile this device holds for it. */
  worn<T extends Dressed>(project: T): T {
    const { icon, color } = this.get(project.id)
    return { ...project, icon: icon || undefined, color: color || undefined }
  }
  /** `project` as this user sees it: the hub's tile when it sent one, else this device's. */
  dress<T extends Dressed>(project: T): T {
    const { id } = project
    if (!this.sending.has(id) && (project.icon !== undefined || project.color !== undefined)) {
      const kept = this.kept.get(id)
      this.keep(id, { icon: project.icon ?? kept?.icon, color: project.color ?? kept?.color })
    }
    return this.worn(project)
  }
}
