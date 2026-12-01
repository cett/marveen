// A read-only count of the child rows whose parent is gone, per via_parent child table (PostgreSQL). A child row whose parent
// is gone is invisible to every tenant under the child policy, so the count is taken in a privileged system context, which
// can see it. It deletes nothing and changes nothing: whether and how to clean existing orphans is an owner decision.
import { dbx } from './facade.js'
import { runAs } from './context.js'

/** The via_parent child tables of this slice: the table, its key to the parent, and the parent with its key. */
export const VIA_PARENT_CHILDREN: ReadonlyArray<{ child: string; fk: string; parent: string; parentKey: string }> = [
  { child: 'kanban_card_events', fk: 'card_id', parent: 'kanban_cards', parentKey: 'id' },
  { child: 'kanban_comments', fk: 'card_id', parent: 'kanban_cards', parentKey: 'id' },
  { child: 'kanban_card_labels', fk: 'card_id', parent: 'kanban_cards', parentKey: 'id' },
  { child: 'idea_comments', fk: 'idea_id', parent: 'idea_box', parentKey: 'id' },
  { child: 'idea_status_log', fk: 'idea_id', parent: 'idea_box', parentKey: 'id' },
  { child: 'skill_revision_files', fk: 'revision_id', parent: 'skill_revisions', parentKey: 'id' },
]

/** Rows per child table whose parent row does not exist, read as the system context. Keys are the child table names. */
export async function countOrphanChildRows(): Promise<Record<string, number>> {
  return runAs.system('orphan-children-count', async () => {
    const counts: Record<string, number> = {}
    for (const t of VIA_PARENT_CHILDREN) {
      const row = await dbx.get<{ n: number | string }>(
        `SELECT COUNT(*) AS n FROM ${t.child} c WHERE NOT EXISTS (SELECT 1 FROM ${t.parent} p WHERE p.${t.parentKey} = c.${t.fk})`,
      )
      counts[t.child] = Number(row?.n ?? 0)
    }
    return counts
  })
}
